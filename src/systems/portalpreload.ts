import { teleportDestination } from "./dungeons/peek";
import { isCopyKey } from "./dungeons/copykey";
import type { DungeonPortalObject, PortalSpot } from "./dungeons/types";

/**
 * What is sent ahead to a player nearing a way to another place (a warp, a teleport portal, a dungeon's portal or its way
 * out), so the ground on the far side is there before they step through.
 */

/** A player counts as still near a way until this many times the preload range off, so walking along its edge does not
 *  send the far side again and again. */
export const NEAR_LEAVES_AT = 1.5;

/** A way out of where a player is: its name on its map, how far it is (px, from its edge), and where it leads. */
export interface NearWay { key: string; distance: number; leads: PortalSpot | { dungeonId: number } | "outside" }

type Box = { position?: { x?: number; y?: number } | null; size?: { width?: number; height?: number } | null };

/** How far `at` is from the edge of a warp's or portal's rectangle: 0 inside it. */
function edgeDistance(box: Box, at: { x: number; y: number }): number {
  const left = Number(box.position?.x) || 0, top = Number(box.position?.y) || 0;
  const dx = Math.max(left - at.x, 0, at.x - left - (Number(box.size?.width) || 0));
  const dy = Math.max(top - at.y, 0, at.y - top - (Number(box.size?.height) || 0));
  return Math.hypot(dx, dy);
}

const bare = (map: unknown): string => String(map ?? "").replace(/\.json$/i, "");

const CELL_PX = 1024;
const cellsOf = new WeakMap<object, { count: number; cells: Map<string, any[]> }>();

/** The warps of a map that may be within `range` of `at`: a world has a thousand and more, and every player walking on it
 *  asks four times a second. */
function warpsRound(warps: unknown, at: { x: number; y: number }, range: number): any[] {
  if (!warps || typeof warps !== "object") return [];
  const list: any[] = Array.isArray(warps) ? warps : Object.values(warps);
  let held = cellsOf.get(warps);
  // (a list saved again in the map editor is a new one, or has more or fewer)
  if (!held || held.count !== list.length) {
    held = { count: list.length, cells: new Map() };
    for (const warp of list) {
      if (!warp?.map || !warp.position) continue;
      const x = Number(warp.position.x) || 0, y = Number(warp.position.y) || 0;
      const right = x + (Number(warp.size?.width) || 0), bottom = y + (Number(warp.size?.height) || 0);
      for (let cy = Math.floor(y / CELL_PX); cy <= Math.floor(bottom / CELL_PX); cy++) {
        for (let cx = Math.floor(x / CELL_PX); cx <= Math.floor(right / CELL_PX); cx++) {
          const key = `${cx},${cy}`, cell = held.cells.get(key);
          if (cell) cell.push(warp); else held.cells.set(key, [warp]);
        }
      }
    }
    cellsOf.set(warps, held);
  }
  const out = new Set<any>();
  for (let cy = Math.floor((at.y - range) / CELL_PX); cy <= Math.floor((at.y + range) / CELL_PX); cy++) {
    for (let cx = Math.floor((at.x - range) / CELL_PX); cx <= Math.floor((at.x + range) / CELL_PX); cx++) {
      for (const warp of held.cells.get(`${cx},${cy}`) ?? []) out.add(warp);
    }
  }
  return [...out];
}

/** The ways out of `map` within `range` px of `at`, nearest first. Those leading nowhere are left out. */
export function waysNear(warps: unknown, portals: DungeonPortalObject[] | null, map: string, at: { x: number; y: number }, range: number): NearWay[] {
  const out: NearWay[] = [];
  for (const warp of warpsRound(warps, at, range)) {
    const distance = edgeDistance(warp, at);
    if (distance > range) continue;
    const x = Number(warp.x), y = Number(warp.y);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    out.push({ key: `warp:${bare(warp.map)}:${x}:${y}`, distance, leads: { map: bare(warp.map), x, y } });
  }
  for (const p of portals ?? []) {
    const distance = edgeDistance(p, at);
    if (distance > range) continue;
    if (p.kind === "teleport") {
      if (!p.target) continue;
      const leads = teleportDestination(map, p.target);
      out.push({ key: `teleport:${leads.map}:${leads.x}:${leads.y}`, distance, leads });
    } else if (isCopyKey(map)) out.push({ key: `out:${p.name}`, distance, leads: "outside" });
    else if (p.dungeonId !== null) out.push({ key: `dungeon:${p.dungeonId}`, distance, leads: { dungeonId: p.dungeonId } });
  }
  return out.sort((a, b) => a.distance - b.distance);
}

const CHUNK_SIZE_CONFIG: { [key: number]: number } = { 16: 64, 32: 32, 64: 16 };

/** Chunk size (tiles) for a map's tile width, as the client splits it. */
export const chunkSizeFor = (tilewidth: number): number => CHUNK_SIZE_CONFIG[tilewidth] || 32;

/** The chunks a 1920 x 1080 view (and a chunk round it) needs round the arrival point (pixels), inside the map, the
 *  nearest first. */
export function arrivalChunks(data: { width?: number; height?: number; tilewidth?: number }, x: number, y: number): Array<{ x: number; y: number }> {
  const tilewidth = data.tilewidth || 32;
  const size = chunkSizeFor(tilewidth);
  const chunkPx = size * tilewidth;
  const chunksX = Math.ceil((data.width || 0) / size);
  const chunksY = Math.ceil((data.height || 0) / size);
  const cx = Math.max(0, Math.min(Math.floor(x / chunkPx), Math.max(0, chunksX - 1)));
  const cy = Math.max(0, Math.min(Math.floor(y / chunkPx), Math.max(0, chunksY - 1)));
  const needX = Math.ceil((1920 + chunkPx * 2) / chunkPx / 2);
  const needY = Math.ceil((1080 + chunkPx * 2) / chunkPx / 2);
  const out: Array<{ x: number; y: number }> = [];
  for (let dy = -needY; dy <= needY; dy++) {
    for (let dx = -needX; dx <= needX; dx++) {
      const X = cx + dx, Y = cy + dy;
      if (X >= 0 && Y >= 0 && X < chunksX && Y < chunksY) out.push({ x: X, y: Y });
    }
  }
  return out.sort((a, b) => Math.hypot(a.x - cx, a.y - cy) - Math.hypot(b.x - cx, b.y - cy));
}
