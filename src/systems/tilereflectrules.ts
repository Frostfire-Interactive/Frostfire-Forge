// The tiles that mirror what stands over them, like still water (the map editor's Reflect tab): only these, on every map that uses them.

/** tileset key -> the ids of its reflective tiles, in order */
export type TileReflect = Record<string, number[]>;
/** A save: these tiles of one tileset reflect, or (reflect false) no longer do. */
export interface ReflectChange { tileset: string; ids: number[]; reflect: boolean }

/** At most this many changes in one save, tiles in one change, and a tile id below MAX_TILE_ID (as for waving tiles). */
export const MAX_CHANGES = 64, MAX_IDS = 65536, MAX_TILE_ID = 1_000_000, MAX_KEY = 64;
const KEY_RE = /^[a-z0-9 ._-]+$/;

export interface ReflectRow { tileset: string; tile_id: number }

/** The rows as one list. */
export function fromRows(list: ReflectRow[]): TileReflect {
  const sets = new Map<string, Set<number>>();
  for (const row of list) {
    const id = Number(row.tile_id);
    if (!Number.isInteger(id) || id < 0) continue;
    const key = String(row.tileset).toLowerCase();
    let ids = sets.get(key);
    if (!ids) sets.set(key, ids = new Set());
    ids.add(id);
  }
  const out: TileReflect = {};
  for (const [key, ids] of sets) out[key] = [...ids].sort((a, b) => a - b);
  return out;
}

/** Who may save: the same as for saving a map, tile sounds, footprints, waving tiles or snow tiles. */
export function mayEditTileReflect(perms: string[]): boolean {
  return perms.includes("server.admin") || perms.includes("server.*");
}

/** A save as the editor sent it, made tidy (tileset in lower case, each tile once, in order), or what is wrong with it. */
export function readReflectChanges(raw: unknown): { changes: ReflectChange[] } | { error: string } {
  const list = (raw as any)?.changes;
  if (!Array.isArray(list) || list.length === 0) return { error: "Nothing to save." };
  if (list.length > MAX_CHANGES) return { error: `At most ${MAX_CHANGES} changes can be saved at once.` };
  const changes: ReflectChange[] = [];
  for (const c of list) {
    const tileset = typeof c?.tileset === "string" ? c.tileset.trim().toLowerCase() : "";
    if (!tileset || tileset.length > MAX_KEY || !KEY_RE.test(tileset)) return { error: "A change names no valid tileset." };
    if (!Array.isArray(c.ids) || c.ids.length === 0 || c.ids.length > MAX_IDS) return { error: `Pick 1 to ${MAX_IDS.toLocaleString()} tiles.` };
    if (c.ids.some((id: unknown) => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= MAX_TILE_ID)) return { error: "A tile id is not valid." };
    if (typeof c.reflect !== "boolean") return { error: "Say whether the tiles reflect." };
    changes.push({ tileset, ids: [...new Set<number>(c.ids)].sort((a, b) => a - b), reflect: c.reflect });
  }
  return { changes };
}
