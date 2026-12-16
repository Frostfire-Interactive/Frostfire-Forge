// The tiles marked for activities, as the map editor's Activities tab is told of them and saves them.
import log from "../../modules/logger";
import { activities, groundRules, ruleSets } from "../activities/store";
import { either } from "../activities/attempt";
import type { Where } from "../activities/model";
import type { Give } from "../activities/rulesets";
import { allMarks, readMarks, saveMarks } from "../activities/tiles";
import { professions } from "../professions";

export interface TileEditorData {
  marks: Array<{ tileset: string; id: number; activity: number; rule: number | null; zones: boolean }>;
  /** The activities that are done on tiles, and those done anywhere, which zones can have rule sets for too. With their rule sets, described in words. */
  activities: Array<{ id: number; name: string; where: Where }>;
  rules: Array<{ id: number; name: string; activity: number; profession: string | null; gives: string; tools: string }>;
  /** The rule set each fishing ground of before became: a zone saved back then names the ground. */
  grounds: Record<number, number>;
}

const said = ({ item, chance, min, max }: Give) => `${max > 1 ? `${min === max ? min : `${min} to ${max}`} ` : ""}${item} ${chance} %`;

export async function tileEditorData(): Promise<TileEditorData> {
  const known = (await activities()).filter((activity) => activity.where === "tiles" || activity.where === "anywhere"), names = new Map((await professions()).map(({ id, name }) => [id, name]));
  return {
    marks: Object.entries(allMarks()).flatMap(([tileset, tiles]) => Object.entries(tiles).flatMap(([id, marks]) => marks.map((mark) => ({ tileset, id: Number(id), ...mark })))),
    activities: known.map(({ id, name, where }) => ({ id, name, where })),
    rules: (await ruleSets()).filter((rule) => known.some((activity) => activity.id === rule.activity_id)).map((rule) => ({
      id: rule.id, name: rule.name, activity: rule.activity_id, profession: names.get(rule.profession_id ?? 0) ?? null, gives: rule.gives.map(said).join(", "), tools: either(rule.tools),
    })),
    grounds: Object.fromEntries(await groundRules()),
  };
}

/** Saves what the tab sent, all of it or nothing. */
export async function saveTileMarks(raw: unknown): Promise<{ ok: true; tiles: number } | { ok: false; message: string }> {
  const read = readMarks(raw, { activities: await activities(), rules: await ruleSets() });
  if ("error" in read) return { ok: false, message: read.error };
  try {
    await saveMarks(read.changes);
  } catch (error) {
    log.error(`[Activities] The tiles could not be saved: ${error}`);
    return { ok: false, message: "The tiles could not be saved. Nothing changed." };
  }
  return { ok: true, tiles: read.changes.reduce((n, { ids }) => n + ids.length, 0) };
}
