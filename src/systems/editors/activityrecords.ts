// Activities as the profession editor saves and deletes them, and gives them to professions.
import query, { transaction } from "../../controllers/sqldatabase";
import { characterAnimations } from "../activities/animations";
import { BLANK, ORIGINALS, readActivity, type Activity, type Definition, type Where } from "../activities/model";
import { activities, activityById, forgetActivities, ruleSetById, ruleSets } from "../activities/store";
import { allMarks, forgetMarks } from "../activities/tiles";
import { forgetRecipes, recipes, type Recipe } from "../crafting";
import { forgetProfessions, professionById, professions, type Profession } from "../professions";
import { counted, idIn, listed, lower, refuse, usedWords, writeRow, type Outcome } from "./records";

/** `used_by`: the names of the professions that have it. */
export type ActivityView = Activity & { used_by: string[] };

const usersOf = async (id: number) => (await professions()).filter((profession) => profession.activities.includes(id)).map((profession) => profession.name);

export const activityViews = async (): Promise<ActivityView[]> =>
  Promise.all((await activities()).map(async (activity) => ({ ...activity, used_by: await usersOf(activity.id) })));

const gone = () => refuse("That activity does not exist.");
/** A recipe that names no activity is made by the original one of crafting. */
const madeBy = (held: Activity) => (recipe: Recipe) => recipe.activity_id === held.id || (recipe.activity_id === null && held.builtin === "crafting");

/** What is of an activity: its rule sets, the recipes made by it and the tiles marked for it. */
async function under(held: Activity): Promise<string[]> {
  await forgetMarks();
  const tiles = Object.values(allMarks()).flatMap((marked) => Object.values(marked)).filter((marks) => marks.some((mark) => mark.activity === held.id)).length;
  return [
    ...listed("rule set", (await ruleSets()).filter((rule) => rule.activity_id === held.id).map((rule) => rule.name)),
    ...listed("recipe", (await recipes()).filter((recipe) => recipe.activity_id === held.id).map((recipe) => recipe.name)),
    ...counted(tiles, "tile"),
  ];
}

/** Why an activity can't be done somewhere else now, or null. */
async function rooted(held: Activity, where: Where): Promise<Outcome | null> {
  const used = held.where === where ? [] : await under(held);
  return used.length ? refuse(`Where ${held.name} is done can't change now.`, { where: `Delete or move what is under it first: ${used.join(", ")}.` }) : null;
}

/** A name no activity has, cut to what fits. */
async function freeName(wanted: string): Promise<string> {
  const taken = new Set((await activities()).map((activity) => lower(activity.name)));
  for (let n = 1; ; n++) {
    const name = n === 1 ? wanted.slice(0, 64) : `${wanted.slice(0, 64 - ` ${n}`.length)} ${n}`;
    if (!taken.has(lower(name))) return name;
  }
}

const definitionOf = ({ where, verb, reach, tool, uses, level, peace, steps, success, failure, texts, body, usual }: Definition): string =>
  JSON.stringify({ where, verb, reach, tool, uses, level, peace, steps, success, failure, texts, body, usual });

export async function saveActivity(raw: any, by: string, items: readonly string[]): Promise<Outcome> {
  const held = await activityById(idIn(raw));
  if (!held) return gone();
  // An animation it has stays allowed though the character sheet no longer has it, or cannot be asked: it is still drawn whole.
  const kept = held.steps.flatMap((step) => (step.animation ? [step.animation] : []));
  const read = readActivity(raw, items, [...(await characterAnimations()).map((choice) => choice.value), ...kept]);
  if (!read.ok) return { ok: false, message: read.errors[0]!, fields: read.fields };
  if ((await activities()).some((other) => other.id !== held.id && lower(other.name) === lower(read.name))) return refuse(`Another activity is called ${read.name}.`, { name: "That name is taken." });
  const stuck = await rooted(held, read.definition.where);
  if (stuck) return stuck;
  const { usual } = read.definition;
  if (usual !== null && (await ruleSetById(usual))?.activity_id !== held.id) return refuse("Pick one of its own rule sets.", { usual: "Pick one of its own rule sets." });
  try {
    await writeRow("activities", held.id, { name: read.name, definition: definitionOf(read.definition) }, by);
  } finally {
    await forgetActivities();
  }
  return { ok: true, id: held.id, played: true };
}

/** Puts an original back to how it played to begin with. It keeps its name. */
export async function resetActivity(id: unknown, by: string): Promise<Outcome> {
  const held = await activityById(id);
  if (!held) return gone();
  if (!held.builtin) return refuse(`${held.name} is not one of the originals.`);
  const stuck = await rooted(held, ORIGINALS[held.builtin].where);
  if (stuck) return stuck;
  try {
    await writeRow("activities", held.id, { definition: definitionOf(ORIGINALS[held.builtin]) }, by);
  } finally {
    await forgetActivities();
  }
  return { ok: true, id: held.id, played: true };
}

export async function deleteActivity(id: unknown): Promise<Outcome> {
  const held = await activityById(id);
  if (!held) return gone();
  const used = usedWords(held.name, [...listed("profession", await usersOf(held.id)), ...(await under(held))]);
  if (used) return refuse(used);
  try {
    await query("DELETE FROM activities WHERE id = ?", [held.id]);
  } finally {
    await forgetActivities();
  }
  return { ok: true, played: true };
}

// ------------------------------------------------------ the activities of a profession

const nextId = async () => (Number(((await query("SELECT MAX(id) AS id FROM activities")) as any[])?.[0]?.id) || 0) + 1;

const holes = (list: unknown[]) => list.map(() => "?").join(", ");

/** What goes from `held` to its copy `id` when a profession gets one of its own: its rule sets, the tiles marked with them, and its recipes. */
async function moving(profession: Profession, held: Activity, id: number) {
  const rules = (await ruleSets()).filter((rule) => rule.activity_id === held.id), moved = rules.filter((rule) => rule.profession_id === profession.id).map((rule) => rule.id);
  const own = (await recipes()).filter((recipe) => recipe.profession_id === profession.id && madeBy(held)(recipe)).map((recipe) => recipe.id);
  const statements: Array<{ sql: string; values: unknown[] }> = [];
  if (own.length) statements.push({ sql: `UPDATE crafting_recipes SET activity_id = ? WHERE id IN (${holes(own)})`, values: [id, ...own] });
  if (!moved.length) return statements;
  // the usual rule set of one done anywhere went along
  if (held.usual !== null && moved.includes(held.usual)) statements.push({ sql: "UPDATE activities SET definition = ? WHERE id = ?", values: [definitionOf({ ...held, usual: null }), held.id] });
  const theirs = `activity_id = ? AND rule_id IN (${holes(moved)})`;
  statements.push(
    { sql: `UPDATE activity_rules SET activity_id = ? WHERE id IN (${holes(moved)})`, values: [id, ...moved] },
    // Zones name rule sets: one of the copy's decides on every tile where one of the shared activity's could.
    {
      sql: `INSERT INTO activity_tiles (tileset, tile_id, activity_id, rule_id, zones)
        SELECT tileset, tile_id, ${Number(id)}, CASE WHEN rule_id IN (${holes(moved)}) THEN rule_id ELSE NULL END, zones FROM activity_tiles WHERE activity_id = ? AND (zones = 1 OR rule_id IN (${holes(moved)}))`,
      values: [...moved, held.id, ...moved],
    },
  );
  // and the other way around, while anything is left under the shared one
  if (rules.length > moved.length) statements.push({ sql: `UPDATE activity_tiles SET rule_id = NULL WHERE zones = 1 AND ${theirs}`, values: [held.id, ...moved] }, { sql: `DELETE FROM activity_tiles WHERE ${theirs}`, values: [held.id, ...moved] });
  else statements.push({ sql: "DELETE FROM activity_tiles WHERE activity_id = ?", values: [held.id] });
  return statements;
}

/** The rule set a copy goes by where no zone has one for it: the same one when it goes to the copy, else none, for it is the other's. */
async function usualOf(profession: Profession | null, instead: Activity | null): Promise<number | null> {
  const usual = instead && profession ? await ruleSetById(instead.usual) : null;
  return usual && usual.profession_id === profession!.id ? usual.id : null;
}

/** Makes an activity and puts it in a profession's list, where `instead` was when given, with whatever else goes with it. With no profession, nobody has it yet. */
async function make(profession: Profession | null, name: string, definition: Definition, by: string, instead: Activity | null = null): Promise<Outcome> {
  // Its id is picked here, so that the profession can name it in the same transaction. One taken meanwhile fails it all.
  const id = await nextId(), now = Date.now(), usual = await usualOf(profession, instead);
  const given = profession && (instead === null ? [...profession.activities, id] : profession.activities.map((one) => (one === instead.id ? id : one)));
  try {
    await transaction([
      { sql: "INSERT INTO activities (id, name, definition, updated_at, updated_by) VALUES (?, ?, ?, ?, ?)", values: [id, await freeName(name), definitionOf({ ...definition, usual }), now, by] },
      ...(profession ? [{ sql: "UPDATE professions SET activities = ?, updated_at = ?, updated_by = ? WHERE id = ?", values: [JSON.stringify(given), now, by, profession.id] }] : []),
      ...(profession && instead ? await moving(profession, instead, id) : []),
    ]);
  } finally {
    await forgetActivities();
    await forgetProfessions();
    if (instead) await Promise.all([forgetMarks(), forgetRecipes()]);
  }
  return { ok: true, id, played: instead !== null };
}

async function setList(profession: Profession, list: number[], by: string): Promise<void> {
  try {
    await writeRow("professions", profession.id, { activities: JSON.stringify(list) }, by);
  } finally {
    await forgetProfessions();
  }
}

/**
 * Gives a profession an activity: one there is, a copy of one, an original as it was to begin with, or a blank one. With
 * a `profession_id` of null the new one is only made, for a profession to be given it later.
 */
export async function addActivity(raw: any, by: string): Promise<Outcome> {
  const alone = raw?.profession_id === null && raw.from !== "existing";
  const profession = alone ? null : await professionById(raw?.profession_id);
  if (!profession && !alone) return refuse("That profession does not exist.");
  const named = (name: string, otherwise: string) => (profession ? `${name} (${profession.name})` : otherwise);
  if (raw?.from === "blank") return make(profession, profession?.name ?? "New activity", BLANK, by);
  if (raw?.from === "original") {
    const original = Object.hasOwn(ORIGINALS, raw.original) ? ORIGINALS[raw.original as keyof typeof ORIGINALS] : null;
    if (!original) return gone();
    return make(profession, named(original.name, original.name), original, by);
  }
  const held = await activityById(raw?.activity_id);
  if (!held) return gone();
  if (raw?.from === "copy") return make(profession, named(held.name, `${held.name} copy`), held, by);
  if (raw?.from !== "existing" || !profession) return refuse("Pick what the activity starts from.");
  if (profession.activities.includes(held.id)) return refuse(`${profession.name} already has ${held.name}.`);
  await setList(profession, [...profession.activities, held.id], by);
  return { ok: true, id: held.id };
}

/** A profession and one of its activities, as a packet names them. */
async function pairOf(raw: any): Promise<{ profession: Profession; held: Activity } | { ok: false; message: string }> {
  const profession = await professionById(raw?.profession_id);
  if (!profession) return refuse("That profession does not exist.");
  const held = await activityById(raw?.activity_id);
  if (!held) return gone();
  return profession.activities.includes(held.id) ? { profession, held } : refuse(`${profession.name} does not have ${held.name}.`);
}

/** Takes an activity out of a profession that has nothing under it. The activity stays, for others. */
export async function removeActivity(raw: any, by: string): Promise<Outcome> {
  const pair = await pairOf(raw);
  if ("ok" in pair) return pair;
  const { profession, held } = pair;
  const of = <T extends { name: string; profession_id: number | null }>(list: T[]) => list.filter((one) => one.profession_id === profession.id).map((one) => one.name);
  const used = [
    ...listed("rule set", of((await ruleSets()).filter((rule) => rule.activity_id === held.id))),
    ...listed("recipe", of((await recipes()).filter(madeBy(held)))),
  ];
  if (used.length) return refuse(usedWords(`${held.name} of ${profession.name}`, used)!);
  await setList(profession, profession.activities.filter((id) => id !== held.id), by);
  return { ok: true, id: held.id };
}

/** Gives a profession its own copy of an activity it shares, with its rule sets, their tiles and its recipes moved onto the copy. */
export async function splitActivity(raw: any, by: string): Promise<Outcome> {
  const pair = await pairOf(raw);
  if ("ok" in pair) return pair;
  return make(pair.profession, `${pair.held.name} (${pair.profession.name})`, pair.held, by, pair.held);
}
