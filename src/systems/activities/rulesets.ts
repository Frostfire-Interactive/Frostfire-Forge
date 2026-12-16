// A rule set: what one kind of spot asks for and gives, by an activity (model.ts). Copper and Iron are two rule sets of
// one way of mining. What a try gives is rolled here, and checked here when another node of a cluster says it.
import type { Profession } from "../professions";
import { capOf, readGains, type Gains } from "../skillrules";
import { LIMITS, named, percent, whole, wrong, type Activity, type Wrong } from "./model";

export interface Give {
  item: string;
  /** Percent: a weight among the others, or a chance of its own (RuleSet.pick). */
  chance: number;
  min: number;
  max: number;
  /** The skill it takes to get it. */
  skill: number;
}

/** The dead creatures a rule set is for: those of a type from one level to another, and those picked by name (ids of their templates). */
export interface CreatureRules {
  types: { type: string; from: number; to: number }[];
  named: number[];
}
export const NO_CREATURES: CreatureRules = { types: [], named: [] };

export interface RuleSet {
  id: number;
  name: string;
  activity_id: number;
  /** The profession a player needs, or null for anyone. */
  profession_id: number | null;
  required_skill: number;
  /** Any one of these will do. */
  tools: string[];
  gives: Give[];
  /** One of them by weight, or each by its own chance. */
  pick: "one" | "each";
  /** How often (%) a try fails at the required skill. It falls evenly to none at `fail_until`. */
  fail_chance: number;
  fail_until: number;
  /** The skill a success gives, or null for that of the profession. */
  colors: Gains | null;
  /** Character experience for a success, and whether it stops once the rule set is gray to the player. */
  xp: number;
  xp_gray: boolean;
  creatures: CreatureRules;
  /** What each level of a creature above the first adds to the skill needed. */
  skill_per_level: number;
}

/** A rule set as it is for a creature of `level`: its skill, and the one at which nothing fails, moved up alike. */
export function forLevel(rule: RuleSet, level: number): RuleSet {
  const more = Math.floor(rule.skill_per_level * Math.max(0, level - 1));
  return more ? { ...rule, required_skill: rule.required_skill + more, fail_until: rule.fail_until + more } : rule;
}

export interface Given { item: string; quantity: number }

export const RULE_LIMITS = { name: 64, gives: 12, tools: 12, quantity: 999, xp: 1_000_000, chanceMin: 0.01, types: 16, type: 64, creatures: 64, perLevel: 1000 };

const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

/** What a try of someone of `skill` gives, by rolls from 0 up to 1. Nothing when their skill opens none of it. */
export function rollGives(rule: Pick<RuleSet, "gives" | "pick">, skill: number, r: () => number = Math.random): Given[] {
  const open = rule.gives.filter((give) => skill >= give.skill);
  const amount = (give: Give): Given => ({ item: give.item, quantity: give.min + Math.floor(Math.min(r(), 0.999999999) * (give.max - give.min + 1)) });
  if (rule.pick === "each") return open.filter((give) => r() * 100 < give.chance).map(amount);
  if (open.length === 0) return [];
  let left = Math.min(r(), 0.999999999) * open.reduce((sum, give) => sum + give.chance, 0);
  return [amount(open.find((give) => (left -= give.chance) < 0) ?? open[open.length - 1]!)];
}

/** How often (%) a try of someone of `skill` fails. */
export function failChance(rule: Pick<RuleSet, "required_skill" | "fail_chance" | "fail_until">, skill: number): number {
  const { required_skill: from, fail_until: until, fail_chance: most } = rule;
  if (skill <= from) return most;
  return skill >= until ? 0 : (most * (until - skill)) / (until - from);
}

/** Whether a try could have given exactly this, whatever the skill: asked of what another node of the cluster says. */
export function couldGive(rule: Pick<RuleSet, "gives" | "pick">, gives: readonly Given[]): boolean {
  if (gives.length === 0) return rule.gives.length === 0 || rule.pick === "each";
  if (rule.pick === "one" && gives.length > 1) return false;
  if (new Set(gives.map((given) => lower(given.item))).size !== gives.length) return false;
  return gives.every(({ item, quantity }) => rule.gives.some((give) => lower(give.item) === lower(item) && Number.isInteger(quantity) && quantity >= give.min && quantity <= give.max));
}

function readCreatures(raw: any, fields: Record<string, string>, known: readonly { id: number }[]): CreatureRules {
  const types: CreatureRules["types"] = [], named: number[] = [];
  const asked: any[] = Array.isArray(raw?.types) ? raw.types : [], picked: any[] = Array.isArray(raw?.named) ? raw.named : [];
  if (asked.length > RULE_LIMITS.types) fields["creatures.types"] = `At most ${RULE_LIMITS.types} types.`;
  else asked.forEach((entry, at) => {
    const path = `creatures.types.${at}`, type = lower(entry?.type);
    const from = whole(fields, `${path}.from`, entry?.from, 1, LIMITS.level, "The level"), to = whole(fields, `${path}.to`, entry?.to, 1, LIMITS.level, "The level");
    if (!fields[`${path}.from`] && !fields[`${path}.to`] && to < from) fields[`${path}.to`] = "The highest level can't be less than the lowest.";
    if (!type || type.length > RULE_LIMITS.type) fields[`${path}.type`] = "Pick a type.";
    else if (types.some((other) => other.type === type && other.from <= to && from <= other.to)) fields[`${path}.type`] = "Some of these levels are in the list already.";
    types.push({ type, from, to });
  });
  if (picked.length > RULE_LIMITS.creatures) fields["creatures.named"] = `At most ${RULE_LIMITS.creatures} creatures by name.`;
  else picked.forEach((entry, at) => {
    const id = Number(entry);
    if (!known.some((one) => one.id === id)) fields[`creatures.named.${at}`] = "That creature does not exist.";
    else if (named.includes(id)) fields[`creatures.named.${at}`] = "It is in the list twice.";
    named.push(id);
  });
  return { types, named };
}

/** A rule set as the editor sends it, checked: what to save, or which fields are wrong. */
export function readRuleSet(raw: any, known: { items: readonly string[]; activities: readonly Activity[]; professions: readonly Pick<Profession, "id" | "name" | "ranks">[]; creatures?: readonly { id: number }[] }): { ok: true; rule: Omit<RuleSet, "id"> } | Wrong {
  const fields: Record<string, string> = {};
  const name = String(raw?.name ?? "").trim();
  if (!name) fields["name"] = "A rule set needs a name.";
  else if (name.length > RULE_LIMITS.name) fields["name"] = `A rule set's name is ${RULE_LIMITS.name} characters at most.`;
  const activity = known.activities.find((one) => one.id === Number(raw?.activity_id));
  if (!activity) fields["activity_id"] = "That activity does not exist.";
  else if (activity.where === "station") fields["activity_id"] = `${activity.name} goes by recipes, not rule sets.`;

  // With no profession there is no skill to need or to gain.
  const asks = raw?.profession_id !== null && raw?.profession_id !== undefined && raw.profession_id !== "";
  const profession = asks ? known.professions.find((one) => one.id === Number(raw.profession_id)) : undefined;
  if (asks && !profession) fields["profession_id"] = "That profession does not exist.";
  const reach = profession ? capOf(profession.ranks, profession.ranks.length) : 0;
  const skillAt = (path: string, given: unknown): number => {
    if (!profession) return 0;
    const skill = Number(given ?? 0);
    if (!Number.isInteger(skill) || skill < 0) fields[path] = "The skill is a whole number from 0.";
    else if (skill > reach) fields[path] = `${profession.name} only reaches ${reach} skill.`;
    return skill;
  };
  const required_skill = skillAt("required_skill", raw?.required_skill);
  let colors: Gains | null = null;
  if (profession && raw.colors) {
    const gains = readGains(raw.colors);
    if (gains.ok) colors = gains.gains;
    else fields["colors"] = gains.message;
  }

  const tools: string[] = [];
  const held: any[] = Array.isArray(raw?.tools) ? raw.tools : [];
  if (held.length > RULE_LIMITS.tools) fields["tools"] = `At most ${RULE_LIMITS.tools} tools will do.`;
  else held.forEach((entry, at) => {
    const tool = named(known.items, entry);
    if (!tool) fields[`tools.${at}`] = entry ? `There is no item called ${entry}.` : "Pick an item.";
    else if (tools.includes(tool)) fields[`tools.${at}`] = `${tool} is in the list twice.`;
    tools.push(tool ?? "");
  });

  const gives: Give[] = [];
  const listed: any[] = Array.isArray(raw?.gives) ? raw.gives : [];
  if (listed.length > RULE_LIMITS.gives) fields["gives"] = `It gives at most ${RULE_LIMITS.gives} items.`;
  else listed.forEach((entry, at) => {
    const path = `gives.${at}`, item = named(known.items, entry?.item);
    if (!item) fields[`${path}.item`] = entry?.item ? `There is no item called ${entry.item}.` : "Pick an item.";
    else if (gives.some((other) => other.item === item)) fields[`${path}.item`] = `${item} is in the list twice.`;
    const chance = percent(fields, `${path}.chance`, entry?.chance, RULE_LIMITS.chanceMin, "The chance");
    const min = whole(fields, `${path}.min`, entry?.min, 1, RULE_LIMITS.quantity, "The least"), max = whole(fields, `${path}.max`, entry?.max, 1, RULE_LIMITS.quantity, "The most");
    if (!fields[`${path}.min`] && !fields[`${path}.max`] && min > max) fields[`${path}.max`] = "The most can't be less than the least.";
    gives.push({ item: item ?? "", chance, min, max, skill: skillAt(`${path}.skill`, entry?.skill) });
  });
  if (gives.length && !Object.keys(fields).some((path) => path.startsWith("gives")) && !fields["required_skill"] && !gives.some((give) => give.skill <= required_skill)) {
    fields["gives"] = "At least one item must be open at the skill needed.";
  }

  const pick = raw?.pick === "each" ? "each" : "one";
  if (raw?.pick !== pick) fields["pick"] = "Pick how the items are chosen.";
  const fail_chance = percent(fields, "fail_chance", raw?.fail_chance, 0, "The chance to fail");
  const fail_until = Number(raw?.fail_until ?? 0);
  if (!Number.isInteger(fail_until) || fail_until < 0) fields["fail_until"] = "The skill at which none fails is a whole number from 0.";
  const xp = whole(fields, "xp", raw?.xp ?? 0, 0, RULE_LIMITS.xp, "Experience");
  const bodies = activity?.where === "creatures", creatures = bodies ? readCreatures(raw?.creatures, fields, known.creatures ?? []) : NO_CREATURES;
  const more = bodies && profession ? Number(raw?.skill_per_level ?? 0) : 0;
  if (!(more >= 0 && more <= RULE_LIMITS.perLevel)) fields["skill_per_level"] = `The skill for each level is 0 to ${RULE_LIMITS.perLevel}.`;

  if (Object.keys(fields).length || !activity) return wrong(fields);
  return { ok: true, rule: { name, activity_id: activity.id, profession_id: profession?.id ?? null, required_skill, tools, gives, pick, fail_chance, fail_until, colors, xp, xp_gray: raw?.xp_gray !== false, creatures, skill_per_level: Math.round(more * 100) / 100 } };
}
