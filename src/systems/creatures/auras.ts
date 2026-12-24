/** Effects living on a creature: damage/heal over time, stuns, slows, cast lockouts. Pure state. */

export const DEFAULT_DOT_MAX_STACKS = 5;
export const DEFAULT_LOCKOUT_MS = 3000;

export interface CreatureDot {
  /** Spell name; one DoT per spell per creature (stacks refresh it). */
  id: string;
  casterId: string;
  /** Per tick, per stack. Negative values heal. */
  amountPerTick: number;
  intervalMs: number;
  expiresAt: number;
  nextTickAt: number;
  stacks: number;
  maxStacks: number;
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
}

export function createAuras(): CreatureAuras {
  return { dots: [], stunUntil: 0, stunSpell: "", slows: [], castLockoutUntil: 0, lockoutSpell: "", visuals: [] };
}

export function clearAuras(auras: CreatureAuras): void {
  auras.dots.length = 0;
  auras.slows.length = 0;
  auras.stunUntil = 0;
  auras.stunSpell = "";
  auras.castLockoutUntil = 0;
  auras.lockoutSpell = "";
  auras.visuals.length = 0;
}

export function hasAuras(auras: CreatureAuras, now: number): boolean {
  return auras.dots.length > 0 || auras.slows.some((s) => s.expiresAt > now) || auras.stunUntil > now || auras.castLockoutUntil > now
    || auras.visuals.some((v) => v.expiresAt > now);
}

/** Shows a spell's particles on the creature for a while; the same spell again starts the time over. */
export function applyVisual(auras: CreatureAuras, spellName: string, durationMs: number, now: number): boolean {
  if (!(durationMs > 0)) return false;
  auras.visuals = auras.visuals.filter((v) => v.expiresAt > now && v.spell !== spellName);
  auras.visuals.push({ id: `visual:${spellName}`, spell: spellName, expiresAt: now + durationMs });
  return true;
}

/** Apply or refresh a DoT/HoT. Refreshing keeps the tick schedule; stackable DoTs gain a stack. */
export function applyDot(auras: CreatureAuras, spellName: string, casterId: string, effect: SpellEffect, now: number): boolean {
  const amount = Math.trunc(Number(effect.value) || 0);
  const durationMs = (Number(effect.duration) || 0) * 1000;
  const intervalMs = (Number(effect.interval) || 1) * 1000;
  if (amount === 0 || durationMs <= 0 || intervalMs <= 0) return false;
  const stackable = effect.stackable === true;
  const maxStacks = stackable ? Math.max(1, Number(effect.max_stacks) || DEFAULT_DOT_MAX_STACKS) : 1;

  const existing = auras.dots.find((d) => d.id === spellName);
  if (existing) {
    existing.stacks = stackable ? Math.min(existing.stacks + 1, maxStacks) : 1;
    existing.amountPerTick = amount;
    existing.intervalMs = intervalMs;
    existing.maxStacks = maxStacks;
    existing.expiresAt = now + durationMs;
    existing.casterId = casterId;
    return true;
  }
  auras.dots.push({ id: spellName, casterId, amountPerTick: amount, intervalMs, expiresAt: now + durationMs, nextTickAt: now + intervalMs, stacks: 1, maxStacks });
  return true;
}

/** Due ticks since the last call (removing expired DoTs). Amount already includes stacks. */
export function collectDotTicks(auras: CreatureAuras, now: number): Array<{ dot: CreatureDot; amount: number }> {
  const ticks: Array<{ dot: CreatureDot; amount: number }> = [];
  for (let i = auras.dots.length - 1; i >= 0; i--) {
    const dot = auras.dots[i];
    while (dot.nextTickAt <= now && dot.nextTickAt <= dot.expiresAt) {
      ticks.push({ dot, amount: dot.amountPerTick * dot.stacks });
      dot.nextTickAt += dot.intervalMs;
    }
    if (dot.expiresAt <= now) auras.dots.splice(i, 1);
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

export function applySlow(auras: CreatureAuras, id: string, pct: number, durationMs: number, now: number): void {
  const clamped = Math.min(99, Math.max(1, Math.floor(pct)));
  const existing = auras.slows.find((s) => s.id === id);
  if (existing) {
    existing.pct = clamped;
    existing.expiresAt = now + durationMs;
  } else {
    auras.slows.push({ id, pct: clamped, expiresAt: now + durationMs });
  }
}

/** Movement multiplier: the strongest active slow wins. */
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
  return 1 - strongest / 100;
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
  kind: "dot" | "hot" | "stun" | "slow" | "lockout" | "visual";
  /** Spell name the client uses to look up the icon ("" when unknown). */
  spell: string;
  /** Debuffs get a red border on the client, buffs (HoTs) a blue one. */
  debuff: boolean;
  /** Icon URL, filled in by the caller that knows the spell data. */
  icon: string | null;
  /** Names of the particles shown on the creature while it lasts (the client has them from SPELL_PARTICLES). */
  particles?: string[];
  remainingMs: number;
  stacks: number;
}

export type AuraState = Omit<AuraPayload, "icon" | "particles" | "remainingMs"> & { expiresAt: number };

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
  return out;
}

/** What a spell looks like on a creature: its icon, and the particles its effect of a kind shows. */
export interface AuraLooks {
  icon: (spell: string) => string | null;
  particles: (spell: string, kind: AuraPayload["kind"]) => string[] | undefined;
}
const PLAIN: AuraLooks = { icon: () => null, particles: () => undefined };

/** The type of spell effect each kind of aura comes from. */
export const AURA_EFFECT: Record<AuraPayload["kind"], string> = {
  dot: "damage_over_time", hot: "heal_over_time", stun: "stun", slow: "slow", lockout: "interrupt", visual: "visual",
};

/** The client's view of aura states at `now`. */
export function auraStatePayload(states: readonly AuraState[], now: number, looks: AuraLooks = PLAIN): AuraPayload[] {
  return states.map(({ expiresAt, ...a }) => {
    const particles = a.spell ? looks.particles(a.spell, a.kind) : undefined;
    return { ...a, remainingMs: Math.max(0, expiresAt - now), icon: a.spell ? looks.icon(a.spell) : null, ...(particles ? { particles } : {}) };
  });
}

export function aurasPayload(auras: CreatureAuras, now: number, looks: AuraLooks = PLAIN): AuraPayload[] {
  return auraStatePayload(aurasState(auras, now), now, looks);
}
