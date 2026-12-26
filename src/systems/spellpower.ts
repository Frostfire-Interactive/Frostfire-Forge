import { inARow, noteCast, walkedSince } from "./castmemory";
import subclasses, { type PassiveRule } from "./subclasses";
import { addedStillFits, DOT_STAT_KEYS } from "./effectrules";
import { castSecondsOf, hasOf, modifierFactor, modifierPercent, readiedFor, takeReadied } from "./modifiers";
import { gainResource, resourceOf, resourceValue, spendResource } from "./resources";
import { modifierHarms, type BroughtStat } from "./modifierstats";
import { strongestWhen, type From } from "./selfstate";
import { spellHasHostileEffects } from "./spelleffects";
import { spellStrength, talentRules } from "./talents";

// What a spell's own effects, the caster's passive and talents and what runs on the caster make of its strength.

/** What a target is in, for the "stronger on a target that is" rules. */
export interface TargetState {
  slowed: boolean; stunned: boolean; walking: boolean; healthPct: number;
  /** Under the caster's damage over time, how many stacks of it, and under their heal over time. */
  myDot: boolean; myDots: number; myHot: boolean;
  /** Under anybody's damage over time. */
  dotted?: boolean;
  /** Whether it is under a spell of the caster's, by its first rank. */
  under?: (spell: string) => boolean;
  /** Whether it is in an area of the caster's, of one spell. */
  inArea?: (spell: string) => boolean;
  /** Whether an enemy this near (px) to it is under the caster's damage over time. */
  nearMyDot?: (px: number) => boolean;
  /** How far it is from the caster (px), and how many of the caster's spells it is under. */
  far?: () => number;
  mySpells?: () => number;
  /** It is the only one the spell hits. */
  alone?: boolean;
  /** How many harmful effects are on it, whoever put them there. */
  harms?: () => number;
}
/** A cast of a neighbouring node is never taken as stronger than this. */
const MOST_POWER = 10, MOST_STACKS = 100;
export const NO_STATE: TargetState = { slowed: false, stunned: false, walking: false, healthPct: 100, myDot: false, myDots: 0, myHot: false };

export const effectsOf = (spell: any, type: string): any[] => (Array.isArray(spell?.effects) ? spell.effects : []).filter((e: any) => e?.type === type);
export const effectOf = (spell: any, type: string): any | undefined => effectsOf(spell, type)[0];

export const harms = (spell: any): boolean => (Number(spell?.damage) || 0) > 0 || spellHasHostileEffects(spell);

export function passivesOf(caster: any, type: string): PassiveRule[] {
  return [...(subclasses.held(caster)?.passives ?? []), ...talentRules(caster)].filter((p) => p?.type === type);
}

/** What the player's rules that wait for a moment make of a stat, in percent. `from`: where a blow on them comes from. */
export const whenPercent = (player: any, stat: string, from: From | null = null): number =>
  strongestWhen(passivesOf(player, "stat_when"), player, stat, from) +
  passivesOf(player, "stat_each").reduce((sum, p) => sum + (p.stat === stat ? (Number(p.value) || 0) * countOf(player, p) : 0), 0);

/** What there can be several of, for "stat_each": set by those that know. */
const counters = new Map<string, (player: any, rule: any) => number>();
export const setCounter = (each: string, count: (player: any, rule: any) => number): void => { counters.set(each, count); };
const countOf = (player: any, rule: any): number => atMost(counters.get(String(rule.each))?.(player, rule) ?? 0, rule.most);
/** 0 is no limit. */
const atMost = (count: number, most: unknown): number => (Number(most) > 0 ? Math.min(count, Number(most)) : count);

/** What the damage or the healing a player does is multiplied by, whatever the spell. */
export const doneFactor = (caster: any, stat: "damage_dealt" | "healing_done"): number =>
  Math.max(0, 1 + (modifierPercent(caster, stat) + whenPercent(caster, stat)) / 100);

export const passiveSum = (caster: any, type: string): number => passivesOf(caster, type).reduce((sum, p) => sum + (Number(p.value) || 0), 0);

/** Whether a target is in the state a rule names. */
export function inState(state: TargetState, rule: any): boolean {
  switch (rule?.state) {
    case "slowed": return state.slowed;
    case "stunned": return state.stunned;
    case "held": return state.slowed || state.stunned;
    case "walking": return state.walking;
    case "low_health": return state.healthPct < (Number(rule.threshold) || 0);
    case "high_health": return state.healthPct > (Number(rule.threshold) || 0);
    case "distant": return !!state.far && state.far() > (Number(rule.near) || 0);
    case "close": return !!state.far && state.far() <= (Number(rule.near) || 0);
    case "my_dot": return state.myDot;
    case "dotted": return !!state.dotted;
    case "my_hot": return state.myHot;
    case "my_spell": return !!state.under?.(String(rule.of ?? ""));
    case "my_area": return !!state.inArea?.(String(rule.of ?? ""));
    case "alone": return !!state.alone;
    case "each_dot": return state.myDots > 0;
    case "each_harm": return (state.harms?.() ?? 0) > 0;
    case "lost_health": return state.healthPct < 100;
    default: return false;
  }
}

/** How far a spell of the caster's reaches now. */
export const rangeOf = (caster: any, spell: SpellData): number =>
  (Number(spell.range) || 100) * modifierFactor(caster, "range") * (harms(spell) ? 1 : modifierFactor(caster, "heal_range"));

/** A player's chance of a critical hit now, in percent, and their stats with it. */
export const critChance = (caster: any): number => Math.max(0, (Number(caster?.stats?.stat_critical_chance) || 0) + whenPercent(caster, "critical_chance"));
/** The critical chance of one spell of the caster's against a target, in percent. */
export const critChanceOn = (caster: any, spell: any, state: TargetState): number => critChance(caster) + atTheMoment(caster, spell, "crit", state, true);
export const critStats = (caster: any): any => ({ ...caster?.stats, stat_critical_chance: critChance(caster) });

/** The spell with only those of its effects that happen to a target in this state (`when`, on what talents add). */
export function fitted(spell: SpellData, state: TargetState): SpellData {
  if (!Array.isArray(spell?.effects) || !spell.effects.some((e) => e?.when)) return spell;
  return { ...spell, effects: spell.effects.filter((e) => !e?.when || isWhen(state, e)) };
}

const healthPercent = (player: any): number => (100 * (Number(player?.stats?.health) || 0)) / Math.max(1, Number(player?.stats?.total_max_health) || 1);

/** Whether a target is in what `when` of a rule or an effect asks for. */
export const isWhen = (state: TargetState, e: any): boolean =>
  e.when === "near_my_dot" ? !!state.nearMyDot?.(Number(e.near) || 0) : inState(state, { state: e.when, threshold: e.threshold, of: e.of, near: e.near });

/**
 * What the talents of the caster that wait for a moment give a spell, in percent. `state` null: only what the caster
 * holds, and did before this cast at `targetId`, counts.
 */
export function atTheMoment(caster: any, spell: any, gives: string, state: TargetState | null, holds: boolean, targetId?: string): number {
  let sum = 0;
  const id = String(caster?.id);
  const name = String(spell?.name ?? "").toLowerCase();
  for (const rule of talentRules(caster)) {
    if (rule.type !== "spell_when" || rule.gives !== gives || String(rule.spell).toLowerCase() !== name) continue;
    const value = Number(rule.value) || 0;
    if (rule.when === "resource") { if (holds && resourceValue(caster) >= (Number(rule.amount) || 0)) sum += value; }
    else if (rule.when === "own_spell") { if (holds && hasOf(caster, String(rule.of))) sum += value; }
    else if (rule.when === "own_low") { if (holds && healthPercent(caster) < (Number(rule.threshold) || 0)) sum += value; }
    else if (rule.when === "each_resource") { if (holds) sum += value * atMost(resourceValue(caster), rule.most); }
    else if (rule.when === "streak") { if (holds) sum += value * atMost(inARow(id, name, targetId), rule.most); }
    else if (rule.when === "walked") { if (holds) sum += value * atMost(walkedSince(id, name), rule.most); }
    else if (state && rule.when === "each_dot") sum += value * atMost(state.myDots, rule.most);
    else if (state && rule.when === "dots") { if (state.myDots >= (Number(rule.amount) || 1)) sum += value; }
    else if (state && rule.when === "each_spell") sum += value * atMost(state.mySpells?.() ?? 0, rule.most);
    else if (state && isWhen(state, rule)) sum += value;
  }
  return sum;
}

/** How long a player's cast of a spell takes, at a target in this state (null: at none). */
export function castSecondsAt(caster: any, spell: any, state: TargetState | null, targetId?: string): number {
  const seconds = castSecondsOf(caster, spell?.cast_time);
  if (!(seconds > 0)) return seconds;
  const less = atTheMoment(caster, spell, "cast_time", state, true, targetId) - whenPercent(caster, "cast_time") + readiedFor(caster, String(spell.name), targetId).filter((r) => r.gives === "cast_time").reduce((sum, r) => sum + r.value, 0);
  return Math.max(0, seconds * (1 - less / 100));
}

/** What a spell's damage to players is multiplied by, next to its damage to creatures. */
export const againstPlayers = (spell: any): number => {
  const percent = spell?.player_strength;
  return percent === null || percent === undefined ? 1 : Math.max(0, Number(percent) || 0) / 100;
};

/** Whether the spell does anything at all to a target in this state. */
export const reaches = (spell: any, state: TargetState): boolean =>
  effectsOf(spell, "condition").every((c) => !c.required || inState(state, c));

/** What damage or healing is multiplied by for the state its target is in. */
export function stateFactor(caster: any, spell: any, state: TargetState, healing = false): number {
  let own = 0;
  for (const c of effectsOf(spell, "condition")) if (inState(state, c)) own += (Number(c.value) || 0) * (c.state === "each_dot" ? atMost(state.myDots, c.most) : c.state === "each_harm" ? atMost(state.harms?.() ?? 0, c.most) : c.state === "lost_health" ? 1 - state.healthPct / 100 : 1);
  // (what the caster holds counted when the spell was let go)
  own += atTheMoment(caster, spell, "power", state, false);
  let passive = 0;
  if (healing) {
    for (const p of passivesOf(caster, "more_healing_to")) if (inState(state, p)) passive += Number(p.value) || 0;
    for (const p of passivesOf(caster, "heal_low")) if (state.healthPct < (Number(p.threshold) || 0)) passive += Number(p.value) || 0;
  } else {
    for (const p of passivesOf(caster, "more_damage_to")) if (inState(state, p)) passive += Number(p.value) || 0;
  }
  return (1 + own / 100) * (1 + passive / 100);
}

/** The states a hit of the spell ends on such a target. */
export function endedStates(spell: any, state: TargetState): { slow: boolean; stun: boolean; dots: boolean } {
  const out = { slow: false, stun: false, dots: false };
  for (const c of effectsOf(spell, "condition")) {
    if (!c.consume || !inState(state, c)) continue;
    if (c.state === "slowed" || c.state === "held") out.slow = true;
    if (c.state === "stunned" || c.state === "held") out.stun = true;
    if (c.state === "my_dot") out.dots = true;
  }
  return out;
}

/** The share of their own damage over time that heals the caster, in percent: their passive's and what runs on them. */
export const leechPercent = (caster: any): number => Math.max(0, passiveSum(caster, "dot_leech") + modifierPercent(caster, "dot_leech"));

export const chainLoss = (caster: any, chain: any): number => Math.max(0, (Number(chain?.value) || 0) - passiveSum(caster, "chain_keep"));

/** What the caster pays with their health for a spell. */
export const healthCost = (caster: any, spell: any): number =>
  Math.round(((Number(caster?.stats?.total_max_health) || 0) * (Number(effectOf(spell, "health_cost")?.value) || 0)) / 100);

/** What the caster is short of, in words, or null: a spell that spends the resource needs some of it. */
export function resourceRefusal(caster: any, spell: any): string | null {
  const spend = effectOf(spell, "spend_resource");
  const resource = spend ? resourceOf(caster) : null;
  if (!resource) return null;
  const least = Math.min(resource.max, Math.max(1, Number(spend.value) || 1));
  return resourceValue(caster) < least ? `You need at least ${least} ${resource.name}.` : null;
}

/** A spell let go: what its caster made of it at that moment, for everything it does from here on. */
export interface SpellCast {
  /** What it is aimed at, when its caster does not say so: the end of a step it hits those along. */
  toward?: { x: number; y: number };
  /** The spell, its lasting effects carrying the caster's strength (`power`). */
  spell: SpellData;
  /** What its damage and its healing are multiplied by. */
  damage: number;
  heal: number;
  /** How much of the resource it used up. */
  spent: number;
  /** Shares of other spells its target gets too. */
  also?: AlsoCast[];
  /** The middle of its area, when that is not the caster or the spot it was aimed at. */
  at?: { x: number; y: number };
  /** The way a step of it went. */
  path?: { from: { x: number; y: number }; to: { x: number; y: number } };
  /** What it gave its caster so far, for what is limited for each cast (spellthen.ts). */
  gave?: Map<string, number>;
}
export interface AlsoCast {
  cast: SpellCast; when?: string; threshold?: number; of?: string; near?: number;
  /** Those near the target get it too: how near, how many at most (0: all), and whether the target itself does not. */
  radius?: number; count?: number; skip?: boolean;
}

/** Whether an effect of the spell is for the caster, whoever the spell is cast on. */
export const forCaster = (spell: any, effect: any): boolean =>
  effect?.type === "modifier" && (effect.who ? effect.who === "caster" : harms(spell) && !modifierHarms(effect.stat, effect.value));
/** Whether an effect of the spell is for whoever it is cast on. */
export const forTarget = (spell: any, effect: any): boolean => !effect?.who && !forCaster(spell, effect);

/** The spell without anything done to it: for what is not cast by a player. */
export const plainCast = (spell: SpellData): SpellCast => ({ spell, damage: 1, heal: 1, spent: 0 });

/** The effects of a spell that carry a strength of their own, which a cast gives them. */
const LASTING = new Set(["damage_over_time", "heal_over_time", "heal_when_hit", "absorbtion", "heal_below", "struck"]);
/** What a spell leaves on a target: what those around it get too when a splash carries it. */
const LEFT_BEHIND = new Set([...LASTING, "slow", "stun", "modifier", "push", "jump_on_death", "condition", "mark", "link", "taunt", "death_resource", "sure_crits"]);

/** The same cast for those around its target: what it leaves on them, the strength of it at `share`. `at`: where its target stands. */
export function carried(cast: SpellCast, share: number, at: { x: number; y: number }): SpellCast {
  const effects = (cast.spell.effects ?? []).filter((e) => LEFT_BEHIND.has(e?.type)).map((e) => {
    if (LASTING.has(e.type)) return { ...e, power: (e.power ?? 1) * share };
    return e.type === "push" && e.from === "target" ? { ...e, at } : e;
  });
  return { spell: { ...cast.spell, effects }, damage: cast.damage, heal: cast.heal, spent: cast.spent };
}

/**
 * A share of another spell of the caster's, on top of `main`: its hit, and what it does over time. All of it is the
 * spell itself; less of it runs under the name of `main`, so that it never takes the place of a whole one.
 */
export function shareOf(caster: any, main: SpellData, other: SpellData, share: number): SpellCast {
  const strength = share * spellStrength(caster, other.name);
  const damage = strength * doneFactor(caster, "damage_dealt"), heal = strength * doneFactor(caster, "healing_done");
  const marks = dotMarks(caster, other);
  const effects = (other.effects ?? []).filter((e) => LASTING.has(e?.type) || (share >= 1 && (e?.type === "jump_on_death" || e?.type === "link" || e?.type === "push"))).map((e) => ({
    ...e, power: e.type === "damage_over_time" ? damage * (marks.power ?? 1) : ["absorbtion", "struck", "link", "push"].includes(e.type) ? strength : heal, ...(e.type === "damage_over_time" ? { ...marks, power: damage * (marks.power ?? 1) } : {}),
  }));
  return { spell: { ...other, effects, ...(share < 1 ? { name: main.name, icon: main.icon } : {}) }, damage, heal, spent: 0 };
}

/** When the cast a player lets go was begun. */
const begunAt = (caster: any): number => Date.now() - (caster?.lastCastTime > 0 ? performance.now() - caster.lastCastTime : 0);

/** What the damage over time of a spell makes of whoever it is on: their passive's and their talents'. */
const broughtBy = (caster: any, spell: string, counts = spell): BroughtStat[] =>
  passivesOf(caster, "dot_brings").filter((r) => !r.of || [spell.toLowerCase(), counts.toLowerCase()].includes(String(r.of).toLowerCase()))
    .map((r) => ({ stat: String(r.stat), value: Number(r.value) || 0, ...(r.each ? { each: true } : {}), ...(Number(r.least) > 0 ? { least: Number(r.least), ...(r.of ? {} : { any: true }) } : {}) }));

/** What the caster's damage over time from a spell carries besides its strength. */
function dotMarks(caster: any, spell: SpellData): Partial<SpellEffect> {
  const dot = effectOf(spell, "damage_over_time"), counts = String(dot?.as || spell.name);
  const brings = broughtBy(caster, spell.name, counts);
  const higher = talentRules(caster).filter((r) => r.type === "dot_stacks" && String(r.spell).toLowerCase() === counts.toLowerCase());
  const stacks = higher.reduce((sum, r) => sum + (Number(r.value) || 0), 0), change = higher.reduce((sum, r) => sum + (Number(r.change) || 0), 0);
  const later = effectsOf(spell, "dot_when").map((e) => ({ when: String(e.moment), value: Number(e.value) || 0, ...(e.moment === "healthy" ? { threshold: Number(e.threshold) || 0 } : {}) }));
  const pays = effectsOf(spell, "death_resource").reduce((sum, e) => sum + (Number(e.value) || 0), 0);
  const holds = Math.max(0, ...effectsOf(spell, "dot_holds").map((e) => Number(e.threshold) || 0));
  return { ...(dot?.stackable && stacks > 0 ? { max_stacks: (Number(dot.max_stacks) || 5) + stacks } : {}), ...(change ? { power: Math.max(0, 1 + change / 100) } : {}), ...(brings.length ? { brings } : {}), ...(later.length ? { later } : {}), ...(pays > 0 ? { pays } : {}), ...(holds > 0 ? { holds } : {}) };
}

/** The rule by which a spell leaves the damage over time it would end, now, or undefined. */
const sparing = (caster: any, spell: string): any => talentRules(caster).find((r) => r.type === "spell_spares" && String(r.spell).toLowerCase() === spell.toLowerCase() && (!r.during || hasOf(caster, String(r.during))));

const talentSum = (caster: any, type: string, spell: string): number =>
  talentRules(caster).filter((r) => r.type === type && String(r.spell).toLowerCase() === spell.toLowerCase()).reduce((sum, r) => sum + (Number(r.value) || 0), 0);

/** Uses up and fills the resource, and fixes the strength of the cast. `targetId`: who it is cast on. */
export function letGo(caster: any, given: SpellData, targetId?: string, rng: () => number = Math.random, state: TargetState = NO_STATE): SpellCast {
  let spell = given;
  let share = 1;
  let spent = 0;
  const spend = effectOf(spell, "spend_resource");
  const resource = resourceOf(caster);
  if (spend && resource) {
    spent = Math.max(1, spendResource(caster));
    share = Math.min(1, spent / resource.max);
    const kept = Math.floor((spent * Math.min(100, talentSum(caster, "spell_keeps", spell.name))) / 100);
    if (kept > 0) gainResource(caster, kept);
  }
  // (before it is filled by this very cast)
  let more = atTheMoment(caster, spell, "power", null, true, targetId);
  noteCast(String(caster?.id), spell.name, targetId);
  const spares = sparing(caster, spell.name);
  if (spares) {
    more += Number(spares.value) || 0;
    spell = { ...spell, effects: (spell.effects ?? []).map((e) => (e?.type === "detonate" ? { ...e, keeps: true } : e?.type === "condition" && e.state === "my_dot" ? { ...e, consume: false } : e)) };
  }
  if (effectOf(spell, "extend")) spell = { ...spell, effects: (spell.effects ?? []).map((e) => (e?.type === "extend" && e.each ? { ...e, value: (Number(e.value) || 0) * spent } : e)) };
  const luck = talentSum(caster, "spell_chance", spell.name);
  const gained = effectsOf(spell, "gain_resource").filter((e) => !e.when || isWhen(state, e)).reduce((sum, e) => sum + (Number(e.value) || 0), 0) + (luck > 0 && rng() * 100 < luck ? 1 : 0);
  if (gained > 0) gainResource(caster, gained);
  for (const ready of takeReadied(caster, spell.name, targetId, Number(spell.cast_time) > 0 ? begunAt(caster) : null, Date.now(), harms(spell))) {
    if (ready.gives === "power") more += ready.value;
    if (ready.gives === "splash") spell = { ...spell, effects: [...(spell.effects ?? []), { type: "splash", value: ready.value, radius: ready.radius, alone: ready.alone } as SpellEffect] };
    if (ready.gives === "slow") spell = { ...spell, effects: [...(spell.effects ?? []), { type: "slow", value: ready.value, duration: ready.seconds, added: true } as SpellEffect] };
    // (bottled damage over time: with what the spell puts there itself)
    if (ready.gives === "stacks") spell = { ...spell, effects: (spell.effects ?? []).map((e) => (e?.type === "damage_over_time" ? { ...e, stacks: Math.max(1, Number(e.stacks) || 1) + ready.value, over: ready.most } : e)) };
  }
  if (effectOf(spell, "damage_over_time")) {
    const marks = dotMarks(caster, spell);
    if (Object.keys(marks).length) spell = { ...spell, effects: spell.effects.map((e) => (e?.type === "damage_over_time" ? { ...e, ...marks } : e)) };
  }
  const strength = spellStrength(caster, spell.name) * Math.max(0, 1 + more / 100);
  const damage = share * strength * doneFactor(caster, "damage_dealt");
  const heal = share * strength * doneFactor(caster, "healing_done");
  return { ...strengthened(spell, damage, heal, share * strength), spent };
}

/** The spell with its lasting effects carrying a strength, and that strength for its hit and its healing. */
export function strengthened(spell: SpellData, damage: number, heal: number, plain: number): SpellCast {
  if (damage === 1 && heal === 1) return { spell, damage, heal, spent: 0 };
  const POWERED: Record<string, number> = { damage_over_time: damage, heal_over_time: heal, heal_when_hit: heal, absorbtion: plain, heal_below: heal, struck: plain, debt: plain, heal_from_damage: heal, heal_percent: heal };
  const effects = (Array.isArray(spell.effects) ? spell.effects : []).map((e) => (POWERED[e?.type] ?? 1) !== 1 ? { ...e, power: (e.power ?? 1) * POWERED[e.type]! } : e);
  return { spell: { ...spell, effects }, damage, heal, spent: 0 };
}

/** A cast made stronger or weaker as a whole. */
export function timesCast(cast: SpellCast, times: number): SpellCast {
  if (times === 1) return cast;
  const effects = (Array.isArray(cast.spell.effects) ? cast.spell.effects : []).map((e) => (LASTING.has(e?.type) ? { ...e, power: (e.power ?? 1) * times } : e));
  return { ...cast, spell: { ...cast.spell, effects }, damage: cast.damage * times, heal: cast.heal * times };
}

/** What one of those an area or strikes reach gets, for how many there are. `hurtMost`: it is the one hurt most. */
export function crowdFactor(spell: any, count: number, first: boolean, hurtMost: boolean): number {
  let more = 0, share = 1;
  for (const e of effectsOf(spell, "crowd")) {
    if (e.how === "split") share /= Math.max(1, count);
    const value = Number(e.value) || 0;
    if (e.how === "others" ? !first : e.how === "few" ? count <= 2 : e.how === "hurt" ? hurtMost : false) more += value;
    else if (e.how === "each") more += value * Math.max(0, count - 1);
  }
  return share * (1 + more / 100);
}

/** All of what a spell deals or heals by itself: its hit, and what it does over time. */
export function worthOf(spell: any): number {
  let sum = Math.abs(Number(spell?.damage) || 0);
  for (const e of effectsOf(spell, "damage_over_time").concat(effectsOf(spell, "heal_over_time"))) sum += Math.abs(Number(e.value) || 0) * Math.floor((Number(e.duration) || 0) / Math.max(0.1, Number(e.interval) || 1));
  return sum;
}

/** The most effects talents add to a cast that another node takes over. */
const MOST_ADDED = 10;

/** What only a cast puts on an effect, as another node sent it: held to what a cast can make of it. */
function castMarks(e: any): Partial<SpellEffect> {
  const out: Partial<SpellEffect> = {};
  if (e?.power !== undefined && Number.isFinite(Number(e.power)) && Number(e.power) >= 0) out.power = Math.min(Number(e.power), MOST_POWER);
  if (Array.isArray(e?.brings)) {
    const brings = e.brings.filter((b: any) => DOT_STAT_KEYS.has(b?.stat) && Number.isFinite(b.value) && Math.abs(b.value) <= 100).slice(0, DOT_STAT_KEYS.size);
    if (brings.length) out.brings = brings.map((b: any) => ({ stat: b.stat, value: b.value, ...(b.each === true ? { each: true } : {}), ...(Number.isFinite(b.least) && b.least > 0 ? { least: b.least, ...(b.any === true ? { any: true } : {}) } : {}) }));
  }
  if (Array.isArray(e?.later)) {
    const later = e.later.filter((l: any) => ["late", "walking", "healthy"].includes(l?.when) && Number.isFinite(l.value) && l.value >= 0 && l.value <= 1000).slice(0, 3);
    if (later.length) out.later = later.map((l: any) => ({ when: l.when, value: l.value, ...(Number.isFinite(l.threshold) ? { threshold: l.threshold } : {}) }));
  }
  if (e?.type === "damage_over_time") for (const key of ["max_stacks", "stacks", "over"] as const) if (Number.isInteger(e[key]) && e[key] > 0) out[key] = Math.min(MOST_STACKS, e[key]);
  if (Number.isFinite(e?.holds) && e.holds > 0) out.holds = Math.min(100, e.holds);
  if (Number.isFinite(e?.at?.x) && Number.isFinite(e?.at?.y)) out.at = { x: e.at.x, y: e.at.y };
  return out;
}

/** The strength a cast on another node carries, and what talents added to it, put on this node's own copy of the spell: never taken as sent. */
export function withPowers(own: SpellData, sent: any): SpellData {
  const from: any[] = Array.isArray(sent?.effects) ? sent.effects : [];
  const added = from.filter((e) => e?.added === true).slice(0, MOST_ADDED).filter(addedStillFits);
  const marks = from.filter((e) => e?.added !== true);
  if (!added.length && !marks.some((e) => e?.power !== undefined || e?.over || e?.brings || e?.later || e?.holds || e?.at)) return own;
  // (a cast that carries less than the whole spell has left some out: each is matched to the next of its type)
  let next = 0;
  const effects = (Array.isArray(own.effects) ? own.effects : []).map((e) => {
    const at = marks.findIndex((m, i) => i >= next && m?.type === e?.type);
    if (at === -1) return e;
    next = at + 1;
    return { ...e, ...castMarks(marks[at]) };
  });
  return { ...own, effects: [...effects, ...added.map((e) => ({ ...e, ...castMarks(e) }))] };
}
