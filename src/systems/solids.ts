import type { NavGrid } from "./creatures/navgrid";
import { STONE_LIFT, type StoneAt } from "./stoneblock";

// The solid areas spells leave ("solid"): boxes on the ground nobody walks or casts through until they are gone. Players
// are stopped at them as at a summoning stone (stoneblock.ts); creatures as at a wall tile (creatures/navgrid.ts).

export interface Solid { id: string; map: string; layerId: string | null; x: number; y: number; width: number }

type Point = { x: number; y: number };
const raised = new Map<string, { solid: Solid; tiles: number[] }>();

const plain = (map: unknown): string => String(map ?? "").replaceAll(".json", "");
/** A solid is half as deep as it is wide. */
export const depthOf = (width: number): number => width / 2;

/** The path grids of maps, and where creatures stand near a spot; set by the creatures. */
let creatureSide: { grid(map: string): NavGrid | undefined; near(map: string, at: Point, px: number): Point[] } | null = null;
export const setCreatureSide = (side: typeof creatureSide): void => { creatureSide = side; };

/** Where a solid stands, as the stones do. */
export const solidAt = (s: { x: number; y: number; width: number }): StoneAt => ({ x: s.x, foot: s.y + depthOf(s.width) / 2 + STONE_LIFT, half: s.width / 2, deep: depthOf(s.width) });

export function raiseSolid(solid: Solid): void {
  const map = plain(solid.map), grid = creatureSide?.grid(map);
  // (a tile a creature stands on stays open: it walks out instead of being held there)
  const tiles = grid ? grid.raise(solid, solid.width, depthOf(solid.width), creatureSide!.near(map, solid, solid.width + 100)) : [];
  raised.set(solid.id, { solid, tiles });
}

export function lowerSolid(id: string): void {
  const found = raised.get(id);
  if (!found) return;
  raised.delete(id);
  creatureSide?.grid(plain(found.solid.map))?.lower(found.tiles);
}

function solidsOf(map: unknown, layerId: string | null): Solid[] {
  if (raised.size === 0) return [];
  const name = plain(map), out: Solid[] = [];
  for (const { solid } of raised.values()) if (plain(solid.map) === name && (solid.layerId === null || layerId === null || solid.layerId === layerId)) out.push(solid);
  return out;
}

/** The solids on a map that somebody of a layer meets. */
export const solidsFor = (map: unknown, layerId: string | null): StoneAt[] => solidsOf(map, layerId).map(solidAt);

/** Whether the way from `a` to `b` goes through a box around a middle. */
function crosses(a: Point, b: Point, mid: Point, half: number, deep: number): boolean {
  let from = 0, to = 1;
  for (const [start, way, least, most] of [[a.x, b.x - a.x, mid.x - half, mid.x + half], [a.y, b.y - a.y, mid.y - deep / 2, mid.y + deep / 2]] as const) {
    if (Math.abs(way) < 1e-9) {
      if (start < least || start > most) return false;
      continue;
    }
    const one = (least - start) / way, two = (most - start) / way;
    from = Math.max(from, Math.min(one, two));
    to = Math.min(to, Math.max(one, two));
    if (from > to) return false;
  }
  return true;
}

/** Whether a solid stands between two who stand on the ground. A position is STONE_LIFT above the feet. */
export function solidBetween(map: unknown, layerId: string | null, from: Point, to: Point): boolean {
  const feet = (p: Point): Point => ({ x: Number(p.x), y: Number(p.y) + STONE_LIFT });
  return solidsOf(map, layerId).some((s) => crosses(feet(from), feet(to), s, s.width / 2, depthOf(s.width)));
}
