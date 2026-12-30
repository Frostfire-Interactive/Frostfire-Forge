import playerCache from "../services/playermanager";
import log from "../modules/logger";
import { addsUp, hasFlag, modifierHarms, modifierSum, modifierText } from "./modifierstats";

// The stat changes and the heals on being hit that run on players, and what they add up to. What gives them and shows
// them is in modifiereffects.ts; those on creatures are auras (creatures/auras.ts).

/**
 * One stat a spell changes. `by`: the player who put it on somebody else, where a spell cast at them did. A modifier
 * is kept per spell and not per caster, so without it nothing could tell whose change it is: a duel that ends has to,
 * to take off what its two put on each other and nothing else (endHarmBy).
 */
export interface ModifierChange { stat: string; value: number; expiresAt: number; by?: string }

/** What a spell gives its target for a time: one per spell, casting it again starts its time over. */
export interface ModifierInstance {
  id: string;
  spell: string;
  icon: string | null;
  particles: Particle[] | null;
  /** Of the longest of it, in seconds. */
  duration: number;
  expiresAt: number;
  changes: ModifierChange[];
  /** The next hits on the target each heal it by this much. */
  guard?: { heal: number; left: number; casterId: string; expiresAt: number } | null;
  /** The player's next casts of a spell are better. */
  ready?: Readied[] | null;
  /** What else works by itself while it lasts (carried.ts): a heal in need, damage put off, a mark. */
  carried?: Carried[] | null;
  /** How much longer it lasts than it was given for (ms). */
  extended?: number;
}

export interface Carried {
  /** The spell effect it comes from. */
  type: string;
  value: number;
  casterId: string;
  expiresAt: number;
  /** Bad for who has it. */
  harms?: boolean;
  /** What it does, in words. */
  text?: string;
  /** What its kind needs besides. */
  more?: any;
}

/** What the next casts of a spell have on top. */
export interface Readied {
  /** The first rank of the spell, or "" for any spell. */
  spell: string;
  gives: "power" | "cast_time" | "splash" | "slow" | "walk" | "cost" | "range" | "cooldown" | "stacks";
  value: number;
  /** How long who is hit is slowed. */
  seconds?: number;
  /** Bottled damage over time: how many stacks its target can hold then. */
  most?: number;
  /** Of a splash. */
  radius: number;
  alone: number;
  /** Only casts at this one: a player's id, or "c:" and a creature's. */
  targetId: string | null;
  /** How many casts it is for; null for all until it ends. */
  left: number | null;
  /** A cast does not use it up. */
  keeps?: boolean;
  /** A cast that had begun before this is not faster, and leaves it. */
  since: number;
  expiresAt: number;
}

/** The stats of the character sheet: a change of these works the player's stats out anew. */
const SHEET_STATS = new Set(["health", "armor", "avoidance", "avoid_chance", "body_size"]);
const LEAST_SPEED = 0.1;
const SWEEP_MS = 250;

const held = new Map<string, ModifierInstance[]>();
let timer: ReturnType<typeof setInterval> | null = null;

/** Told after something ran out; `sheet`: whether the player's stats change with it. */
let onEnded: ((player: any, ended: ModifierInstance[], sheet: boolean) => void) | null = null;
export const setOnModifiersEnded = (fn: typeof onEnded): void => { onEnded = fn; };

/** Told of what a player carried when its time ran out; set by aftermath.ts. */
let onCarriedOver: ((player: any, on: ModifierInstance, over: Carried[]) => void) | null = null;
export const setOnCarriedOver = (fn: typeof onCarriedOver): void => { onCarriedOver = fn; };

/** What a player always has of a stat, in percent; set by talents.ts. */
let permanent: (player: any, stat: string) => number = () => 0;
export const setPermanentStats = (fn: typeof permanent): void => { permanent = fn; };

/** What a damage over time on a player makes of a stat of theirs, in percent; set by dots.ts. */
let brought: (player: any, stat: string, now: number) => number = () => 0;
export const setBroughtStats = (fn: typeof brought): void => { brought = fn; };

const listOf = (player: any): ModifierInstance[] => held.get(String(player?.id)) ?? [];

export const touchesSheet = (m: ModifierInstance): boolean => m.changes.some((c) => SHEET_STATS.has(c.stat));

/** Whether it is there to harm: nothing about it is good for who has it. */
export const isHarmfulModifier = (m: ModifierInstance): boolean =>
  !m.guard && !m.ready?.length && m.changes.length + (m.carried?.length ?? 0) > 0 && m.changes.every((c) => modifierHarms(c.stat, c.value)) && (m.carried ?? []).every((c) => c.harms);

export function modifiersOf(player: any, now: number = Date.now()): ModifierInstance[] {
  return listOf(player).filter((m) => m.expiresAt > now);
}

function instanceFor(player: any, spell: string, look: { icon: string | null; particles: Particle[] | null }): ModifierInstance {
  const key = String(player.id);
  let list = held.get(key);
  if (!list) held.set(key, (list = []));
  const id = `modifier:${spell}`;
  let found = list.find((m) => m.id === id);
  if (!found) list.push((found = { id, spell, icon: look.icon, particles: null, duration: 0, expiresAt: 0, changes: [], guard: null }));
  found.icon = look.icon;
  if (look.particles) found.particles = look.particles;
  startSweep();
  return found;
}

function lasts(m: ModifierInstance, seconds: number, now: number): number {
  const until = now + seconds * 1000;
  if (until >= m.expiresAt) {
    m.expiresAt = until;
    m.duration = seconds;
    m.extended = 0;
  }
  return until;
}

export function addModifier(player: any, spell: string, change: { stat: string; value: number; seconds: number; most?: number; by?: string }, look: { icon: string | null; particles: Particle[] | null }, now: number = Date.now()): ModifierInstance | null {
  if (!player?.id || !(change.seconds > 0) || !change.stat) return null;
  const m = instanceFor(player, spell, look);
  const had = change.most ? m.changes.find((c) => c.stat === change.stat && c.expiresAt > now)?.value ?? 0 : 0;
  const expiresAt = lasts(m, change.seconds, now);
  m.changes = [...m.changes.filter((c) => c.stat !== change.stat), { stat: change.stat, value: addsUp(had, change.value, change.most), expiresAt, ...(change.by ? { by: change.by } : {}) }];
  return m;
}

/**
 * Takes off a player what somebody put on them to their harm, before its time: `theirs` says whose. That is the
 * harmful stat changes, and the harmful things a spell has them carry (a link, a debt, a strike that waits: what
 * shows on them of the ties in ties.ts, which whoever calls this ends as well). A spell that held nothing else is
 * gone with them; one that holds more (a change from somebody else, something of their own) stays with what is
 * left. Whoever has to know is told as for any that ended. Whether anything went.
 */
export function endHarmBy(player: any, theirs: (by: string) => boolean, now: number = Date.now()): boolean {
  const gone: ModifierInstance[] = [];
  let sheet = false, any = false;
  for (const m of [...listOf(player)]) {
    const off = m.changes.filter((c) => c.by !== undefined && c.expiresAt > now && modifierHarms(c.stat, c.value) && theirs(c.by));
    // (what a player carries of their own making, such as damage they put off, names themselves as its caster)
    const carriedOff = (m.carried ?? []).filter((c) => c.harms && c.expiresAt > now && c.casterId !== String(player.id) && theirs(c.casterId));
    if (!off.length && !carriedOff.length) continue;
    any = true;
    if (off.some((c) => SHEET_STATS.has(c.stat))) sheet = true;
    m.changes = m.changes.filter((c) => !off.includes(c));
    if (carriedOff.length) m.carried = m.carried!.filter((c) => !carriedOff.includes(c));
    if (m.changes.length || m.guard || m.ready?.length || m.carried?.length) continue;
    const dropped = dropModifier(player, m.id);
    if (dropped) gone.push(dropped);
  }
  if (any) onEnded?.(player, gone, sheet);
  return any;
}

export function addGuard(player: any, spell: string, guard: { heal: number; hits: number; seconds: number; casterId: string }, look: { icon: string | null; particles: Particle[] | null }, now: number = Date.now()): ModifierInstance | null {
  if (!player?.id || !(guard.seconds > 0) || !(guard.heal > 0) || !(guard.hits > 0)) return null;
  const m = instanceFor(player, spell, look);
  m.guard = { heal: guard.heal, left: Math.floor(guard.hits), casterId: guard.casterId, expiresAt: lasts(m, guard.seconds, now) };
  return m;
}

/** Puts something on a player that works by itself. The same spell giving the same kind again takes its place. */
export function addCarried(player: any, spell: string, given: Omit<Carried, "expiresAt"> & { seconds: number }, look: { icon: string | null; particles: Particle[] | null }, now: number = Date.now()): Carried | null {
  const { seconds, ...rest } = given;
  if (!player?.id || !(seconds > 0)) return null;
  const m = instanceFor(player, spell, look);
  const carried: Carried = { ...rest, expiresAt: lasts(m, seconds, now) };
  m.carried = [...(m.carried ?? []).filter((c) => c.type !== given.type), carried];
  return carried;
}

/** What of a kind a player carries, with what it hangs on. */
export function carriedBy(player: any, type: string, now: number = Date.now()): { on: ModifierInstance; carried: Carried }[] {
  const out: { on: ModifierInstance; carried: Carried }[] = [];
  for (const on of listOf(player)) for (const carried of on.carried ?? []) if (carried.type === type && carried.expiresAt > now) out.push({ on, carried });
  return out;
}

/** How many players carry something of a kind from a caster, of one spell or ("") of any. */
export function carriersOf(casterId: string, type: string, spell = "", now: number = Date.now()): number {
  let count = 0;
  for (const list of held.values()) {
    if (list.some((m) => (!spell || m.spell.toLowerCase() === spell.toLowerCase()) && m.carried?.some((c) => c.type === type && c.casterId === casterId && c.expiresAt > now))) count++;
  }
  return count;
}

/** Whether something of a spell runs on the player: a changed stat, a readied cast, or what else it left there. */
export const hasOf = (player: any, spell: string, now: number = Date.now()): boolean =>
  listOf(player).some((m) => m.expiresAt > now && m.spell.toLowerCase() === spell.toLowerCase());

/** Makes the player's next casts of a spell better. The same spell giving the same again starts it over. */
export function addReadied(player: any, spell: string, ready: Omit<Readied, "expiresAt" | "since"> & { seconds: number }, look: { icon: string | null; particles: Particle[] | null }, now: number = Date.now()): ModifierInstance | null {
  const { seconds, ...rest } = ready;
  if (!player?.id || !(seconds > 0) || !ready.value) return null;
  const m = instanceFor(player, spell, look);
  m.ready = [...(m.ready ?? []).filter((r) => !(r.gives === ready.gives && r.spell === ready.spell)), { ...rest, since: now, expiresAt: lasts(m, seconds, now) }];
  return m;
}

/** Makes the next cast better by `value`, on top of what the same spell readied already, up to `stacks` times as much. */
export function addStacked(player: any, spell: string, ready: Parameters<typeof addReadied>[2], stacks: number, look: Parameters<typeof addReadied>[3], now: number = Date.now()): ModifierInstance | null {
  const had = listOf(player).find((m) => m.spell === spell)?.ready?.find((r) => r.gives === ready.gives && r.spell === ready.spell && r.expiresAt > now)?.value ?? 0;
  return addReadied(player, spell, { ...ready, value: Math.min(had + ready.value, ready.value * Math.max(1, stacks)) }, look, now);
}

/** What a spell of theirs gives a player lasts longer, by at most `mostMs` in all. How much longer now (ms); 0 when none of it runs. */
export function extendModifier(player: any, spell: string, ms: number, mostMs = Infinity, now: number = Date.now()): number {
  const m = listOf(player).find((one) => one.expiresAt > now && one.spell.toLowerCase() === spell.toLowerCase());
  const more = m ? Math.min(ms, mostMs - (m.extended ?? 0)) : 0;
  if (!m || !(more > 0)) return 0;
  m.extended = (m.extended ?? 0) + more;
  for (const part of [m, ...m.changes, ...(m.ready ?? []), ...(m.carried ?? []), ...(m.guard ? [m.guard] : [])]) if (part.expiresAt > now) part.expiresAt += more;
  return more;
}

/** What a spell gave a player has at least so long left (ms). Whether that changed anything. */
export function holdModifier(player: any, spell: string, ms: number, now: number = Date.now()): boolean {
  const m = listOf(player).find((one) => one.expiresAt > now && one.spell.toLowerCase() === spell.toLowerCase());
  if (!m || m.expiresAt >= now + ms) return false;
  const was = m.expiresAt;
  // (what of it was to end before the rest still does)
  for (const part of [m, ...m.changes, ...(m.carried ?? [])]) if (was - part.expiresAt < SWEEP_MS) part.expiresAt = now + ms;
  return true;
}

/** How long what a spell gave a player still lasts (ms). */
export const leftOf = (player: any, spell: string, now: number = Date.now()): number =>
  Math.max(0, ...listOf(player).filter((m) => m.spell.toLowerCase() === spell.toLowerCase()).map((m) => m.expiresAt - now));

const isFor = (r: Readied, spell: string, targetId: string | undefined, now: number): boolean =>
  r.expiresAt > now && (r.spell === "" || r.spell.toLowerCase() === spell.toLowerCase()) && (r.targetId === null || r.targetId === targetId);

/** What a cast of a spell would have on top now. */
export const readiedFor = (player: any, spell: string, targetId?: string, now: number = Date.now()): Readied[] =>
  listOf(player).flatMap((m) => (m.ready ?? []).filter((r) => isFor(r, spell, targetId, now)));

/** The same, used up by the cast. What makes casts faster is left by one that began before it (`begunAt`; null: a spell without a cast time), and what slows by one that does no harm. */
export function takeReadied(player: any, spell: string, targetId: string | undefined, begunAt: number | null, now: number = Date.now(), harms = true): Readied[] {
  const out: Readied[] = [];
  for (const m of listOf(player)) {
    for (const r of m.ready ?? []) {
      if (!isFor(r, spell, targetId, now) || (r.gives === "cast_time" && (begunAt === null || begunAt < r.since)) || (r.gives === "slow" && !harms) || (r.gives === "walk" && (harms || begunAt === null))) continue;
      out.push({ ...r });
      if (r.left !== null && !r.keeps) r.left--;
    }
    if (m.ready) m.ready = m.ready.filter((r) => r.left === null || r.left > 0);
    if (m.ready?.length === 0) m.ready = null;
  }
  if (out.some((r) => r.left !== null)) settle(player, now);
  return out;
}

/** The heals a hit on the player sets off, each used up by one. */
export function guardsAnswer(player: any, now: number = Date.now()): { heal: number; casterId: string; spell: string }[] {
  const out: { heal: number; casterId: string; spell: string }[] = [];
  for (const m of listOf(player)) {
    if (!m.guard || m.guard.expiresAt <= now || m.guard.left <= 0) continue;
    m.guard.left--;
    out.push({ heal: m.guard.heal, casterId: m.guard.casterId, spell: m.spell });
    if (m.guard.left <= 0) m.guard = null;
  }
  if (out.length) settle(player, now);
  return out;
}

/** The percent changes of one stat on the player, added up: what runs on them and what they always have. */
export function modifierPercent(player: any, stat: string, now: number = Date.now()): number {
  let sum = permanent(player, stat) + brought(player, stat, now);
  for (const m of listOf(player)) sum += modifierSum(m.changes, stat, now);
  return sum;
}

/** What a stat is multiplied by. Never less than 0. */
export const modifierFactor = (player: any, stat: string, now: number = Date.now()): number => Math.max(0, 1 + modifierPercent(player, stat, now) / 100);

export const modifierFlag = (player: any, stat: string, now: number = Date.now()): boolean =>
  listOf(player).some((m) => hasFlag(m.changes, stat, now)) && !(stat === "no_move" && modifierFlag(player, "no_root", now));

/** What walking speed is multiplied by. */
export function speedFactor(player: any, now: number = Date.now()): number {
  return listOf(player).length === 0 && brought(player, "move_speed", now) === 0 ? 1 : Math.max(LEAST_SPEED, modifierFactor(player, "move_speed", now));
}

/** How long a cast of `seconds` takes the player. */
export const castSecondsOf = (player: any, seconds: unknown, now: number = Date.now()): number =>
  Math.max(0, Number(seconds) || 0) * modifierFactor(player, "cast_time", now);

/** The changes of the character sheet, on stats worked out with everything else. */
export function addModifiersTo(stats: any, player: any, now: number = Date.now()): void {
  const by = (stat: string) => modifierFactor(player, stat, now);
  if (by("health") !== 1) stats.total_max_health = Math.max(1, Math.round(stats.total_max_health * by("health")));
  if (by("stamina") !== 1) stats.total_max_stamina = Math.max(1, Math.round(stats.total_max_stamina * by("stamina")));
  for (const stat of ["critical_chance", "critical_damage"]) {
    const points = modifierPercent(player, stat, now);
    if (points !== 0) stats[`stat_${stat}`] = Math.max(0, (stats[`stat_${stat}`] || 0) + points);
  }
  // (what damage over time makes of it counts at each hit: armorOf)
  stats.stat_armor = Math.round((stats.stat_armor || 0) * Math.max(0, 1 + (modifierPercent(player, "armor", now) - brought(player, "armor", now)) / 100));
  stats.stat_avoidance = Math.max(0, Math.round((stats.stat_avoidance || 0) * by("avoidance")) + modifierPercent(player, "avoid_chance", now));
}

/** The armor a hit on a player meets. */
export const armorOf = (player: any, now: number = Date.now()): number =>
  Math.max(0, (Number(player?.stats?.stat_armor) || 0) * (1 + brought(player, "armor", now) / 100));

/** Takes one off. What it was, or null. */
export function dropModifier(player: any, id: string): ModifierInstance | null {
  const list = listOf(player);
  const at = list.findIndex((m) => m.id === id);
  if (at === -1) return null;
  const [gone] = list.splice(at, 1);
  if (list.length === 0) held.delete(String(player.id));
  return gone ?? null;
}

/** Takes one off before its time, and tells whoever has to know. */
export function endModifier(player: any, id: string): boolean {
  const gone = dropModifier(player, id);
  if (gone) onEnded?.(player, [gone], touchesSheet(gone));
  return !!gone;
}

export function clearModifiers(playerId: string | number): void {
  held.delete(String(playerId));
}

export const getModifiersForPlayer = (playerId: string): ModifierInstance[] | undefined => held.get(String(playerId));

export function setModifiersForPlayer(playerId: string, list: ModifierInstance[]): void {
  if (list.length === 0) held.delete(String(playerId));
  else {
    held.set(String(playerId), list);
    startSweep();
  }
}

/** What it does, a line each. */
export function modifierLines(m: ModifierInstance, now: number = Date.now()): string[] {
  const lines = m.changes.filter((c) => c.expiresAt > now).map((c) => modifierText(c.stat, c.value)).filter(Boolean);
  if (m.guard && m.guard.expiresAt > now) lines.push(`Healed by ${m.guard.heal} when hit (${m.guard.left} left)`);
  for (const r of m.ready ?? []) {
    if (r.expiresAt <= now) continue;
    const spell = r.spell ? r.spell.split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") : "spell";
    const which = r.left === null ? spell : r.left > 1 ? `Next ${r.left} casts of ${spell}` : `Next ${spell}`;
    if (r.gives === "walk") lines.push(`${r.spell ? which : "Next heal"}: can be cast while moving`);
    else if (r.gives === "cost") lines.push(`${which}: cost reduced by ${r.value}%`);
    else if (r.gives === "range") lines.push(`${which}: range increased by ${r.value}%`);
    else if (r.gives === "cooldown") lines.push(`${which}: cooldown reduced by ${r.value}%`);
    else if (r.gives === "stacks") lines.push(`${which}: ${r.value} more ${r.value === 1 ? "stack" : "stacks"}`);
    else if (r.gives === "slow") lines.push(`${r.spell ? which : "The next one you hit"}: slowed by ${r.value}%`);
    else lines.push(r.gives === "power" ? `${which}: damage and healing ${r.value < 0 ? "reduced" : "increased"} by ${Math.abs(r.value)}%` : r.gives === "cast_time" ? `${which}: cast time reduced by ${r.value}%` : `${which}: also deals ${r.value}% of its damage to nearby enemies`);
  }
  for (const c of m.carried ?? []) if (c.expiresAt > now && c.text) lines.push(c.text);
  return lines;
}

function settle(player: any, now: number): void {
  const key = String(player.id);
  const list = held.get(key);
  if (!list) return;
  const over: ModifierInstance[] = [];
  let sheet = false;
  const kept = list.filter((m) => {
    const lost = m.changes.filter((c) => c.expiresAt <= now);
    if (lost.length) {
      sheet ||= lost.some((c) => SHEET_STATS.has(c.stat));
      m.changes = m.changes.filter((c) => c.expiresAt > now);
    }
    if (m.guard && m.guard.expiresAt <= now) m.guard = null;
    if (m.ready?.some((r) => r.expiresAt <= now)) m.ready = m.ready.filter((r) => r.expiresAt > now);
    const done = (m.carried ?? []).filter((c) => c.expiresAt <= now);
    if (done.length) {
      m.carried = m.carried!.filter((c) => c.expiresAt > now);
      onCarriedOver?.(player, m, done);
    }
    if (m.changes.length > 0 || m.guard || m.ready?.length || m.carried?.length) return true;
    over.push(m);
    return false;
  });
  if (kept.length) held.set(key, kept);
  else held.delete(key);
  if (over.length || sheet) onEnded?.(player, over, sheet);
}

function startSweep(): void {
  if (timer) return;
  timer = setInterval(() => {
    const now = Date.now();
    for (const key of [...held.keys()]) {
      const player = playerCache.get(key);
      if (!player) {
        held.delete(key);
        continue;
      }
      try { settle(player, now); } catch (error) { log.error(`Spell effects of ${player.username} could not be ended: ${error}`); }
    }
    if (held.size === 0 && timer) {
      clearInterval(timer);
      timer = null;
    }
  }, SWEEP_MS);
  timer.unref?.();
}
