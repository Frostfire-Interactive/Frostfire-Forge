import { bareName, isCopyKey, templateOf } from "./dungeons/copykey";
import type { DungeonPortalObject } from "./dungeons/types";

/** The way into a map from the world it is in: the world, and where on it (map px). */
export interface WayIn { map: string; x: number; y: number }

let changes = 0;
/** The warps or portals of a map changed: the ways in are to be worked out again. */
export const waysChanged = (): void => { changes++; };
/** How often they have: what was worked out before the last time is old. */
export const waysVersion = (): number => changes;

/** What is read of a map to find the ways out of it. */
export interface MapWays { name: string; warps?: WarpObject[] | Record<string, WarpObject> | null; dungeonPortals?: readonly DungeonPortalObject[] | null }

const middle = (map: string, at: { position?: { x: number; y: number }; size?: { width: number; height: number } }): WayIn | null => {
  const x = Number(at.position?.x) + (Number(at.size?.width) || 0) / 2, y = Number(at.position?.y) + (Number(at.size?.height) || 0) / 2;
  return Number.isFinite(x) && Number.isFinite(y) ? { map, x, y } : null;
};

/**
 * The way into every map that is not outdoors, by its name: the dungeon portal or the warp of a world that leads to it, or,
 * for a map that is only reached through another (the floor above an inn), the way into that one. The first found is kept.
 */
export function waysIn(maps: readonly MapWays[], outdoors: (map: string) => boolean, dungeonMap: (dungeonId: number) => string | null): Map<string, WayIn> {
  const ways = new Map<string, WayIn>();
  const known = new Map(maps.filter((map) => !isCopyKey(map.name)).map((map) => [bareName(map.name), map]));
  const next: string[] = [];
  const take = (to: string, way: WayIn | null) => {
    if (!to || !way || ways.has(to) || outdoors(to)) return;
    ways.set(to, way);
    next.push(to);
  };
  const leaving = (map: MapWays, from: (at: any) => WayIn | null) => {
    for (const portal of map.dungeonPortals ?? []) {
      if (portal.kind === "dungeon" && portal.dungeonId != null) take(bareName(dungeonMap(portal.dungeonId) ?? ""), from(portal));
      else if (portal.kind === "teleport" && portal.target) take(bareName(portal.target.map), from(portal));
    }
    for (const warp of Array.isArray(map.warps) ? map.warps : Object.values(map.warps ?? {})) take(bareName(warp?.map), from(warp));
  };
  for (const [name, map] of known) if (outdoors(name)) leaving(map, (at) => middle(name, at));
  for (let i = 0; i < next.length; i++) {
    const map = known.get(next[i]!), way = ways.get(next[i]!)!;
    if (map) leaving(map, () => way);
  }
  return ways;
}

/** Where a party member is shown: on the map they are on, and at the way into it on the world it is in. */
export function partySpots(asker: { map: string }, member: { map: string; x: number; y: number }, wayInto: (map: string) => WayIn | null): WayIn[] {
  const spots: WayIn[] = [], map = bareName(member.map), name = templateOf(map);
  // (two copies of one dungeon have the same name: a member in the other copy is not in this one)
  if (map === bareName(asker.map) || name !== templateOf(asker.map)) spots.push({ map: name, x: Math.round(member.x), y: Math.round(member.y) });
  const way = wayInto(name);
  if (way) spots.push(way);
  return spots;
}
