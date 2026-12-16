// What can be done on dead creatures: which rule set a body goes by, what keeps a player from it, and the state of the
// bodies that lie on this server (who killed it, what it was used for, who is at it). What a player can do on one is
// worked out from that state alone, so a neighboring server that is sent it answers the same.
import type { Activity, Step, TextKey } from "./model";
import { forLevel, type RuleSet } from "./rulesets";
import type { Offer } from "./tiles";

/** What is known of a body. Names are lowercase. */
export interface BodyState {
  /** The activities it was used up for. */
  used: number[];
  /** Those who killed it. */
  group: string[];
  /** Those for whom loot is left on it. */
  looters: string[];
  /** Everyone has their own loot on it (dungeons). */
  personal: boolean;
}

/** What creature it was: `template` is the id of what the developer made it from. */
export interface BodyOf { type: string; level: number; template: number }

/** What a player is told of what can be done on a body. `barred`: something about the body keeps them from it now, such as loot left on it. */
export interface BodyUse { activity: number; name: string; verb: string; reach: number; profession: number | null; barred?: true }

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

/** The rule set an activity goes by for a creature, as it is for its level: one that names it, then one for its type. The oldest of those that fit alike. */
export function ruleForBody(activity: number, rules: readonly RuleSet[], of: BodyOf): RuleSet | null {
  const own = rules.filter((rule) => rule.activity_id === activity).sort((a, b) => a.id - b.id), type = lower(of.type);
  const rule = own.find(({ creatures }) => creatures.named.includes(of.template))
    ?? own.find(({ creatures }) => creatures.types.some((one) => one.type === type && one.from <= of.level && of.level <= one.to));
  return rule ? forLevel(rule, of.level) : null;
}

/** What keeps a player from doing an activity on a body, or null. */
export function bodyBars({ id, body }: Pick<Activity, "id" | "body">, state: BodyState, username: string): TextKey | null {
  const name = lower(username);
  if (state.used.includes(id)) return "lost";
  if (body.who === "group" && !state.group.includes(name)) return "notyours";
  return body.looted && (state.personal ? state.looters.includes(name) : state.looters.length > 0) ? "unlooted" : null;
}

/** The state of a body as another server sent it, or null for what is none. */
export function readBodyState(raw: any): BodyState | null {
  if (!raw || ![raw.used, raw.group, raw.looters].every(Array.isArray)) return null;
  return { used: raw.used.map(Number), group: raw.group.map(lower), looters: raw.looters.map(lower), personal: !!raw.personal };
}

// ------------------------------------------------------------------ what there is to do

let known: Activity[] = [], knownRules: RuleSet[] = [];

/** The activities there are and their rule sets, read again after each save. Kept here: they are asked for every body a player sees. */
export function useActivities(activities: readonly Activity[], rules: readonly RuleSet[]): void {
  known = activities.filter((activity) => activity.where === "creatures");
  knownRules = rules.filter((rule) => known.some((activity) => activity.id === rule.activity_id));
}

/** Whether anything can be done on any creature. */
export const bodiesMatter = (): boolean => knownRules.length > 0;

/** What can be done on a creature by some rule set and was not done yet, whoever asks. */
export const offersOn = (of: BodyOf, state: BodyState): Offer[] =>
  known.filter((activity) => !state.used.includes(activity.id)).flatMap((activity) => {
    const rule = ruleForBody(activity.id, knownRules, of);
    return rule ? [{ activity, rule }] : [];
  });

/** What can be done on a body, with what the body itself keeps a player from marked: they are told why when they try. */
export const usesOfBody = (of: BodyOf, state: BodyState, username: string): BodyUse[] =>
  offersOn(of, state).map(({ activity, rule }) => ({
    activity: activity.id, name: activity.name, verb: activity.verb, reach: activity.reach, profession: rule!.profession_id, ...(bodyBars(activity, state, username) && { barred: true as const }),
  }));

/** How long (ms) a body stays at least for what can still be done on it. 0: nothing can. */
export const stayOf = (of: BodyOf, state: BodyState): number =>
  Math.max(0, ...offersOn(of, state).filter(({ activity: { body } }) => body.who === "anyone" || state.group.length > 0).map(({ activity }) => activity.body.stays));

// ------------------------------------------------------------------ those that lie here

interface Body {
  used: Set<number>;
  group: string[];
  personal: boolean;
  /** Its loot is still being rolled: who will have some is not known yet. */
  rolling: boolean;
  /** It was used for something it goes away after. */
  done: boolean;
  /** player id -> until when they are at it */
  holders: Map<string, number>;
}
const bodies = new Map<number, Body>();

/** The longest a try can hold a body, whatever its steps say. */
const HOLD_MAX_MS = 3_600_000;
/** What a try has past its steps, for what is asked and written around them. */
const HOLD_EXTRA_MS = 5000;

let lootOf: (creatureId: number) => string[] = () => [];
/** Who tells for whom loot is left on a body (creatures/kill.ts). Answers who did before. */
export function setLootOf(names: typeof lootOf): typeof lootOf {
  const before = lootOf;
  lootOf = names;
  return before;
}

let changed: (creatureId: number) => void = () => {};
/** Who is told when what can be done on a body may have changed (creatures/index.ts). Answers who was before. */
export function onBodyChanged(tell: typeof changed): typeof changed {
  const before = changed;
  changed = tell;
  return before;
}

/** A creature died here. `group`: who it gives its rewards to, none for one nobody earned anything for. */
export function died(creatureId: number, group: readonly string[], personal: boolean): void {
  bodies.set(creatureId, { used: new Set(), group: group.map(lower).sort(), personal, rolling: group.length > 0, done: false, holders: new Map() });
}

/** The loot of a body is on it, or it has none. */
export function lootKnown(creatureId: number): void {
  const body = bodies.get(creatureId);
  if (body) body.rolling = false;
  changed(creatureId);
}

/** Loot was taken from a body. */
export const lootTaken = (creatureId: number): void => changed(creatureId);

export function bodyState(creatureId: number): BodyState | null {
  const body = bodies.get(creatureId);
  if (!body) return null;
  return { used: [...body.used].sort((a, b) => a - b), group: body.group, looters: body.rolling ? body.group : lootOf(creatureId).map(lower).sort(), personal: body.personal };
}

/** It is gone. */
export const forgetBody = (creatureId: number): void => void bodies.delete(creatureId);

/** The longest (ms) the steps of a try can take. `lag`: how late a press of a timing bar may come in. */
export const holdFor = (steps: readonly Step[], lag: number): number =>
  Math.min(HOLD_MAX_MS, steps.reduce((all, step) => all + (step.kind === "cast" ? step.ms : step.kind === "timing" ? (step.hits + step.misses) * (step.round + lag) : 0), HOLD_EXTRA_MS));

/** A player is at a body: it stays until they let go, or `ms` from now. */
export const hold = (creatureId: number, playerId: string, ms: number, now = Date.now()): void => void bodies.get(creatureId)?.holders.set(String(playerId), now + ms);
export const letGo = (creatureId: number, playerId: string): void => void bodies.get(creatureId)?.holders.delete(String(playerId));
/** A player left: they are at no body any more. */
export function letGoAll(playerId: string): void {
  for (const body of bodies.values()) body.holders.delete(String(playerId));
}
export const isHeld = (creatureId: number, now = Date.now()): boolean => [...(bodies.get(creatureId)?.holders.values() ?? [])].some((until) => until > now);

/** Uses a body up for an activity. False: someone was faster, or it is gone. */
export function useUp(creatureId: number, activity: number): boolean {
  const body = bodies.get(creatureId);
  if (!body || body.used.has(activity)) return false;
  body.used.add(activity);
  changed(creatureId);
  return true;
}

/** What a body was used up for could not be written: it can be done on it again. */
export function giveBack(creatureId: number, activity: number): void {
  if (bodies.get(creatureId)?.used.delete(activity)) changed(creatureId);
}

/** A body was used for something it goes away after: it goes once no loot is left on it and nobody is at it. */
export function done(creatureId: number): void {
  const body = bodies.get(creatureId);
  if (body) body.done = true;
}

/** Whether a body goes away now. `until`: when its time is over. */
export function bodyGoes(creatureId: number, until: number, now = Date.now()): boolean {
  const body = bodies.get(creatureId);
  if (now < until && !body?.done) return false;
  if (isHeld(creatureId, now)) return false;
  return now >= until || bodyState(creatureId)!.looters.length === 0;
}
