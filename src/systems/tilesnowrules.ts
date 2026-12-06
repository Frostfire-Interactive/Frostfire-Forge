// The tiles snow settles on while it snows (the map editor's Snow tab): only these, on every map that uses them. And
// the footstep sound played on settled snow, in place of the sound of the tile under it.

/** tileset key -> the ids of its tiles snow settles on, in order */
export type TileSnow = Record<string, number[]>;
/** A save: snow settles on these tiles of one tileset, or (snow false) no longer does. */
export interface SnowChange { tileset: string; ids: number[]; snow: boolean }

/** At most this many changes in one save, tiles in one change, and a tile id below MAX_TILE_ID (as for waving tiles). */
export const MAX_CHANGES = 64, MAX_IDS = 65536, MAX_TILE_ID = 1_000_000, MAX_KEY = 64;
/** A footstep sound's name: an audio file of the asset server, as the Sounds tab names them (systems/tilesounds.ts). */
export const MAX_SOUND = 128;
const KEY_RE = /^[a-z0-9 ._-]+$/;

export interface SnowRow { tileset: string; tile_id: number }

/** The rows as one list. */
export function fromRows(list: SnowRow[]): TileSnow {
  const sets = new Map<string, Set<number>>();
  for (const row of list) {
    const id = Number(row.tile_id);
    if (!Number.isInteger(id) || id < 0) continue;
    const key = String(row.tileset).toLowerCase();
    let ids = sets.get(key);
    if (!ids) sets.set(key, ids = new Set());
    ids.add(id);
  }
  const out: TileSnow = {};
  for (const [key, ids] of sets) out[key] = [...ids].sort((a, b) => a - b);
  return out;
}

/** Who may save: the same as for saving a map, tile sounds, footprints or waving tiles. */
export function mayEditTileSnow(perms: string[]): boolean {
  return perms.includes("server.admin") || perms.includes("server.*");
}

/**
 * A save as the editor sent it, made tidy (tileset in lower case, each tile once, in order), or what is wrong with it.
 * It holds tiles to change, the footstep sound on snow (`footstep`: a sound's name, "" for none: the tile's own), or both.
 */
export function readSnowChanges(raw: unknown): { changes: SnowChange[]; footstep?: string } | { error: string } {
  const list = (raw as any)?.changes ?? [];
  const sound = (raw as any)?.footstep;
  let footstep: string | undefined;
  if (sound !== undefined && sound !== null) {
    if (typeof sound !== "string") return { error: "The footstep sound is not valid." };
    footstep = sound.trim().toLowerCase();
    if (footstep !== "" && (footstep.length > MAX_SOUND || !KEY_RE.test(footstep))) return { error: "The footstep sound's name is not valid." };
  }
  if (!Array.isArray(list)) return { error: "Nothing to save." };
  if (list.length === 0 && footstep === undefined) return { error: "Nothing to save." };
  if (list.length > MAX_CHANGES) return { error: `At most ${MAX_CHANGES} changes can be saved at once.` };
  const changes: SnowChange[] = [];
  for (const c of list) {
    const tileset = typeof c?.tileset === "string" ? c.tileset.trim().toLowerCase() : "";
    if (!tileset || tileset.length > MAX_KEY || !KEY_RE.test(tileset)) return { error: "A change names no valid tileset." };
    if (!Array.isArray(c.ids) || c.ids.length === 0 || c.ids.length > MAX_IDS) return { error: `Pick 1 to ${MAX_IDS.toLocaleString()} tiles.` };
    if (c.ids.some((id: unknown) => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= MAX_TILE_ID)) return { error: "A tile id is not valid." };
    if (typeof c.snow !== "boolean") return { error: "Say whether snow settles on the tiles." };
    changes.push({ tileset, ids: [...new Set<number>(c.ids)].sort((a, b) => a - b), snow: c.snow });
  }
  return footstep === undefined ? { changes } : { changes, footstep };
}
