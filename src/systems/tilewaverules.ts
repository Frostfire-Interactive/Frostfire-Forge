/**
 * How a tile waves in the wind (the map editor's Wave tab):
 *   sway: the whole tile drifts, in step with the tiles around it, so a tree canopy made of many tiles moves as one
 *   bend: the tile's top drifts and its bottom stays put, for grass, reeds and flowers rooted to the ground
 */
export const WAVE_STYLES = ["sway", "bend"] as const;
export type WaveStyle = (typeof WAVE_STYLES)[number];
/** A tile's wave: its style, and how far it moves (10 to 100 % of the most a tile moves). */
export interface TileWave { style: WaveStyle; strength: number }
/** tileset key -> tile id (as text) -> its wave */
export type TileWaves = Record<string, Record<string, TileWave>>;
/** A save: these tiles of one tileset wave like this; null stops them waving. */
export interface WaveChange { tileset: string; ids: number[]; wave: TileWave | null }

/** At most this many changes in one save, tiles in one change, and a tile id below MAX_TILE_ID (as for footprints). */
export const MAX_CHANGES = 64, MAX_IDS = 65536, MAX_TILE_ID = 1_000_000, MAX_KEY = 64;
/** Strength from and to, in %. */
export const MIN_STRENGTH = 10, MAX_STRENGTH = 100;
const KEY_RE = /^[a-z0-9 ._-]+$/;

export interface WaveRow { tileset: string; tile_id: number; style: string; strength: number }

/** A wave as kept, or null when it is not one a save could have written. */
function readWave(raw: any): TileWave | null {
  const style = String(raw?.style ?? "").toLowerCase();
  const strength = Number(raw?.strength);
  if (!(WAVE_STYLES as readonly string[]).includes(style)) return null;
  if (!Number.isInteger(strength) || strength < MIN_STRENGTH || strength > MAX_STRENGTH) return null;
  return { style: style as WaveStyle, strength };
}

/** The rows as one list (a row that is not a valid wave is left out). */
export function fromRows(list: WaveRow[]): TileWaves {
  const out: TileWaves = {};
  for (const row of list) {
    const wave = readWave({ style: row.style, strength: Number(row.strength) });
    if (!wave) continue;
    (out[String(row.tileset).toLowerCase()] ??= {})[String(Number(row.tile_id))] = wave;
  }
  return out;
}

/** Who may save: the same as for saving a map, tile sounds or footprints. */
export function mayEditTileWaves(perms: string[]): boolean {
  return perms.includes("server.admin") || perms.includes("server.*");
}

/** A save as the editor sent it, made tidy (tileset in lower case, each tile once, in order), or what is wrong with it. */
export function readWaveChanges(raw: unknown): { changes: WaveChange[] } | { error: string } {
  const list = (raw as any)?.changes;
  if (!Array.isArray(list) || list.length === 0) return { error: "Nothing to save." };
  if (list.length > MAX_CHANGES) return { error: `At most ${MAX_CHANGES} changes can be saved at once.` };
  const changes: WaveChange[] = [];
  for (const c of list) {
    const tileset = typeof c?.tileset === "string" ? c.tileset.trim().toLowerCase() : "";
    if (!tileset || tileset.length > MAX_KEY || !KEY_RE.test(tileset)) return { error: "A change names no valid tileset." };
    if (!Array.isArray(c.ids) || c.ids.length === 0 || c.ids.length > MAX_IDS) return { error: `Pick 1 to ${MAX_IDS.toLocaleString()} tiles.` };
    if (c.ids.some((id: unknown) => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= MAX_TILE_ID)) return { error: "A tile id is not valid." };
    let wave: TileWave | null = null;
    if (c.wave !== null && c.wave !== undefined) {
      wave = readWave(c.wave);
      if (!wave) return { error: `A wave needs a style (${WAVE_STYLES.join(", ")}) and a strength of ${MIN_STRENGTH} to ${MAX_STRENGTH} %.` };
    }
    changes.push({ tileset, ids: [...new Set<number>(c.ids)].sort((a, b) => a - b), wave });
  }
  return { changes };
}
