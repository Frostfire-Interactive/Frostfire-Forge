import { find, npcLinksForQuest } from "./definitions";
import { getCachedLog } from "./log";
import { walkPartAt } from "../../modules/worldmaps";

/**
 * Where a tracked quest sends the player, for the quest markers on the minimap, the world map and the game screen:
 * where the creatures of its `kill` objectives spawn, the points of its `explore` objectives, and the NPCs that end it.
 * The client marks the objectives not done yet, and the NPCs once the quest is ready.
 */
export interface QuestPlace {
  map: string;
  /** No point (x and y null): a whole-map `explore` objective. */
  x: number | null;
  y: number | null;
  /** An `explore` objective's area, in pixels. */
  radius: number | null;
  /** Set when the place is where an NPC stands: it shows its own mark over its head, so the game screen does not mark it while it is in view. */
  npcId?: number;
  /** The part of its world's open ground it is in (modules/walkparts.ts), when that is known: a warp that comes out in another one does not lead to it. */
  part?: number;
}

export interface QuestPlaces {
  questId: number;
  objectives: Array<{ objectiveId: number; places: QuestPlace[] }>;
  turnIn: QuestPlace[];
}

/** A spawn point, as places read it. */
export interface PlaceSpawn {
  template_id: number;
  map: string;
  x: number;
  y: number;
  pool_copy_of?: number;
}

/** A map name as places carry it: lower case, without ".json". The client compares its own map the same way. */
export const placeMapKey = (map: unknown): string => String(map ?? "").replaceAll(".json", "").trim().toLowerCase();

/** Where the NPCs of `ids` stand, once each. */
export function npcPlaces(npcs: readonly Npc[], ids: readonly number[]): QuestPlace[] {
  const wanted = new Set(ids.map(Number));
  const out: QuestPlace[] = [];
  for (const npc of npcs) {
    if (npc?.id === null || npc?.id === undefined || !wanted.has(Number(npc.id))) continue;
    const x = Number(npc.position?.x), y = Number(npc.position?.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (out.some((p) => p.npcId === Number(npc.id))) continue;
    out.push({ map: placeMapKey(npc.map), x, y, radius: null, npcId: Number(npc.id) });
  }
  return out;
}

/** A kill or collect objective's area, set in the quest editor: its map, point and radius, or null without all four. */
export function objectiveArea(objective: QuestObjective): QuestPlace | null {
  const map = placeMapKey(objective.target_map);
  const x = Number(objective.target_x), y = Number(objective.target_y), radius = Number(objective.target_radius);
  if (!map || objective.target_x === null || objective.target_y === null || !Number.isFinite(x) || !Number.isFinite(y) || !(radius >= 1)) return null;
  return { map, x, y, radius };
}

/**
 * Where one objective sends the player: a `kill` or `collect` objective with an area to that area; a `kill` objective
 * without one to every spawn point of its creature (a pool's copies left out, each point once); an `explore` objective
 * to its point and radius, or its whole map without one. Other objectives are not marked.
 */
export function objectivePlaces(objective: QuestObjective, spawns: Iterable<PlaceSpawn>): QuestPlace[] {
  if (objective.type === "kill" || objective.type === "collect") {
    const area = objectiveArea(objective);
    if (area) return [area];
  }
  if (objective.type === "kill") {
    const templateId = Number(objective.target);
    const seen = new Set<string>();
    const out: QuestPlace[] = [];
    for (const spawn of spawns) {
      if (spawn.pool_copy_of !== undefined || Number(spawn.template_id) !== templateId) continue;
      const place = { map: placeMapKey(spawn.map), x: Number(spawn.x), y: Number(spawn.y), radius: null };
      const key = `${place.map}:${place.x}:${place.y}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(place);
    }
    return out;
  }
  if (objective.type === "explore") {
    const map = placeMapKey(objective.target);
    if (!map) return [];
    const x = objective.target_x, y = objective.target_y;
    if (x === null || x === undefined || y === null || y === undefined) return [{ map, x: null, y: null, radius: null }];
    return [{ map, x: Number(x), y: Number(y), radius: objective.target_radius ? Number(objective.target_radius) : null }];
  }
  return [];
}

/** A quest's places: each objective's, and the NPCs that end it. */
export function questPlaces(quest: Quest, enderIds: readonly number[], npcs: readonly Npc[], spawns: readonly PlaceSpawn[]): QuestPlaces {
  return {
    questId: quest.id,
    objectives: (quest.objectives ?? []).map((o) => ({ objectiveId: Number(o.id), places: objectivePlaces(o, spawns) })),
    turnIn: npcPlaces(npcs, enderIds),
  };
}

/** The same places, each with the part of its world it is in. */
export function withParts(quest: QuestPlaces, partAt: typeof walkPartAt = walkPartAt): QuestPlaces {
  const mark = (place: QuestPlace): QuestPlace => {
    const part = place.x === null || place.y === null ? null : partAt(place.map, place.x, place.y);
    return part === null ? place : { ...place, part };
  };
  return { ...quest, objectives: quest.objectives.map((o) => ({ ...o, places: o.places.map(mark) })), turnIn: quest.turnIn.map(mark) };
}

/** The places of the quests asked for that are in the player's log; others are left out. Read from the live NPC list and spawns, so editor changes show at the next ask. */
export async function placesForPlayer(username: string, questIds: readonly number[]): Promise<QuestPlaces[]> {
  const logged = getCachedLog(username);
  if (!logged) return [];
  const active = new Set(logged.active.map((e) => Number(e.quest_id)));
  const quests = [...new Set(questIds.map(Number))].filter((id) => active.has(id)).map((id) => find(id)).filter((q): q is Quest => !!q);
  if (quests.length === 0) return [];
  // Loaded when asked: these modules are loaded by systems the quest modules are loaded by.
  const [{ readNpcList }, { spawner }] = await Promise.all([import("../npcStreaming"), import("../creatures")]);
  const npcs = await readNpcList();
  const spawns: PlaceSpawn[] = [...spawner.spawnPoints()];
  return quests.map((quest) => withParts(questPlaces(quest, npcLinksForQuest(quest.id).enders, npcs, spawns)));
}
