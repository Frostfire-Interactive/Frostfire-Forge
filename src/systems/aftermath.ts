import layerManager from "../services/layermanager";
import playerCache from "../services/playermanager";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { packetManager } from "../socket/packet_manager";
import { broadcastToAOIBestEffort } from "../socket/aoi";
import { isHeld } from "./cutsceneheld";
import { Events, setPlayerCombat } from "./events";
import { healPlayer, leechAll, setOnReturned, setOnTaken, setPassOn, setPutOff, setWeakened, survives, takeHit, type HitFrom } from "./hits";
import { addCarried, addStacked, carriedBy, endModifier, extendModifier, hasOf, holdModifier, modifierPercent, setOnCarriedOver, type Carried, type ModifierInstance } from "./modifiers";
import { gainResource } from "./resources";
import subclasses from "./subclasses";
import { giveModifier } from "./modifiereffects";
import { dotLeft, getPlayerDots } from "./dots";
import { broadcastEffectsUpdate, extendVisual } from "./spelleffects";
import { damageTaken, setOwing } from "./selfstate";
import { passivesOf, passiveSum, setCounter } from "./spellpower";
import { talentRules } from "./talents";
import { duelSpares, duelStriker, onDuelOver } from "./duels";
import { isUnder, setTieClock, sweepTies, tiesOf, tiesOn, tieCount, untie, untieAllOf, untieBy, type Tie, type TieKind } from "./ties";

// What comes after damage: what a link passes on, what is written down, answers to a blow, heals in need, and damage put
// off. It works for whoever is hurt, creature or player.

/** Who is hurt, as ties.ts names them. */
export const creatureKey = (id: number | string): string => `c:${id}`;

/** What only the code that lands spells can do; set by spellhits.ts and the creatures. */
export interface Doors {
  /** A part of other damage on someone, creature or player. */
  hurt(casterId: string, target: string, amount: number, spell: string): void;
  /** A spell of the caster's lands on someone, for a share of it. `as`: what it is the answer of. */
  /** The same on those a rule names: "to", "radius" and "count" of it (LANDS_ON in effectrules.ts). `at`: around where. `from`: where the caster was. */
  land(casterId: string, rule: any, share: number, about: { target?: string; at?: { x: number; y: number }; from?: { x: number; y: number } }): void;
  answer(casterId: string, target: string, spell: string, share: number, as: { name: string; icon: string | null; shows?: boolean }): void;
  /** What was written down is dealt. */
  pay(debt: Tie): void;
  /** The time of a spell that strikes later is over. */
  later(waited: Tie): void;
  /** Those near a carrier catch what it has. */
  infect(carrier: Tie): void;
  /** Damage over time on somebody does not run out while its caster is near. */
  keep(held: Tie): void;
  /** The link of someone who died goes to the nearest enemy without one. */
  relink(link: Tie, from: { x: number; y: number }, radius: number): void;
  /** A heal in need worked: those near get their part. */
  spill(casterId: string, target: any, spell: string, heal: number, splash: any[]): void;
  /** It healed: what follows that, and to whom it goes next. */
  helped(casterId: string, target: any, on: ModifierInstance, carried: Carried, heal: number): void;
  /** What a caster's damage over time on the dead had left: dealt to all near, or passed to the nearest. */
  burst(casterId: string, dead: Dead, amount: number, radius: number, spell: string): void;
  move(casterId: string, dead: Dead, radius: number): void;
  /** What a player gathered strikes. */
  strike(player: any, on: { spell: string; icon: string | null }, gathered: Carried): void;
  /** Another minion of a spell of the caster's, if there is room for one. */
  call(casterId: string, spell: string, at?: { x: number; y: number }): void;
  /** The damage over time a caster has on enemies near them is on all enemies near them. */
  spread(casterId: string, radius: number): void;
  /** Somebody died there. `owner`: whose minion it was, or null. `username`: of a player. */
  fallen(at: { x: number; y: number; map: string }, layer: string | null, owner: string | null, username?: string): void;
  /** A player died. */
  died(target: any, killer: any, info: { damage: number; isCrit: boolean }): Promise<void>;
}
/** Who died, with the damage over time that was on them. */
export interface Dead { target: string; x: number; y: number; dots: readonly any[] }
const doors: Partial<Doors> = {};
/** Answers what was set before. */
export const openDoors = (given: Partial<Doors>): Partial<Doors> => {
  const was = { ...doors };
  Object.assign(doors, given);
  return was;
};
/** A spell of a caster's lands on someone by itself, for a share of it. */
export const landBy: Doors["land"] = (...given) => doors.land?.(...given);
export const callBy: Doors["call"] = (...given) => doors.call?.(...given);
export const spreadBy: Doors["spread"] = (...given) => doors.spread?.(...given);
/** Makes a spell of the player's ready again; set by socket/wayback.ts. */
let readied: (player: any, spell: string) => void = () => {};
export const setOnReadied = (fn: typeof readied): void => { readied = fn; };
/** What spells gave a player is over: hears of the spells; set by socket/spellthen.ts. */
let over: (player: any, spell: string) => void = () => {};
export const setOnOver = (fn: typeof over): void => { over = fn; };

const TICK_MS = 250, SECOND_MS = 1000;
let timer: ReturnType<typeof setInterval> | null = null;
let secondAt = 0;
/** The players who owe damage. */
const owing = new Set<string>();

function keepTime(): void {
  if (timer) return;
  timer = setInterval(() => {
    try { passTime(); } catch (error) { log.error(`What follows damage failed: ${error}`); }
  }, TICK_MS);
  timer.unref?.();
}

/** Exported for tests; the timer calls it. */
export function passTime(now: number = Date.now()): void {
  const second = Math.abs(now - secondAt) >= SECOND_MS;
  if (second) secondAt = now;
  const { over, running } = sweepTies(now, second ? ["carrier", "keeps"] : []);
  for (const t of over) if (t.kind === "debt") doors.pay?.(t); else if (t.kind === "later") doors.later?.(t);
  for (const t of running) if (t.kind === "keeps") doors.keep?.(t); else doors.infect?.(t);
  if (second) for (const id of [...owing]) payOwed(id, now);
  if (!tieCount() && !owing.size && timer) {
    clearInterval(timer);
    timer = null;
  }
}

setTieClock(keepTime);

/** What a player's areas do as they damage an enemy; set by collects.ts. */
let onDealt: ((caster: any, target: string) => void) | null = null;
export const setOnDealt = (fn: typeof onDealt): void => { onDealt = fn; };
/** A spell that is kept going has this long left after each time its caster deals damage. */
const KEPT_MS = 2500;

/** Keeps a spell on its caster, and the stats talents gave with it that end when it does. Whether it was there. */
function keepOn(caster: any, spell: string, now: number): boolean {
  if (!hasOf(caster, spell) || !holdModifier(caster, spell, KEPT_MS, now)) return false;
  for (const rule of talentRules(caster)) if (rule.ends_with && String(rule.during).toLowerCase() === spell.toLowerCase()) holdModifier(caster, String(rule.spell), KEPT_MS, now);
  return true;
}

/** Damage a player dealt to someone. */
export function dealt(casterId: string, target: string, amount: number, from: { passed?: boolean } | null = null, now: number = Date.now()): void {
  if (!(amount > 0) || from?.passed) return;
  const caster = playerCache.get(casterId);
  if (!caster) return;
  leechAll(caster, amount);
  onDealt?.(caster, target);
  for (const { carried } of carriedBy(caster, "keeps_going", now)) if (keepOn(caster, String(carried.more.spell), now)) broadcastEffectsUpdate(caster);
  for (const t of tiesOn(target, "link", now)) {
    const owner = playerCache.get(t.casterId);
    for (const { on, carried } of owner ? carriedBy(owner, "binds", now) : []) {
      for (const other of tiesOf(t.casterId, "link", now)) if (other.target !== target) doors.hurt?.(t.casterId, other.target, (amount * carried.value) / 100, on.spell);
    }
  }
  for (const t of tiesOn(target, "debt", now)) if (t.casterId === casterId) t.more.pot += (amount * t.value) / 100;
  for (const t of tiesOf(casterId, "doll", now)) if (t.target !== target) doors.hurt?.(casterId, t.target, (amount * t.value) / 100, t.spell);
  for (const t of tiesOn(target, "cloud", now)) {
    if (t.casterId !== casterId || now < (t.more.next ?? 0)) continue;
    t.more.next = now + t.more.every * 1000;
    // (its own strike comes too soon after to set off another)
    doors.answer?.(casterId, target, t.more.cast, t.value / 100, { name: t.spell, icon: t.more.spell?.icon ?? null, shows: true });
  }
}

// A part of a hit that others under the same cast take.
setPassOn((other, amount, from, spell) => {
  setImmediate(() => { hurtPlayer(other, amount, { id: from?.id ?? String(other.id) }, spell).catch((error) => log.error(`A shared hit on ${other.username} failed: ${error}`)); });
});

// A share of what a caster heals somebody by goes to those near them.
listener.on(Events.PLAYER_HEALED, ({ caster, target, amount, source }: any) => {
  if (!caster?.id || !target?.id || !(amount > 0)) return;
  for (const { on, carried } of carriedBy(target, "shares_healing")) {
    if (carried.casterId !== String(caster.id) || source === on.spell || (carried.more.drained && source !== "damage_leech")) continue;
    doors.spill?.(carried.casterId, target, on.spell, (amount * carried.value) / 100, [{ radius: carried.more.radius, value: 100, count: carried.more.count || 0, nearest: true }]);
  }
  const at = target.location?.position;
  if (!at || String(caster.id) !== String(target.id)) return;
  for (const rule of passivesOf(target, "heal_harms")) {
    if (String(rule.spell).toLowerCase() !== String(source).toLowerCase()) continue;
    doors.burst?.(String(target.id), { target: "", x: at.x, y: at.y, dots: [] }, (amount * (Number(rule.value) || 0)) / 100, Number(rule.radius) || 0, String(source));
  }
});

// ------------------------------------------------------- damage to a player

/** When something last answered: goes with the player object. */
const answered = new WeakMap<object, Map<string, number>>();
function mayAnswer(player: any, key: string, everyMs: number, now: number): boolean {
  let at = answered.get(player);
  if (!at) answered.set(player, (at = new Map()));
  if (now - (at.get(key) ?? 0) < everyMs) return false;
  if (at.size > 200) for (const [k, t] of at) if (now - t > 60_000) at.delete(k);
  at.set(key, now);
  return true;
}

/** How long what blows add to the next cast waits for it (seconds). */
const READY_S = 15;

/** Who struck, as ties.ts names them. */
const strikerKey = (id: string): string => (id.startsWith("creature:") ? creatureKey(id.slice("creature:".length)) : id);

// Whoever is linked to a player hurts everybody else less, where that one has it so.
setWeakened((target, from) => {
  if (!from) return 0;
  let most = 0;
  for (const t of tiesOn(strikerKey(from.id), "link")) {
    const owner = t.casterId === String(target.id) ? null : playerCache.get(t.casterId);
    if (owner) most = Math.max(most, passiveSum(owner, "link_weakens"));
  }
  return most;
});

/** What one hit did to a player's health, for the rules that wait for a bad one. */
function badlyHurt(target: any, toHealth: number, now: number): void {
  const full = Math.max(1, Number(target.stats.total_max_health) || 1), left = (100 * target.stats.health) / full, lost = (100 * toHealth) / full;
  for (const rule of toHealth > 0 ? passivesOf(target, "when_hurt") : []) {
    const threshold = Number(rule.threshold) || 0, value = Number(rule.value) || 0;
    if (rule.when === "falls" ? left >= threshold || left + lost < threshold : lost <= threshold) continue;
    if (!mayAnswer(target, `hurt:${rule.when}|${rule.does}`, (Number(rule.every) || 0) * 1000, now)) continue;
    const name = subclasses.held(target)?.passive_name || "when_hurt";
    if (rule.does === "heal") healPlayer(target, (full * value) / 100, target, name);
    else void giveModifier(target, { name, icon: null } as unknown as SpellData, { stat: rule.stat, value, duration: rule.duration });
  }
}

setOnTaken((target, whole, from, toHealth) => {
  const now = Date.now();
  const id = String(target.id);
  const blow = !!from && !from.periodic && !from.passed && from.id !== id;
  // Once the hit has landed: whoever died of it answers nothing.
  setImmediate(() => {
    try {
      if (from) dealt(from.id, id, whole, from, now);
      if (from?.passed || !target.stats) return;
      const links = tiesOf(id, "link", now);
      if (links.length) {
        const more = Math.max(0, ...carriedBy(target, "share_damage", now).filter(({ carried }) => carried.more?.with === "linked").map(({ carried }) => carried.value));
        const alone = links.length === 1 ? 1 + passiveSum(target, "link_alone") / 100 : 1;
        for (const t of links) if (t.target !== id) doors.hurt?.(id, t.target, (whole * Math.max(t.value * alone, more)) / 100, t.spell);
      }
      if (target.isDead || target.isGhost || !(target.stats.health > 0)) return;
      const back = modifierPercent(target, "hurt_leech", now);
      if (back > 0) healPlayer(target, (whole * back) / 100, target, "hurt_leech");
      helpInNeed(target, now);
      if (from && from.id !== id) {
        const by = strikerKey(from.id);
        for (const { on, carried } of carriedBy(target, "mirrors", now)) {
          doors.hurt?.(id, by, (whole * carried.value * (by.startsWith("c:") ? 1 : carried.more.players / 100)) / 100, on.spell);
        }
      }
      badlyHurt(target, toHealth, now);
      if (blow) answerBlow(target, from!.id, now);
    } catch (error) {
      log.error(`What follows a hit on ${target.username} failed: ${error}`);
    }
  });
});

// Once the hit has landed: whoever died of it gives nothing back.
setOnReturned((target, strikerId, amount, spell) => {
  if (strikerId === String(target.id)) return;
  setImmediate(() => {
    if (!target.isDead && !target.isGhost) doors.hurt?.(String(target.id), strikerKey(strikerId), amount, spell);
  });
});

/** Somebody stunned a player or interrupted their cast: they may get a spell back. */
export function stopped(target: any, byId: unknown): void {
  const by = strikerKey(String(byId ?? ""));
  if (!target?.stats || !by || by === String(target.id)) return;
  const casts = new Set<string>();
  for (const rule of passivesOf(target, "when_stopped")) {
    const cast = String(rule.cast ?? "");
    // (a stun that ends a cast is one stop, not two)
    if (!cast || casts.has(cast) || !mayAnswer(target, `stopped:${cast}|${by}`, SECOND_MS, Date.now())) continue;
    casts.add(cast);
    doors.answer?.(String(target.id), by, cast, (Number(rule.value) || 0) / 100, { name: cast, icon: null });
  }
}
listener.on(Events.PLAYER_STUNNED, ({ caster, target }: any) => stopped(target, caster?.id));

/** What an attacker gets back of a spell is more while the player is under another. */
const moreBack = (target: any, cast: string): number => passivesOf(target, "answers_more")
  .filter((r) => String(r.cast).toLowerCase() === cast.toLowerCase() && (!r.during || hasOf(target, String(r.during)))).reduce((sum, r) => sum + (Number(r.value) || 0) / 100, 1);

function answerBlow(target: any, strikerId: string, now: number): void {
  const striker = strikerKey(strikerId);
  for (const { on, carried } of carriedBy(target, "struck", now)) {
    if (!mayAnswer(target, `${on.id}|${striker}`, (Number(carried.more?.every) || 0) * 1000, now)) continue;
    doors.answer?.(carried.casterId, striker, String(carried.more?.cast), carried.value / 100, { name: on.spell, icon: on.icon });
    if (carried.more?.left > 0 && --carried.more.left === 0) {
      carried.expiresAt = now;
      broadcastEffectsUpdate(target);
    }
  }
  for (const rule of passivesOf(target, "when_struck")) {
    const every = (Number(rule.every) || 0) * 1000, value = Number(rule.value) || 0;
    if (rule.under && !isUnder(striker, String(target.id), String(rule.under), now)) continue;
    if (rule.does === "resource") {
      if (mayAnswer(target, "resource", every, now)) gainResource(target, value);
    } else if (rule.does === "power") {
      if (!rule.cast || !mayAnswer(target, `power:${rule.cast}`, every, now)) continue;
      const ready = { spell: String(rule.cast), gives: "power" as const, value, radius: 0, alone: 0, targetId: null, left: 1, seconds: READY_S };
      addStacked(target, subclasses.held(target)?.passive_name || "when_struck", ready, Number(rule.most) || 1, { icon: null, particles: null }, now);
      broadcastEffectsUpdate(target);
    } else if (rule.cast && mayAnswer(target, `cast:${rule.cast}|${striker}`, every, now)) {
      doors.answer?.(String(target.id), striker, String(rule.cast), (value / 100) * moreBack(target, String(rule.cast)), { name: String(rule.cast), icon: null });
    }
  }
}

/** Heals what a player carries for the moment their health is too low. */
export function helpInNeed(target: any, now: number = Date.now()): void {
  for (const { on, carried } of carriedBy(target, "heal_below", now)) {
    const share = (100 * target.stats.health) / Math.max(1, target.stats.total_max_health);
    if (!(target.stats.health > 0) || share >= Number(carried.more?.below)) continue;
    const heal = carried.more.heals.shift();
    carried.more.used = true;
    // (the last one: what else the spell gave for carrying it goes with it)
    if (!carried.more.heals.length) endModifier(target, on.id);
    else broadcastEffectsUpdate(target);
    if (!(heal > 0)) continue;
    healPlayer(target, heal, playerCache.get(carried.casterId) ?? null, on.spell);
    if (carried.more.splash?.length) doors.spill?.(carried.casterId, target, on.spell, heal, carried.more.splash);
    doors.helped?.(carried.casterId, target, on, carried, heal);
  }
}

// ------------------------------------------------------- deaths

/** Who died with damage over time on them that pays its casters. */
export function payDeath(dots: readonly { casterId: string; pays: number }[]): void {
  const paid = new Map<string, number>();
  for (const d of dots) paid.set(d.casterId, Math.max(paid.get(d.casterId) ?? 0, d.pays));
  for (const [casterId, amount] of paid) {
    const caster = playerCache.get(casterId);
    if (caster && !caster.isDead) gainResource(caster, amount);
  }
}

/** What a spell gave a player lasts so many seconds longer. */
export function lastLonger(player: any, spell: string, seconds: number, most = Infinity): void {
  const more = extendModifier(player, spell, seconds * 1000, most * 1000);
  if (!(more > 0)) return;
  extendVisual(player, spell, more);
  broadcastEffectsUpdate(player);
}

/** What a death gives a player for the rules that wait for one. `far`: how far from them it was. */
function gainFromDeath(player: any, far: number, own: boolean, at?: { x: number; y: number }): void {
  if (!player?.stats || player.isDead || player.isGhost || !(player.stats.health > 0)) return;
  for (const rule of passivesOf(player, "enemy_dies")) {
    const radius = Number(rule.radius) || 0, value = Number(rule.value) || 0;
    if ((radius > 0 ? far > radius : !own) || (rule.during && !hasOf(player, String(rule.during)))) continue;
    const name = subclasses.held(player)?.passive_name || "enemy_dies";
    if (rule.does === "resource") gainResource(player, value);
    else if (rule.does === "heal") healPlayer(player, (player.stats.total_max_health * value) / 100, player, name);
    else if (rule.does === "reset") readied(player, String(rule.cast));
    else if (rule.does === "longer") lastLonger(player, String(rule.cast), value);
    else if (rule.does === "cast") landBy(String(player.id), rule, value / 100, { at });
    else void giveModifier(player, { name, icon: null } as unknown as SpellData, { stat: rule.stat, value, duration: rule.duration });
  }
}

/** Someone died under damage over time: what it had left may go to others. `left`: how much one still had to deal. */
export function dottedDied<T extends { id: string; casterId: string; jumps?: boolean }>(target: string, at: { x: number; y: number }, dots: readonly T[], left: (dot: T) => number): void {
  for (const casterId of new Set(dots.map((d) => d.casterId))) {
    const caster = playerCache.get(casterId);
    const rules = caster && !caster.isDead ? passivesOf(caster, "dotted_dies") : [];
    if (!rules.length) continue;
    const theirs = dots.filter((d) => d.casterId === casterId);
    const dead: Dead = { target, x: at.x, y: at.y, dots: theirs };
    for (const rule of rules) {
      const radius = Number(rule.radius) || 0;
      if (rule.does === "cast") doors.land?.(casterId, rule, (Number(rule.value) || 0) / 100, { target, at: { x: at.x, y: at.y } });
      else if (rule.does === "burst") doors.burst?.(casterId, dead, (theirs.reduce((sum, d) => sum + left(d), 0) * (Number(rule.value) || 0)) / 100, radius, theirs[0]!.id);
      // (one that jumps by itself has gone already)
      else doors.move?.(casterId, { ...dead, dots: theirs.filter((d) => !d.jumps) }, radius);
    }
  }
}

/** Someone died: their links go on to others, for who has it so. */
export function linksMove(target: string, at: { x: number; y: number }): void {
  for (const t of tiesOn(target, "link")) {
    const owner = playerCache.get(t.casterId);
    const rule = owner && !owner.isDead ? passivesOf(owner, "link_moves")[0] : undefined;
    if (rule) doors.relink?.(t, at, Number(rule.radius) || 0);
  }
}

/** The widest a death reaches for any rule. */
const DEATH_REACH_PX = 2000;

/** A creature died: its killer has something of it, and those in the fight near it. */
export function creatureDied(creature: { x: number; y: number; map: string; layerId: string | null }, killerId: string | null): void {
  doors.fallen?.(creature, creature.layerId, null);
  for (const p of playersNear?.(creature, DEATH_REACH_PX) ?? []) {
    const own = String(p.id) === killerId;
    if (own || p.combat) gainFromDeath(p, Math.hypot(p.location.position.x - creature.x, p.location.position.y - creature.y), own, creature);
  }
}
let playersNear: ((at: { x: number; y: number; map: string; layerId: string | null }, radius: number) => any[]) | null = null;
export const setPlayersNear = (fn: typeof playersNear): void => { playersNear = fn; };

/** A player died: at another player's hand, that one has something of it. */
export function playerDied(target: any, killer: any): void {
  const id = String(target.id);
  payDeath((getPlayerDots(id) ?? []).filter((d) => d.pays && d.expiresAt > Date.now()).map((d) => ({ casterId: d.casterId, pays: d.pays! })));
  const pos = target.location?.position;
  if (pos) dottedDied(id, { x: pos.x, y: pos.y }, (getPlayerDots(id) ?? []).filter((d) => d.damagePerTick > 0 && d.expiresAt > Date.now()).map((d) => ({ ...d })), (d) => dotLeft(d));
  if (killer?.stats && !killer.isCreature && String(killer.id) !== id) {
    const a = killer.location?.position, b = target.location?.position;
    gainFromDeath(killer, a && b ? Math.hypot(a.x - b.x, a.y - b.y) : 0, true, b);
  }
  if (pos) linksMove(id, { x: pos.x, y: pos.y });
  if (pos) doors.fallen?.({ x: pos.x, y: pos.y, map: String(target.location.map).replaceAll(".json", "") }, layerManager.getPlayerLayer(id), null, String(target.username));
  letGoOf(id);
}

// ------------------------------------------------------- damage put off

/** A hit that was put off, in what is still to come of it. `by`: whose hit it was, where it was somebody's. */
interface Part { each: number; left: number; by?: string }
const owedBy = (player: any, now: number) => carriedBy(player, "owed", now);
setOwing((player, now) => owedBy(player, now).length > 0);

setPutOff((target, spell, amount, seconds, fromId) => {
  const now = Date.now();
  const ticks = Math.max(1, Math.round(seconds));
  const before = owedBy(target, now).find(({ on }) => on.spell === spell)?.carried;
  const parts: Part[] = [...(before?.more?.parts ?? []), { each: amount / ticks, left: ticks, ...(fromId ? { by: fromId } : {}) }];
  // (one tick more than it needs: the last part is paid before its time is over)
  addCarried(target, spell, { type: "owed", value: 0, casterId: String(target.id), text: "Damage put off", more: { parts }, seconds: ticks + 2 }, { icon: null, particles: null }, now);
  owing.add(String(target.id));
  keepTime();
});

// A duel is over: what its two still owe of each other's hits is not paid. A duel is fought to 1 health, and the debt
// of a hit taken in it would be paid after it, on a loser who has 1 health left: they would die of the duel after all.
// During the duel duelSpares holds such a payment to 1 health, but that ends with the duel. What was owed was one sum
// for all hits, whoever dealt them, so each part now says whose hit it was (Part.by) and only the opponent's go: a debt
// from a creature, or from a fight before the duel, is still paid. A duel is no way out of that.
onDuelOver((aId, bId) => {
  const now = Date.now();
  for (const [targetId, strikerId] of [[aId, bId], [bId, aId]]) {
    const target = playerCache.get(targetId);
    if (!target) continue;
    let forgiven = false;
    for (const { carried } of owedBy(target, now)) {
      const parts = carried.more.parts as Part[];
      const kept = parts.filter((p) => p.by === undefined || duelStriker(p.by) !== strikerId);
      if (kept.length === parts.length) continue;
      carried.more.parts = kept;
      // (nothing left of it: it is over, as when its last part was paid)
      if (!kept.length) carried.expiresAt = now;
      forgiven = true;
    }
    if (forgiven) broadcastEffectsUpdate(target);
  }
});

/**
 * The ties that end with a duel: all that work against who is tied. Four of them deal damage by themselves, long
 * after the moment in which the two cannot harm each other is over (DUEL_GRACE_MS): a link passes on what its caster
 * takes, a doll what its caster deals to others, a debt is paid and a strike that waits comes when their time is up.
 * On a loser at 1 health any of them kills. The others make the caster's next blows worse (sure critical hits, a
 * cloud that strikes along) or belong to damage over time that is gone already.
 * Not "under": it says no more than that a spell was cast on them, and a friendly one stays.
 */
const ENDS_WITH_DUEL: ReadonlySet<TieKind> = new Set<TieKind>(["link", "doll", "debt", "later", "cloud", "sure", "carrier", "haste", "keeps"]);

// A duel is over: what its two hold on each other is ended, and none of it is answered (a debt is not paid, a strike
// that waited does not come). What shows of it on them is taken off in modifiereffects.ts.
onDuelOver((aId, bId) => {
  for (const [targetId, casterId] of [[aId, bId], [bId, aId]]) untieBy(targetId!, (by) => duelStriker(by) === casterId, ENDS_WITH_DUEL);
});

/** Goes on with what a player owes: they came from another server. */
export function resumeOwed(player: any): void {
  if (!owedBy(player, Date.now()).length) return;
  owing.add(String(player.id));
  keepTime();
}

function payOwed(id: string, now: number): void {
  const player = playerCache.get(id);
  const debts = player && !player.isDead && !player.isGhost ? owedBy(player, now) : [];
  if (!debts.length) {
    owing.delete(id);
    return;
  }
  let due = 0;
  for (const { carried } of debts) {
    for (const part of carried.more.parts as Part[]) {
      due += part.each;
      part.left--;
    }
    carried.more.parts = (carried.more.parts as Part[]).filter((p) => p.left > 0);
    if (!carried.more.parts.length) carried.expiresAt = now;
    carried.value = due;
  }
  // (parts of a point are kept for the next time)
  const rest = (player.owedRest ?? 0) + due;
  player.owedRest = rest - Math.floor(rest);
  if (rest >= 1) void lose(player, Math.floor(rest), null, "owed");
}

/** Health lost that nothing makes less any more. */
async function lose(target: any, amount: number, killer: any, source: string): Promise<void> {
  if (!target?.stats || target.isDead || target.isGhost || isHeld(target)) return;
  // (a duelist is not killed by what was put off or passed on: a duel is fought to 1 health)
  const damage = duelSpares(target, survives(target, amount));
  if (!(damage > 0)) return;
  target.stats.health = Math.round(target.stats.health - damage);
  listener.emit(Events.PLAYER_DAMAGED, { attacker: killer, target, damage, isCrit: false, source } as any);
  setPlayerCombat(target, true);
  target.last_attack = performance.now();
  if (target.stats.health <= 0) {
    if (doors.died) await doors.died(target, killer, { damage, isCrit: false });
    else target.stats.health = 1;
    return;
  }
  broadcastToAOIBestEffort(target, packetManager.updateStats({ id: killer?.id ?? target.id, target: target.id, stats: target.stats, isCrit: false, damage }));
  helpInNeed(target);
}

/** A part of other damage on a player: what runs on them counts, but nothing answers it. */
export async function hurtPlayer(target: any, amount: number, by: { id: string; body?: boolean }, source: string): Promise<number> {
  if (!target?.stats || target.isDead || target.isGhost || isHeld(target) || !(amount > 0)) return 0;
  const from: HitFrom = { id: by.id, passed: true, periodic: true, ...(by.body ? { body: true } : {}) };
  const taken = takeHit(target, Math.round(amount), from);
  if (taken.toHealth > 0) await lose(target, taken.toHealth, playerCache.get(by.id) ?? null, source);
  return taken.damage;
}

// ------------------------------------------------------- strikes that wait

/** How many strikes a player has gathered. */
export const gatheredBy = (player: any, now: number = Date.now()): number => carriedBy(player, "gather", now).reduce((sum, { carried }) => sum + carried.value, 0);
setCounter("gathered", (player) => gatheredBy(player));

const strike = (player: any, on: ModifierInstance, gathered: Carried): void => {
  if (gathered.value > 0 && !player.isDead && !player.isGhost) doors.strike?.(player, { spell: on.spell, icon: on.icon }, gathered);
};
/** What a player stored of the damage they took goes to every enemy near. */
function giveBack(player: any, on: ModifierInstance, stored: Carried): void {
  const at = player.location?.position, { since, most, radius } = stored.more ?? {};
  if (!at || player.isDead || player.isGhost) return;
  const amount = Math.min((damageTaken(player, (Date.now() - since) / 1000) * stored.value) / 100, ((Number(player.stats?.total_max_health) || 0) * most) / 100);
  if (amount >= 1) doors.burst?.(String(player.id), { target: String(player.id), x: at.x, y: at.y, dots: [] }, amount, radius, on.spell);
}
setOnCarriedOver((player, on, over) => {
  for (const c of over) {
    if (c.type === "gather") strike(player, on, c);
    if (c.type === "stores_damage") giveBack(player, on, c);
    if (c.type === "heal_below" && c.more.unused > 0 && !c.more.used) healPlayer(player, (c.more.heals[0] * c.more.unused) / 100, playerCache.get(c.casterId) ?? null, on.spell);
    // (once what is over is off them: a spell gives each stat once)
    if (c.type === "afterwards") setTimeout(() => { void giveModifier(player, { name: on.spell, icon: c.more.icon } as unknown as SpellData, { stat: c.more.stat, value: c.value, duration: c.more.lasts }); }, 0);
  }
});

// ------------------------------------------------------- ends

/** What was put off comes at once when it is ended before its time: taking the spell off is no way out of it. */
export function endOwed(player: any, ended: readonly ModifierInstance[]): void {
  const now = Date.now();
  for (const m of ended) {
    // What the spell held on others, and on them, is over with it.
    if (m.expiresAt > now) untie(String(player.id), m.spell);
    over(player, m.spell);
    for (const c of m.carried ?? []) {
      if (c.type === "gather" && c.expiresAt > now) strike(player, m, c);
      if (c.type !== "owed" || c.expiresAt <= now) continue;
      const left = (c.more.parts as Part[]).reduce((sum, p) => sum + p.each * p.left, 0);
      if (left >= 1) void lose(player, Math.round(left), null, "owed");
    }
  }
}

/** Someone died or is gone: nothing holds them any more, and they hold nobody. */
export function letGoOf(target: string): void {
  untie(target);
  if (!target.startsWith("c:")) {
    untieAllOf(target);
    owing.delete(target);
  }
}
