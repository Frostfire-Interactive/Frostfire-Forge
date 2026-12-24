// The activities and rule sets there are, as the profession editor saves them.
import query from "../../controllers/sqldatabase";
import log from "../../modules/logger";
import { tableCache } from "../../services/datacache";
import { readGains } from "../skillrules";
import { BLANK, ORIGINALS, TEXT_KEYS, type Activity, type Builtin, type Definition } from "./model";
import type { CreatureRules, RuleSet } from "./rulesets";
import { makeActivityTables } from "./tables";

const lite = () => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** After the tables of crafting and the gathering areas. */
export async function ensureActivitySchema(): Promise<boolean> {
  try {
    await makeActivityTables(query, lite() ? "sqlite" : "mysql");
    try {
      // Areas are edited with the rest of a profession now.
      await query("DELETE FROM permission_types WHERE name = 'tools.gathering'");
    } catch {
      // no permission_types table: nothing lists them
    }
    return true;
  } catch (error) {
    log.warn(`[Activities] The tables of activities could not be made, so nothing can be gathered: ${error}`);
    return false;
  }
}

const parsed = (text: unknown): any => {
  try {
    return JSON.parse(String(text ?? ""));
  } catch {
    return null;
  }
};
const listIn = (text: unknown): any[] => {
  const list = parsed(text);
  return Array.isArray(list) ? list : [];
};

/** A row as an activity. What its definition lacks is that of its original, or of a blank one. */
function toActivity(row: any): Activity {
  const builtin = (row.builtin && row.builtin in ORIGINALS ? row.builtin : null) as Builtin | null;
  const { name: _name, ...original } = builtin ? ORIGINALS[builtin] : { name: "", ...BLANK };
  const held = parsed(row.definition);
  if (!held) log.warn(`[Activities] ${row.name} cannot be read, so it plays as ${builtin ? "it was to begin with" : "a blank one"}.`);
  const definition: Definition = { ...original, ...held };
  const texts = { ...original.texts };
  for (const key of TEXT_KEYS) if (typeof held?.texts?.[key] === "string" && held.texts[key]) texts[key] = held.texts[key];
  const { success, failure, body, spots } = original;
  Object.assign(definition, { success: { ...success, ...held?.success }, failure: { ...failure, ...held?.failure }, body: { ...body, ...held?.body }, spots: { ...spots, ...held?.spots } });
  return { ...definition, texts, id: Number(row.id), name: String(row.name), builtin };
}

function creaturesIn(text: unknown): CreatureRules {
  const held = text ? parsed(text) : null, list = (of: unknown): any[] => (Array.isArray(of) ? of : []);
  return {
    types: list(held?.types).map((one) => ({ type: String(one?.type ?? ""), from: Number(one?.from) || 1, to: Number(one?.to) || 1 })),
    named: list(held?.named).map(Number),
  };
}

const activityRows = tableCache<Activity>("activities", async () =>
  (((await query("SELECT id, name, builtin, definition FROM activities")) as any[]) || []).map(toActivity));

const ruleRows = tableCache<RuleSet>("activity_rules", async () => {
  const found = ((await query("SELECT id, name, activity_id, profession_id, required_skill, tools, gives, pick, fail_chance, fail_until, colors, xp, xp_gray, creatures, skill_per_level FROM activity_rules")) as any[]) || [];
  return found.map((row) => {
    const colors = row.colors ? readGains(parsed(row.colors)) : null;
    return {
      id: Number(row.id), name: String(row.name), activity_id: Number(row.activity_id), profession_id: Number(row.profession_id) || null, required_skill: Number(row.required_skill) || 0,
      tools: listIn(row.tools).map(String),
      gives: listIn(row.gives).filter((give) => typeof give?.item === "string").map((give) => ({ item: give.item, chance: Number(give.chance) || 0, min: Number(give.min) || 1, max: Number(give.max) || 1, skill: Number(give.skill) || 0 })),
      pick: row.pick === "each" ? "each" as const : "one" as const, fail_chance: Number(row.fail_chance) || 0, fail_until: Number(row.fail_until) || 0,
      colors: colors?.ok ? colors.gains : null, xp: Number(row.xp) || 0, xp_gray: Boolean(Number(row.xp_gray)),
      creatures: creaturesIn(row.creatures), skill_per_level: Number(row.skill_per_level) || 0,
    };
  });
});

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name, undefined, { numeric: true });
const wantedId = (id: unknown): number | null => (Number.isInteger(Number(id)) && Number(id) > 0 ? Number(id) : null);

/** Every activity, by name. */
export const activities = async (): Promise<Activity[]> => (await activityRows.all()).sort(byName);

export async function activityById(id: unknown): Promise<Activity | null> {
  const wanted = wantedId(id);
  return wanted === null ? null : activityRows.find((one) => one.id === wanted);
}

/** Every rule set, by name. */
export const ruleSets = async (): Promise<RuleSet[]> => (await ruleRows.all()).sort(byName);

export async function ruleSetById(id: unknown): Promise<RuleSet | null> {
  const wanted = wantedId(id);
  return wanted === null ? null : ruleRows.find((one) => one.id === wanted);
}

/** The rule set each fishing ground of before became, for the zones that still name one. */
const groundRows = tableCache<{ id: number; rule_id: number }>("fishing_ground_rules", async () => {
  try {
    return (((await query("SELECT id, rule_id FROM fishing_grounds WHERE rule_id IS NOT NULL")) as any[]) || []).map((row) => ({ id: Number(row.id), rule_id: Number(row.rule_id) }));
  } catch {
    // a database made after them has no such table
    return [];
  }
});

export const groundRules = async (): Promise<Map<number, number>> => new Map((await groundRows.all()).map(({ id, rule_id }) => [id, rule_id]));

/** Reads both again: after the editor saved or deleted one, here or on another game server. */
export async function forgetActivities(): Promise<void> {
  await activityRows.drop();
  await ruleRows.drop();
  await groundRows.drop();
}
