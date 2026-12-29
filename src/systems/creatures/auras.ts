import type { Body } from "../bodylook";
import { addsUp, hasFlag, modifierHarms, modifierSum, strongestBrought, type BroughtStat, type LaterDot } from "../modifierstats";

/** Effects living on a creature: damage/heal over time, stuns, slows, cast lockouts, changed stats. Pure state. */

export const DEFAULT_DOT_MAX_STACKS = 5;
export const DEFAULT_LOCKOUT_MS = 3000;
/** However much slower a changed walking speed makes a creature, it still walks. */
const LEAST_SPEED = 0.1;

export interface CreatureDot {
  /** Spell name; one DoT per spell per creature (stacks refresh it). */
  id: string;
  casterId: string;
  /** When its caster last put it on the creature. */
  laidAt?: number;
  /** Per tick, per stack. Negative values heal. */
  amountPerTick: number;
  intervalMs: number;
  expiresAt: number;
  nextTickAt: number;
  stacks: number;
  maxStacks: number;
  /** How far it jumps to another when the creature dies with it (px). */
  jump?: number;
  /** What it makes of the creature's stats while it is on it, in percent. */
  brings?: BroughtStat[];
  /** How long it lasts in all, and when it is stronger (dots.ts). */
  durationMs?: number;
  later?: LaterDot[];
  /** Below this percent of health the creature does not lose it: it starts over. */
  holds?: number;
  /** What the caster's resource gets when the creature dies with it. */
  pays?: number;
}

/** What a spell holds a creature with, without a changed stat (ties.ts): only shown. */
const TIE_STAT = "tie";

/** A stat changed for a time by a spell: a stat of modifierstats.ts and by how many percent. */
export interface CreatureModifier {
  spell: string;
  stat: string;
  value: number;
  expiresAt: number;
}

export interface CreatureSlow {
  id: string;
  pct: number;
  expiresAt: number;
}

/** Particles only, from a "visual" effect: shown on the creature, with no icon and no effect on it. */
export interface CreatureVisual {
  id: string;
  spell: string;
  expiresAt: number;
}

export interface CreatureAuras {
  dots: CreatureDot[];
  stunUntil: number;
  /** Spell that applied the current stun / lockout, so clients can show its icon. */
  stunSpell: string;
  slows: CreatureSlow[];
  castLockoutUntil: number;
  lockoutSpell: string;
  visuals: CreatureVisual[];
  modifiers: CreatureModifier[];
}

export function createAuras(): CreatureAuras {
  return { dots: [], stunUntil: 0, stunSpell: "", slows: [], castLockoutUntil: 0, lockoutSpell: "", visuals: [], modifiers: [] };
}

export function clearAuras(auras: CreatureAuras): void {
  auras.dots.length = 0;
  auras.slows.length = 0;
  auras.stunUntil = 0;
  auras.stunSpell = "";
  auras.castLockoutUntil = 0;
  auras.lockoutSpell = "";
  auras.visuals.length = 0;
  auras.modifiers.length = 0;
}

export function hasAuras(auras: CreatureAuras, now: number): boolean {
  return auras.dots.length > 0 || auras.slows.some((s) => s.expiresAt > now) || auras.stunUntil > now || auras.castLockoutUntil > now
    || auras.visuals.some((v) => v.expiresAt > now) || auras.modifiers.some((m) => m.expiresAt > now);
}

/** Shows that a spell holds the creature. */
export const showTie = (auras: CreatureAuras, spellName: string, durationMs: number, now: number): boolean => applyModifier(auras, spellName, TIE_STAT, 0, durationMs, now);

/** Takes up to `count` helpful effects off the creature, those with the longest left first. How many went. */
export function dispel(auras: CreatureAuras, count: number, now: number): number {
  const found = [
    ...auras.dots.filter((d) => d.amountPerTick < 0 && d.expiresAt > now).map((d) => ({ until: d.expiresAt, drop: () => { auras.dots = auras.dots.filter((o) => o !== d); } })),
    ...auras.modifiers.filter((m) => m.stat !== TIE_STAT && m.expiresAt > now && !modifierHarms(m.stat, m.value)).map((m) => ({ until: m.expiresAt, drop: () => { auras.modifiers = auras.modifiers.filter((o) => o !== m); } })),
  ].sort((a, b) => b.until - a.until).slice(0, Math.max(0, Math.floor(count)));
  for (const e of found) e.drop();
  return found.length;
}

/** Changes a stat for a while; the same spell again starts the time over. */
export function applyModifier(auras: CreatureAuras, spellName: string, stat: string, value: number, durationMs: number, now: number, most = 0): boolean {
  if (!(durationMs > 0) || !stat) return false;
  const had = most > 0 ? auras.modifiers.find((m) => m.spell === spellName && m.stat === stat && m.expiresAt > now)?.value ?? 0 : 0;
  auras.modifiers = auras.modifiers.filter((m) => m.expiresAt > now && !(m.spell === spellName && m.stat === stat));
  auras.modifiers.push({ spell: spellName, stat, value: addsUp(had, value, most), expiresAt: now + durationMs });
  return true;
}

/** What a stat of the creature is multiplied by. */
export const auraFactor = (auras: CreatureAuras, stat: string, now: number): number =>
  auras.modifiers.length === 0 && auras.dots.length === 0 ? 1 : Math.max(0, 1 + (modifierSum(auras.modifiers, stat, now) + strongestBrought(auras.dots, stat, now)) / 100);

/** What a damage over time still has to deal. */
export const dotLeft = (d: CreatureDot): number =>
  d.expiresAt < d.nextTickAt ? 0 : (Math.floor((d.expiresAt - d.nextTickAt) / d.intervalMs) + 1) * d.amountPerTick * d.stacks;

/** Takes a caster's damage over time off the creature. What it was. */
export function takeDots(auras: CreatureAuras, casterId: string, spell = ""): CreatureDot[] {
  const theirs = (d: CreatureDot) => d.amountPerTick > 0 && d.casterId === casterId && (!spell || d.id.toLowerCase() === spell.toLowerCase());
  const taken = auras.dots.filter(theirs);
  if (taken.length) auras.dots = auras.dots.filter((d) => !theirs(d));
  return taken;
}

/** Puts a copy of a damage over time on the creature, with the time it has left. */
export function copyDot(auras: CreatureAuras, dot: CreatureDot): void {
  auras.dots = [...auras.dots.filter((d) => d.id !== dot.id), { ...dot }];
}

/** Shows a spell's particles on the creature for a while; the same spell again starts the time over. */
export function applyVisual(auras: CreatureAuras, spellName: string, durationMs: number, now: number): boolean {
  if (!(durationMs > 0)) return false;
  auras.visuals = auras.visuals.filter((v) => v.expiresAt > now && v.spell !== spellName);
  auras.visuals.push({ id: `visual:${spellName}`, spell: spellName, expiresAt: now + durationMs });
  return true;
}

/** Apply or refresh a DoT/HoT. Refreshing keeps the tick schedule; stackable DoTs gain a stack. */
export function applyDot(auras: CreatureAuras, ownName: string, casterId: string, effect: SpellEffect, now: number, jump = 0): boolean {
  // (counted as that of another spell, it is one more of those)
  const other = String(effect.as ?? "");
  const spellName = other || ownName;
  const atOnce = Math.max(1, Math.floor(Number(effect.stacks) || 1));
  const amount = Math.trunc((Number(effect.value) || 0) * (effect.power ?? 1));
  const durationMs = (Number(effect.duration) || 0) * 1000;
  const intervalMs = (Number(effect.interval) || 1) * 1000;
  if (amount === 0 || durationMs <= 0 || intervalMs <= 0) return false;
  const stackable = effect.stackable === true;
  const maxStacks = stackable ? Math.max(1, Number(effect.max_stacks) || DEFAULT_DOT_MAX_STACKS) : 1, atMost = Math.max(maxStacks, Number(effect.over) || 0);

  const existing = auras.dots.find((d) => d.id === spellName);
  if (existing) {
    existing.stacks = stackable ? Math.min(existing.stacks + atOnce, atMost) : 1;
    if (!other || amount >= existing.amountPerTick) {
      existing.amountPerTick = amount;
      existing.intervalMs = intervalMs;
    }
    existing.maxStacks = maxStacks;
    if (!other || now + durationMs > existing.expiresAt) {
      existing.expiresAt = now + durationMs;
      existing.durationMs = durationMs;
    }
    existing.later = effect.later;
    existing.pays = effect.pays;
    existing.holds = effect.holds;
    existing.casterId = casterId;
    existing.laidAt = now;
    if (jump > 0) existing.jump = jump;
    existing.brings = effect.brings;
    return true;
  }
  auras.dots.push({ id: spellName, casterId, laidAt: now, amountPerTick: amount, intervalMs, expiresAt: now + durationMs, nextTickAt: now + intervalMs, stacks: stackable ? Math.min(atOnce, atMost) : 1, maxStacks, durationMs, ...(jump > 0 ? { jump } : {}), ...(effect.brings ? { brings: effect.brings } : {}), ...(effect.later ? { later: effect.later } : {}), ...(effect.pays ? { pays: effect.pays } : {}), ...(effect.holds ? { holds: effect.holds } : {}) });
  return true;
}

/** The caster's damage over time, slows and changed stats on the creature last longer: `ms`, or all of their time again and that (only damage over time knows how long that is). Whether anything did. */
export function extendAuras(auras: CreatureAuras, casterId: string, what: string, spells: ReadonlySet<string>, ms: number, restart: boolean, now: number, only = ""): boolean {
  let found = false;
  const later = (e: { expiresAt: number }) => { e.expiresAt += ms; found = true; };
  const theirs = (spell: string) => spells.has(spell.toLowerCase());
  if (what !== "slow") {
    for (const d of auras.dots) {
      if (d.amountPerTick <= 0 || d.casterId !== casterId || d.expiresAt <= now || (only && d.id.toLowerCase() !== only.toLowerCase())) continue;
      if (restart) d.expiresAt = Math.max(d.expiresAt, now + (d.durationMs ?? 0));
      later(d);
    }
  }
  if (what !== "dot") for (const s of auras.slows) if (s.expiresAt > now && theirs(s.id.replace(/^slow:/, ""))) later(s);
  if (what === "all") for (const m of auras.modifiers) if (m.expiresAt > now && theirs(m.spell)) later(m);
  return found;
}

/** A caster's damage over time has at least so long left (ms). Whether that changed anything. */
export function holdDots(auras: CreatureAuras, casterId: string, ms: number, now: number): boolean {
  const ending = auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now && d.expiresAt < now + ms);
  for (const d of ending) d.expiresAt = now + ms;
  return ending.length > 0;
}

/** Whether the creature cannot take a step. */
export const isRooted = (auras: CreatureAuras, now: number): boolean => auras.modifiers.length > 0 && hasFlag(auras.modifiers, "no_move", now);

/**
 * Due ticks since the last call (removing expired DoTs). Amount already includes stacks. `healthPct`: the creature's, for
 * what does not run out on low health. `over`: told of each that ran its whole time.
 */
export function collectDotTicks(
  auras: CreatureAuras, now: number, pace: (dot: CreatureDot) => number = () => 1, healthPct = 100, over: (dot: CreatureDot) => void = () => {},
): Array<{ dot: CreatureDot; amount: number }> {
  const ticks: Array<{ dot: CreatureDot; amount: number }> = [];
  for (let i = auras.dots.length - 1; i >= 0; i--) {
    const dot = auras.dots[i];
    while (dot.nextTickAt <= now && dot.nextTickAt <= dot.expiresAt) {
      ticks.push({ dot, amount: dot.amountPerTick * dot.stacks });
      dot.nextTickAt += dot.intervalMs / Math.max(0.1, pace(dot));
    }
    if (dot.expiresAt > now) continue;
    if (dot.holds && healthPct < dot.holds) dot.expiresAt = now + (dot.durationMs ?? dot.intervalMs);
    else {
      auras.dots.splice(i, 1);
      over(dot);
    }
  }
  return ticks;
}

export function applyStun(auras: CreatureAuras, durationMs: number, now: number, spellName = ""): void {
  if (now + durationMs >= auras.stunUntil) auras.stunSpell = spellName;
  auras.stunUntil = Math.max(auras.stunUntil, now + durationMs);
}

export function isStunned(auras: CreatureAuras, now: number): boolean {
  return auras.stunUntil > now;
}

/** `most` above 0: each time adds the slow again, up to it. */
export function applySlow(auras: CreatureAuras, id: string, pct: number, durationMs: number, now: number, most = 0): void {
  const existing = auras.slows.find((s) => s.id === id);
  const had = most > 0 && existing && existing.expiresAt > now ? existing.pct : 0;
  const clamped = Math.min(99, Math.max(1, had > 0 ? Math.max(had, Math.min(most, had + Math.floor(pct))) : Math.floor(pct)));
  if (existing) {
    existing.pct = clamped;
    existing.expiresAt = now + durationMs;
  } else {
    auras.slows.push({ id, pct: clamped, expiresAt: now + durationMs });
  }
}

/** Movement multiplier: the strongest active slow wins, and changed walking speed counts on top. */
export function slowMultiplier(auras: CreatureAuras, now: number): number {
  let strongest = 0;
  for (let i = auras.slows.length - 1; i >= 0; i--) {
    const s = auras.slows[i];
    if (s.expiresAt <= now) {
      auras.slows.splice(i, 1);
      continue;
    }
    strongest = Math.max(strongest, s.pct);
  }
  return (1 - strongest / 100) * Math.max(LEAST_SPEED, auraFactor(auras, "move_speed", now));
}

export function applyCastLockout(auras: CreatureAuras, durationMs: number, now: number, spellName = ""): void {
  if (now + durationMs >= auras.castLockoutUntil) auras.lockoutSpell = spellName;
  auras.castLockoutUntil = Math.max(auras.castLockoutUntil, now + durationMs);
}

export function isCastLockedOut(auras: CreatureAuras, now: number): boolean {
  return auras.castLockoutUntil > now;
}

export interface AuraPayload {
  id: string;
  kind: "dot" | "hot" | "stun" | "slow" | "lockout" | "visual" | "modifier";
  /** Spell name the client uses to look up the icon ("" when unknown). */
  spell: string;
  /** Debuffs get a red border on the client, buffs (HoTs) a blue one. */
  debuff: boolean;
  /** Icon URL, filled in by the caller that knows the spell data. */
  icon: string | null;
  /** Names of the particles shown on the creature while it lasts (the client has them from SPELL_PARTICLES). */
  particles?: string[];
  /** How it changes the creature's own look. */
  body?: Body;
  remainingMs: number;
  /** Another one each time a spell shows its particles again, so that a hit is seen each time. */
  hit?: number;
  stacks: number;
}

export type AuraState = Omit<AuraPayload, "icon" | "particles" | "body" | "remainingMs" | "hit"> & { expiresAt: number };

export function aurasState(auras: CreatureAuras, now: number): AuraState[] {
  const out: AuraState[] = [];
  for (const d of auras.dots) {
    const hot = d.amountPerTick < 0;
    out.push({ id: d.id, kind: hot ? "hot" : "dot", spell: d.id, debuff: !hot, expiresAt: d.expiresAt, stacks: d.stacks });
  }
  if (auras.stunUntil > now) out.push({ id: "stun", kind: "stun", spell: auras.stunSpell, debuff: true, expiresAt: auras.stunUntil, stacks: 1 });
  for (const s of auras.slows) {
    if (s.expiresAt > now) out.push({ id: s.id, kind: "slow", spell: s.id.replace(/^slow:/, ""), debuff: true, expiresAt: s.expiresAt, stacks: 1 });
  }
  if (auras.castLockoutUntil > now) out.push({ id: "lockout", kind: "lockout", spell: auras.lockoutSpell, debuff: true, expiresAt: auras.castLockoutUntil, stacks: 1 });
  for (const v of auras.visuals) if (v.expiresAt > now) out.push({ id: v.id, kind: "visual", spell: v.spell, debuff: false, expiresAt: v.expiresAt, stacks: 1 });
  const shown = new Map<string, AuraState>();
  for (const m of auras.modifiers) {
    if (m.expiresAt <= now) continue;
    const entry = shown.get(m.spell);
    if (entry) entry.expiresAt = Math.max(entry.expiresAt, m.expiresAt);
    else shown.set(m.spell, { id: `modifier:${m.spell}`, kind: "modifier", spell: m.spell, debuff: m.stat === TIE_STAT || modifierHarms(m.stat, m.value), expiresAt: m.expiresAt, stacks: 1 });
  }
  out.push(...shown.values());
  return out;
}

/** What a spell looks like on a creature: its icon, and the particles its effect of a kind shows. */
export interface AuraLooks {
  icon: (spell: string) => string | null;
  particles: (spell: string, kind: AuraPayload["kind"]) => string[] | undefined;
  body?: (spell: string) => Body | undefined;
}
const PLAIN: AuraLooks = { icon: () => null, particles: () => undefined };

/** The type of spell effect each kind of aura comes from. */
export const AURA_EFFECT: Record<AuraPayload["kind"], string> = {
  dot: "damage_over_time", hot: "heal_over_time", stun: "stun", slow: "slow", lockout: "interrupt", visual: "visual", modifier: "modifier",
};

/** The client's view of aura states at `now`. */
export function auraStatePayload(states: readonly AuraState[], now: number, looks: AuraLooks = PLAIN): AuraPayload[] {
  return states.map(({ expiresAt, ...a }) => {
    const particles = a.spell ? looks.particles(a.spell, a.kind) : undefined;
    const body = a.kind === "visual" ? looks.body?.(a.spell) : undefined;
    return { ...a, remainingMs: Math.max(0, expiresAt - now), icon: a.spell ? looks.icon(a.spell) : null, ...(particles ? { particles } : {}), ...(body ? { body } : {}), ...(a.kind === "visual" ? { hit: expiresAt } : {}) };
  });
}

export function aurasPayload(auras: CreatureAuras, now: number, looks: AuraLooks = PLAIN): AuraPayload[] {
  return auraStatePayload(aurasState(auras, now), now, looks);
}
