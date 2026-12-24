import { isInnkeeper } from "./homes";
import vendors from "./vendors";
import type { DungeonPortalObject } from "./dungeons/types";

/** A place a map marks: what it is, where (map px), and its name when it has one. */
export interface MapMarker {
  kind: "inn" | "merchant" | "cave" | "house" | "dungeon" | "entrance" | "exit";
  x: number;
  y: number;
  name: string | null;
  /** A dungeon that is a raid, or the way in or out of one: the maps draw it green. */
  raid?: true;
}

/** Which dungeons are raids: the ones portals lead to, by id, and whether the map itself is one. */
export interface Raids { ids: ReadonlySet<number>; here: boolean }

/** A place an NPC is found at: where (map px), and the NPC's name. */
export interface NpcMarker {
  x: number;
  y: number;
  name: string | null;
}

type Warps = WarpObject[] | Record<string, WarpObject> | null | undefined;
type Outdoors = (map: string) => boolean;

/** A map's name, with or without the ending its file has. */
const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");
const listed = (warps: Warps): WarpObject[] => (Array.isArray(warps) ? warps : Object.values(warps || {}));

/** Where a warp is marked: the middle of its top edge. Nothing for a warp that does not say where it is. */
function topOf(warp: WarpObject): { x: number; y: number } | null {
  const x = Number(warp.position?.x) + (Number(warp.size?.width) || 0) / 2;
  const y = Number(warp.position?.y);
  return Number.isFinite(x) && Number.isFinite(y) ? { x, y } : null;
}

function npcMarkers(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors): NpcMarker[] {
  const here = mapName(map);
  // The first of them on each map that has one.
  const found = new Map<string, Npc>();
  for (const npc of npcs) if (!found.has(mapName(npc.map))) found.set(mapName(npc.map), npc);

  const marked: NpcMarker[] = [];
  const reached = new Set<string>();
  for (const warp of listed(warps)) {
    const to = mapName(warp?.map);
    const npc = found.get(to);
    if (!npc || to === here || reached.has(to) || outdoors(to)) continue;
    const at = topOf(warp);
    if (!at) continue;
    reached.add(to);
    marked.push({ ...at, name: npc.name || null });
  }
  if (outdoors(here)) {
    for (const npc of npcs) {
      if (mapName(npc.map) !== here) continue;
      marked.push({ x: Number(npc.position?.x), y: Number(npc.position?.y), name: npc.name || null });
    }
  }
  return marked;
}

/** Where a map's inns are marked: the houses its innkeepers are in (see npcMarkers). A hidden one is not there. */
export function innMarkers(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors): NpcMarker[] {
  return npcMarkers(map, (npcs || []).filter((npc) => isInnkeeper(npc)), warps, outdoors);
}

export function innDoors(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors): WarpObject[] {
  const here = mapName(map);
  if (!outdoors(here)) return [];
  const inns = new Set((npcs || []).filter((npc) => isInnkeeper(npc)).map((npc) => mapName(npc.map)));
  const doors: WarpObject[] = [];
  const reached = new Set<string>();
  for (const warp of listed(warps)) {
    const to = mapName(warp?.map);
    if (!inns.has(to) || to === here || reached.has(to) || outdoors(to) || !topOf(warp)) continue;
    reached.add(to);
    doors.push(warp);
  }
  return doors;
}

/** Where a map's merchants are marked: the houses its vendors are in (see npcMarkers). A hidden one is not there. */
export function merchantMarkers(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors): NpcMarker[] {
  return npcMarkers(map, (npcs || []).filter((npc) => !npc.hidden && vendors.isVendor(npc)), warps, outdoors);
}

/** Where a map's caves are marked: its warps to another outdoor map. A warp to the same map is none. */
export function caveMarkers(map: string, warps: Warps, outdoors: Outdoors): Array<{ x: number; y: number }> {
  const here = mapName(map);
  if (!outdoors(here)) return [];
  const marked: Array<{ x: number; y: number }> = [];
  for (const warp of listed(warps)) {
    const to = mapName(warp?.map);
    if (!to || to === here || !outdoors(to)) continue;
    const at = topOf(warp);
    if (at) marked.push(at);
  }
  return marked;
}

export function houseMarkers(map: string, warps: Warps, outdoors: Outdoors): Array<{ x: number; y: number }> {
  const here = mapName(map);
  if (!outdoors(here)) return [];
  const marked: Array<{ x: number; y: number }> = [];
  const reached = new Set<string>();
  for (const warp of listed(warps)) {
    const to = mapName(warp?.map);
    if (!to || to === here || outdoors(to) || reached.has(to)) continue;
    const at = topOf(warp);
    if (!at) continue;
    reached.add(to);
    marked.push(at);
  }
  return marked;
}

/** Where a map's dungeons are marked: the middle of each portal that is linked to one, by the portal's name. */
export function dungeonMarkers(map: string, portals: readonly DungeonPortalObject[] | null | undefined, outdoors: Outdoors, raids?: Raids): Array<NpcMarker & { raid?: true }> {
  if (!Array.isArray(portals) || !outdoors(mapName(map))) return [];
  return (portals as readonly DungeonPortalObject[])
    .filter((portal) => portal?.kind === "dungeon" && portal.dungeonId != null && !portal.returnOf)
    .flatMap((portal) => middleOf(portal, portal.name || null).map((at) => (raids?.ids.has(Number(portal.dungeonId)) ? { ...at, raid: true as const } : at)));
}

/** Where a dungeon's entrance is marked, on its own map: the middle of the portal players come in by, which leads back out. */
export function entranceMarkers(portals: readonly DungeonPortalObject[] | null | undefined): NpcMarker[] {
  return waysOut(portals, (portal) => !!portal.returnOf);
}

/** Where a dungeon's exits are marked, on its own map: the middle of each way out that opens when it is cleared. A copy has them from then on. */
export function exitMarkers(portals: readonly DungeonPortalObject[] | null | undefined): NpcMarker[] {
  return waysOut(portals, (portal) => portal.whenCleared === true);
}

function waysOut(portals: readonly DungeonPortalObject[] | null | undefined, wanted: (portal: DungeonPortalObject) => boolean): NpcMarker[] {
  if (!Array.isArray(portals)) return [];
  return (portals as readonly DungeonPortalObject[]).filter((portal) => portal?.kind === "dungeon" && wanted(portal)).flatMap((portal) => middleOf(portal, null));
}

/** The middle of a portal, or nothing for one that does not say where it is. */
function middleOf(portal: DungeonPortalObject, name: string | null): NpcMarker[] {
  const x = Number(portal.position?.x) + (Number(portal.size?.width) || 0) / 2, y = Number(portal.position?.y) + (Number(portal.size?.height) || 0) / 2;
  return Number.isFinite(x) && Number.isFinite(y) ? [{ x, y, name }] : [];
}

const keptMarkers = new WeakMap<readonly Npc[], Map<string, { warps: Warps; portals: unknown; raids: string; markers: MapMarker[] }>>();

/**
 * A map's markers (mapMarkers), worked out once per NPC list and the map's warps and portals: they are the same for
 * everyone on the map, and working them out goes over every NPC there is. A list that changes is a new array, a map
 * whose warps or portals change has a new value of them, so either is worked out again.
 */
export function keptMapMarkers(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors, portals?: readonly DungeonPortalObject[] | null, raids?: Raids): MapMarker[] {
  let byMap = keptMarkers.get(npcs);
  if (!byMap) keptMarkers.set(npcs, (byMap = new Map()));
  const key = mapName(map);
  const kept = byMap.get(key);
  const raidKey = raids ? `${raids.here}:${[...raids.ids].join()}` : "";
  if (kept && kept.warps === warps && kept.portals === portals && kept.raids === raidKey) return kept.markers;
  const markers = mapMarkers(map, npcs, warps, outdoors, portals, raids);
  byMap.set(key, { warps, portals, raids: raidKey, markers });
  return markers;
}

/** Everything a map marks: its inns, its merchants, its caves, its houses, its dungeons, then, in a dungeon, its entrance and its exit. A house with an inn or a merchant in it is marked as both. */
export function mapMarkers(map: string, npcs: Npc[], warps: Warps, outdoors: Outdoors, portals?: readonly DungeonPortalObject[] | null, raids?: Raids): MapMarker[] {
  const own = raids?.here ? { raid: true as const } : {};
  return [
    ...innMarkers(map, npcs, warps, outdoors).map((inn) => ({ kind: "inn" as const, ...inn })),
    ...merchantMarkers(map, npcs, warps, outdoors).map((merchant) => ({ kind: "merchant" as const, ...merchant })),
    ...caveMarkers(map, warps, outdoors).map((cave) => ({ kind: "cave" as const, ...cave, name: null })),
    ...houseMarkers(map, warps, outdoors).map((house) => ({ kind: "house" as const, ...house, name: null })),
    ...dungeonMarkers(map, portals, outdoors, raids).map((dungeon) => ({ kind: "dungeon" as const, ...dungeon })),
    ...entranceMarkers(portals).map((entrance) => ({ kind: "entrance" as const, ...entrance, ...own })),
    ...exitMarkers(portals).map((exit) => ({ kind: "exit" as const, ...exit, ...own })),
  ];
}
