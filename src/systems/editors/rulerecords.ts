// Rule sets as the profession editor saves and deletes them.
import query from "../../controllers/sqldatabase";
import { readRuleSet, type RuleSet } from "../activities/rulesets";
import { activities, forgetActivities, groundRules, ruleSetById, ruleSets } from "../activities/store";
import { allMarks, forgetMarks, rulesOfZone } from "../activities/tiles";
import { allAreas } from "../gathering/areas";
import type { MapZone } from "../../modules/zones";
import { professions } from "../professions";
import { counted, idIn, listed, lower, refuse, usedWords, writeRow, type Outcome } from "./records";

/** A map and its zones, as the server holds them. */
export interface ZonedMap { name: string; zones?: MapZone[] | undefined }

/** What goes by a rule set: how many gathering areas and marked tiles, the zones, as "Harbor on overworld", and the activities it is the usual one of. */
export interface RuleUses { areas: number; tiles: number; zones: string[]; usual: string[] }
export type RuleView = RuleSet & RuleUses;

/** What goes by each rule set. */
async function usesOf(maps: ZonedMap[]): Promise<(id: number) => RuleUses> {
  const areas = await allAreas(), grounds = await groundRules(), known = await activities();
  const marks = Object.values(allMarks()).flatMap((tiles) => Object.values(tiles).flat());
  const zones = maps.flatMap((map) => (Array.isArray(map.zones) ? map.zones : []).map((zone) => ({ rules: rulesOfZone(zone, grounds), said: `${zone.name} on ${map.name}` })));
  return (id) => ({
    areas: areas.filter((area) => area.rule_id === id).length, tiles: marks.filter((mark) => mark.rule === id).length,
    zones: zones.filter((zone) => zone.rules.includes(id)).map((zone) => zone.said),
    usual: known.filter((activity) => activity.usual === id).map((activity) => activity.name),
  });
}

/** Why a rule set stays as it is, or null when nothing goes by it. */
async function heldBy(rule: RuleSet, maps: ZonedMap[]): Promise<string | null> {
  // the tiles as the table has them now: another game server may have saved some
  await forgetMarks();
  const { areas, tiles, zones, usual } = (await usesOf(maps))(rule.id);
  return usedWords(rule.name, [...listed("activity", usual), ...counted(areas, "gathering area"), ...listed("zone", zones), ...counted(tiles, "tile")]);
}

export async function ruleViews(maps: ZonedMap[]): Promise<RuleView[]> {
  const uses = await usesOf(maps);
  return (await ruleSets()).map((rule) => ({ ...rule, ...uses(rule.id) }));
}

export async function saveRule(raw: any, by: string, items: readonly string[], maps: ZonedMap[], creatures: readonly { id: number }[]): Promise<Outcome> {
  const id = idIn(raw), held = id === null ? null : await ruleSetById(id);
  if (id !== null && !held) return refuse("That rule set does not exist.");
  const known = await activities(), practiced = await professions();
  // a creature it names already may have been deleted since: that is no reason to refuse the rest
  const read = readRuleSet(raw, { items, activities: known, professions: practiced, creatures: [...creatures, ...(held?.creatures.named ?? []).map((one) => ({ id: one }))] });
  if (!read.ok) return { ok: false, message: read.errors[0]!, fields: read.fields };
  const { rule } = read, activity = known.find((one) => one.id === rule.activity_id)!;
  const profession = practiced.find((one) => one.id === rule.profession_id);
  if (profession && !profession.activities.includes(activity.id)) return refuse(`${profession.name} does not have ${activity.name}.`, { activity_id: "Pick one of the profession's activities." });
  if ((await ruleSets()).some((other) => other.id !== id && other.activity_id === rule.activity_id && lower(other.name) === lower(rule.name))) {
    return refuse(`${activity.name} already has a rule set called ${rule.name}.`, { name: "That name is taken." });
  }
  // areas, tiles and zones name it for the activity it is of
  const used = held && held.activity_id !== rule.activity_id ? await heldBy(held, maps) : null;
  if (used) return refuse(used, { activity_id: "It is in use, so it stays with its activity." });
  const row = { ...rule, tools: JSON.stringify(rule.tools), gives: JSON.stringify(rule.gives), colors: rule.colors && JSON.stringify(rule.colors), xp_gray: Number(rule.xp_gray), creatures: JSON.stringify(rule.creatures) };
  try {
    await writeRow("activity_rules", id, row, by);
  } finally {
    await forgetActivities();
  }
  const saved = (await ruleSets()).find((one) => one.activity_id === rule.activity_id && one.name === rule.name);
  return { ok: true, id: saved?.id ?? id, played: true };
}

export async function deleteRule(id: unknown, maps: ZonedMap[]): Promise<Outcome> {
  const rule = await ruleSetById(id);
  if (!rule) return refuse("That rule set does not exist.");
  const used = await heldBy(rule, maps);
  if (used) return refuse(used);
  try {
    await query("DELETE FROM activity_rules WHERE id = ?", [rule.id]);
  } finally {
    await forgetActivities();
  }
  return { ok: true, played: true };
}
