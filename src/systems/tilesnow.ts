import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { tableCache } from "../services/datacache";
import { fromRows, mayEditTileSnow, readSnowChanges, type SnowChange, type SnowRow, type TileSnow } from "./tilesnowrules";

export * from "./tilesnowrules";

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** The table, as the setup scripts make it. */
export const TILE_SNOW_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS tile_snow (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
  sqlite: `CREATE TABLE IF NOT EXISTS tile_snow (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
};

/** The Snow tab's other settings, one row each: `footstep_sound`, the sound played walking on settled snow. */
export const TILE_SNOW_OPTIONS_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS tile_snow_options (
    option_key VARCHAR(64) NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
  )`,
  sqlite: `CREATE TABLE IF NOT EXISTS tile_snow_options (
    option_key TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
  )`,
};
const FOOTSTEP_KEY = "footstep_sound";

let ready = false;
let optionsReady = false;

/** Start-time safety step: makes the table when missing. Never throws: without it, snow settles nowhere. */
export async function ensureTileSnowSchema(): Promise<boolean> {
  ready = false;
  try {
    await query(TILE_SNOW_TABLE[sqlite() ? "sqlite" : "mysql"]);
    ready = true;
  } catch (error) {
    log.warn(`[Tile snow] The tile_snow table could not be made, so the map editor's Snow tab saves nothing: ${error}`);
  }
  optionsReady = false;
  try {
    await query(TILE_SNOW_OPTIONS_TABLE[sqlite() ? "sqlite" : "mysql"]);
    optionsReady = true;
  } catch (error) {
    log.warn(`[Tile snow] The tile_snow_options table could not be made, so no footstep sound is kept for snow: ${error}`);
  }
  return ready;
}

const rows = tableCache<SnowRow>("tile_snow", async () =>
  ready ? (((await query(`SELECT tileset, tile_id FROM tile_snow`)) as SnowRow[]) || []) : []
);

const options = tableCache<{ option_key: string; value: string }>("tile_snow_options", async () =>
  optionsReady ? (((await query(`SELECT option_key, value FROM tile_snow_options`)) as { option_key: string; value: string }[]) || []) : []
);

/** The footstep sound played on settled snow ("": none, each tile keeps its own). */
export async function getSnowFootstep(): Promise<string> {
  if (!optionsReady) return "";
  const row = (await options.all()).find((r) => r.option_key === FOOTSTEP_KEY);
  return row ? String(row.value) : "";
}

/** Keep the footstep sound played on settled snow ("" for none). Returns it as it is now. Throws when the database refuses. */
export async function saveSnowFootstep(sound: string): Promise<string> {
  if (!optionsReady) throw new Error("the tile_snow_options table is missing");
  try {
    if (!sound) await query(`DELETE FROM tile_snow_options WHERE option_key = ?`, [FOOTSTEP_KEY]);
    else {
      await query(
        sqlite()
          ? `INSERT INTO tile_snow_options (option_key, value) VALUES (?, ?) ON CONFLICT(option_key) DO UPDATE SET value = excluded.value`
          : `INSERT INTO tile_snow_options (option_key, value) VALUES (?, ?) ON DUPLICATE KEY UPDATE value = VALUES(value)`,
        [FOOTSTEP_KEY, sound]
      );
    }
  } catch (error) {
    await options.drop();
    throw error;
  }
  await options.reload();
  return getSnowFootstep();
}

/** Every tile snow settles on. */
export async function getTileSnow(): Promise<TileSnow> {
  return ready ? fromRows(await rows.all()) : {};
}

const SAVE_ROWS = 500;

/** Write the changes, then read the list again. Returns it as it is now. Throws when the database refuses. */
export async function saveTileSnow(changes: SnowChange[]): Promise<TileSnow> {
  if (!ready) throw new Error("the tile_snow table is missing");
  try {
    for (const change of changes) {
      for (let at = 0; at < change.ids.length; at += SAVE_ROWS) {
        const ids = change.ids.slice(at, at + SAVE_ROWS);
        if (!change.snow) {
          await query(`DELETE FROM tile_snow WHERE tileset = ? AND tile_id IN (${ids.map(() => "?").join(", ")})`, [change.tileset, ...ids]);
          continue;
        }
        const values = ids.map(() => "(?, ?)").join(", ");
        const params = ids.flatMap((id) => [change.tileset, id]);
        await query(
          sqlite()
            ? `INSERT OR IGNORE INTO tile_snow (tileset, tile_id) VALUES ${values}`
            : `INSERT IGNORE INTO tile_snow (tileset, tile_id) VALUES ${values}`,
          params
        );
      }
    }
  } catch (error) {
    // part of it may have been written: the next read takes the table as it is
    await rows.drop();
    throw error;
  }
  await rows.reload();
  return getTileSnow();
}

export default { ensureTileSnowSchema, getTileSnow, getSnowFootstep, mayEditTileSnow, readSnowChanges, saveSnowFootstep, saveTileSnow };
