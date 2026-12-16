// Gathering areas as the profession editor saves, tries out and deletes them.
import { named, whole, wrong, type Wrong } from "../activities/model";
import { activities, ruleSets } from "../activities/store";
import type { RuleSet } from "../activities/rulesets";
import { allAreas, areasReady, DEFAULT_SIZE, mapName, removeArea, writeArea } from "../gathering/areas";
import { MAX_NODES_PER_AREA, MAX_NODE_SIZE } from "../gathering/spawner";
import type { GatherArea } from "../gathering/types";
import { idIn, refuse, type Outcome } from "./records";

export const AREA_LIMITS = {
  radiusMin: 32,
  radiusMax: 4096,
  nodesMax: MAX_NODES_PER_AREA,
  respawnMax: 86_400,
  coordinateMax: 1_000_000,
  sizeMin: 8,
  sizeMax: MAX_NODE_SIZE,
} as const;

export type AreaInput = Omit<GatherArea, "id" | "map">;

/** The area an editor sent, or which fields are wrong. `items`: every item name. */
export function readArea(raw: any, items: readonly string[], rules: readonly Pick<RuleSet, "id">[]): { ok: true; area: AreaInput } | Wrong {
  const fields: Record<string, string> = {};
  const at = (key: string, min: number, max: number, label: string) => whole(fields, key, raw?.[key], min, max, label);
  const x = at("x", 0, AREA_LIMITS.coordinateMax, "X"), y = at("y", 0, AREA_LIMITS.coordinateMax, "Y");
  const object = raw?.radius === 0 || raw?.radius === "0";
  const radius = object ? 0 : at("radius", AREA_LIMITS.radiusMin, AREA_LIMITS.radiusMax, "Radius");
  // an editor that does not send a size draws nodes at the default one
  const size = raw?.size === undefined ? DEFAULT_SIZE : at("size", AREA_LIMITS.sizeMin, AREA_LIMITS.sizeMax, "Size");
  const max_nodes = object ? 1 : at("max_nodes", 1, AREA_LIMITS.nodesMax, "Nodes at once");
  const respawn_min_s = at("respawn_min_s", 0, AREA_LIMITS.respawnMax, "Shortest regrow"), respawn_max_s = at("respawn_max_s", 0, AREA_LIMITS.respawnMax, "Longest regrow");
  if (!fields["respawn_min_s"] && !fields["respawn_max_s"] && respawn_min_s > respawn_max_s) fields["respawn_max_s"] = "Longest regrow can't be shorter than shortest regrow.";
  const item = named(items, raw?.item);
  if (!item) fields["item"] = raw?.item ? `There is no item called ${String(raw.item).trim()}.` : "Pick an item.";
  const rule = rules.find((one) => one.id === Number(raw?.rule_id));
  if (!rule) fields["rule_id"] = raw?.rule_id ? "That is not a rule set of something done in the world." : "Pick a rule set.";
  if (Object.keys(fields).length || !item || !rule) return wrong(fields);
  return { ok: true, area: { x, y, radius, size, item, rule_id: rule.id, max_nodes, respawn_min_s, respawn_max_s, enabled: raw?.enabled !== false, stays: raw?.stays === true } };
}

/** The area a packet is about, read: one there is, on whatever map it is, or a new one on the admin's own. */
async function areaIn(raw: any, here: string, items: readonly string[]) {
  const id = idIn(raw), held = id === null ? null : (await allAreas()).find((area) => area.id === id);
  if (id !== null && !held) return refuse("That area does not exist any more.");
  const map = held?.map ?? mapName(here);
  if (!map) return refuse("You are not on a map.");
  const world = (await activities()).filter((activity) => activity.where === "world").map((activity) => activity.id);
  const read = readArea(raw, items, (await ruleSets()).filter((rule) => world.includes(rule.activity_id)));
  return read.ok ? { ok: true as const, id, map, area: read.area } : { ok: false as const, message: read.errors[0]!, fields: read.fields };
}

export async function saveArea(raw: any, here: string, items: readonly string[]): Promise<Outcome> {
  if (!areasReady()) return refuse("Areas cannot be saved: the gathering_areas table is missing.");
  const read = await areaIn(raw, here, items);
  return read.ok ? { ok: true, id: await writeArea(read.id, { ...read.area, map: read.map }), played: true } : read;
}

export async function deleteArea(id: unknown): Promise<Outcome> {
  const held = (await allAreas()).find((area) => area.id === Number(id));
  if (!held) return refuse("That area does not exist any more.");
  await removeArea(held.id);
  return { ok: true, played: true };
}

type Preview = (map: string, area: AreaInput) => Promise<Array<{ x: number; y: number }> | null>;

/** Where the nodes of an area would stand at once. Only on the map the admin is on, which is where they are drawn. */
export async function tryArea(raw: any, here: string, items: readonly string[], preview: Preview) {
  const read = await areaIn(raw, here, items);
  if (!read.ok) return read;
  if (read.map !== mapName(here)) return refuse(`Go to ${read.map} to see where its nodes would stand.`);
  const spots = await preview(read.map, read.area);
  if (!spots) return refuse(`${read.map} has no collision data, so nodes cannot be placed on it.`);
  const wanted = read.area.max_nodes;
  return { ok: true as const, spots, wanted, note: spots.length < wanted ? `Only ${spots.length} of ${wanted} nodes fit: the area has no more free walkable tiles.` : null };
}
