/** Creature ability scheduling: which ability is ready now. Pure functions. */
import { randInt, type Rng } from "./constants";
import type { CreatureAbility } from "./types";
import { modeReaches, type DungeonMode } from "../dungeons/modes";

export type AbilityTrigger = "combat_timer" | "hp_below" | "on_aggro" | "on_death" | "on_evade" | "target_casting" | "ooc_timer" | "fight_time";

export interface AbilityState {
  nextReadyAt: number;
  /** One-shot triggers (hp_below, on_aggro, fight_time) fire once per combat. */
  fired: boolean;
}

const byMode = new WeakMap<CreatureAbility[], Partial<Record<DungeonMode, CreatureAbility[]>>>();

/** The abilities a creature has in its dungeon mode. The same list again for the same abilities. */
export function abilitiesIn(all: CreatureAbility[], mode: DungeonMode = "normal"): CreatureAbility[] {
  let kept = byMode.get(all);
  if (!kept) byMode.set(all, kept = {});
  return kept[mode] ??= all.every((a) => modeReaches(mode, a.min_mode ?? "normal")) ? all : all.filter((a) => modeReaches(mode, a.min_mode ?? "normal"));
}

export function rollCooldown(ability: CreatureAbility, r: Rng): number {
  return randInt(ability.cooldown_min_ms, Math.max(ability.cooldown_min_ms, ability.cooldown_max_ms), r);
}

export function rollInitialDelay(ability: CreatureAbility, r: Rng): number {
  return randInt(ability.initial_cd_min_ms, Math.max(ability.initial_cd_min_ms, ability.initial_cd_max_ms), r);
}

/** Reset per-combat scheduling (called when a creature enters combat, and on evade). */
export function resetAbilityStates(states: Map<number, AbilityState>, abilities: CreatureAbility[], now: number, r: Rng): void {
  states.clear();
  for (const a of abilities) {
    const delay = a.trigger === "combat_timer" || a.trigger === "target_casting" || a.trigger === "ooc_timer" ? rollInitialDelay(a, r) : 0;
    states.set(a.id, { nextReadyAt: now + delay, fired: false });
  }
}

export interface AbilityConditions {
  now: number;
  healthPct: number;
  inCombat: boolean;
  victimCasting: boolean;
  /** How long it has been fighting. */
  foughtMs?: number;
}

/** Whether the fight is in the phase an ability belongs to. */
export const inPhase = (ability: Pick<CreatureAbility, "health_from" | "health_to">, healthPct: number): boolean =>
  healthPct <= (ability.health_from ?? 100) && (!(ability.health_to > 0) || healthPct > ability.health_to);

/** Whether a single ability's trigger condition holds (ignores chance and targeting). */
export function isTriggered(ability: CreatureAbility, state: AbilityState | undefined, c: AbilityConditions): boolean {
  if (!state || c.now < state.nextReadyAt) return false;
  if (c.inCombat && !inPhase(ability, c.healthPct)) return false;
  switch (ability.trigger as AbilityTrigger) {
    case "combat_timer":
      return c.inCombat;
    case "hp_below":
      return c.inCombat && !state.fired && c.healthPct <= ability.trigger_value;
    case "on_aggro":
      return c.inCombat && !state.fired;
    case "fight_time":
      return c.inCombat && !state.fired && (c.foughtMs ?? 0) >= ability.trigger_value * 1000;
    case "target_casting":
      return c.inCombat && c.victimCasting;
    case "ooc_timer":
      return !c.inCombat;
    default:
      // on_death / on_evade fire from their events, never from the scheduler.
      return false;
  }
}

/** Triggered abilities, highest priority first (ties keep table order). */
export function readyAbilities(abilities: CreatureAbility[], states: Map<number, AbilityState>, c: AbilityConditions): CreatureAbility[] {
  return abilities
    .map((a, i) => ({ a, i }))
    .filter(({ a }) => isTriggered(a, states.get(a.id), c))
    .sort((x, y) => y.a.priority - x.a.priority || x.i - y.i)
    .map(({ a }) => a);
}

/** Whether `later` is the same timed spell for the part of the fight that begins where `ability` ends. */
const takesOver = (later: CreatureAbility, ability: CreatureAbility): boolean =>
  later.id !== ability.id && later.spell_id === ability.spell_id && later.trigger === "combat_timer" && ability.trigger === "combat_timer" &&
  ability.health_to > 0 && later.health_from <= ability.health_to;

/**
 * Record that an ability was used (or skipped by its chance roll): start its cooldown, `slower` times as long. Those of `all` that
 * are the same spell in a later phase wait as long, so that a new phase does not begin with the spell that was used a moment ago.
 */
export function markUsed(ability: CreatureAbility, states: Map<number, AbilityState>, now: number, r: Rng, slower = 1, all: CreatureAbility[] = []): void {
  const state = states.get(ability.id) ?? { nextReadyAt: 0, fired: false };
  state.fired = true;
  state.nextReadyAt = now + rollCooldown(ability, r) * slower;
  states.set(ability.id, state);
  for (const later of all) {
    const waits = takesOver(later, ability) && states.get(later.id);
    if (waits) waits.nextReadyAt = Math.max(waits.nextReadyAt, state.nextReadyAt);
  }
}
