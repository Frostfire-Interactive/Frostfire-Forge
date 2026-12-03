import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { tableCache } from "../services/datacache";
import { fromRows, mayEditTileWaves, readWaveChanges, type TileWaves, type WaveChange, type WaveRow } from "./tilewaverules";

export * from "./tilewaverules";

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** The table, as the setup scripts make it. */
export const TILE_WAVES_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS tile_waves (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    style VARCHAR(16) NOT NULL,
    strength INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
  sqlite: `CREATE TABLE IF NOT EXISTS tile_waves (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    style TEXT NOT NULL,
    strength INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
};

let ready = false;

/** Start-time safety step: makes the table when missing. Never throws: without it, no tile waves (but by its map's own `wave` property). */
export async function ensureTileWavesSchema(): Promise<boolean> {
  ready = false;
  try {
    await query(TILE_WAVES_TABLE[sqlite() ? "sqlite" : "mysql"]);
    ready = true;
  } catch (error) {
    log.warn(`[Tile waves] The tile_waves table could not be made, so the map editor's Wave tab saves nothing: ${error}`);
  }
  return ready;
}

const rows = tableCache<WaveRow>("tile_waves", async () =>
  ready ? (((await query(`SELECT tileset, tile_id, style, strength FROM tile_waves`)) as WaveRow[]) || []) : []
);

/** Every tile that waves, and how. */
export async function getTileWaves(): Promise<TileWaves> {
  return ready ? fromRows(await rows.all()) : {};
}

const SAVE_ROWS = 500;

/** Write the changes, then read the list again. Returns it as it is now. Throws when the database refuses. */
export async function saveTileWaves(changes: WaveChange[]): Promise<TileWaves> {
  if (!ready) throw new Error("the tile_waves table is missing");
  try {
    for (const change of changes) {
      for (let at = 0; at < change.ids.length; at += SAVE_ROWS) {
        const ids = change.ids.slice(at, at + SAVE_ROWS);
        if (change.wave === null) {
          await query(`DELETE FROM tile_waves WHERE tileset = ? AND tile_id IN (${ids.map(() => "?").join(", ")})`, [change.tileset, ...ids]);
          continue;
        }
        const { style, strength } = change.wave;
        const values = ids.map(() => "(?, ?, ?, ?)").join(", ");
        const params = ids.flatMap((id) => [change.tileset, id, style, strength]);
        await query(
          sqlite()
            ? `INSERT OR REPLACE INTO tile_waves (tileset, tile_id, style, strength) VALUES ${values}`
            : `INSERT INTO tile_waves (tileset, tile_id, style, strength) VALUES ${values}
               ON DUPLICATE KEY UPDATE style = VALUES(style), strength = VALUES(strength)`,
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
  return getTileWaves();
}

export default { ensureTileWavesSchema, getTileWaves, mayEditTileWaves, readWaveChanges, saveTileWaves };
