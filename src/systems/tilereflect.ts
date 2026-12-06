import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { tableCache } from "../services/datacache";
import { fromRows, mayEditTileReflect, readReflectChanges, type ReflectChange, type ReflectRow, type TileReflect } from "./tilereflectrules";

export * from "./tilereflectrules";

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** The table, as the setup scripts make it. */
export const TILE_REFLECT_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS tile_reflect (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
  sqlite: `CREATE TABLE IF NOT EXISTS tile_reflect (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`,
};

let ready = false;

/** Start-time safety step: makes the table when missing. Never throws: without it, nothing reflects. */
export async function ensureTileReflectSchema(): Promise<boolean> {
  ready = false;
  try {
    await query(TILE_REFLECT_TABLE[sqlite() ? "sqlite" : "mysql"]);
    ready = true;
  } catch (error) {
    log.warn(`[Tile reflect] The tile_reflect table could not be made, so the map editor's Reflect tab saves nothing: ${error}`);
  }
  return ready;
}

const rows = tableCache<ReflectRow>("tile_reflect", async () =>
  ready ? (((await query(`SELECT tileset, tile_id FROM tile_reflect`)) as ReflectRow[]) || []) : []
);

/** Every reflective tile. */
export async function getTileReflect(): Promise<TileReflect> {
  return ready ? fromRows(await rows.all()) : {};
}

const SAVE_ROWS = 500;

/** Write the changes, then read the list again. Returns it as it is now. Throws when the database refuses. */
export async function saveTileReflect(changes: ReflectChange[]): Promise<TileReflect> {
  if (!ready) throw new Error("the tile_reflect table is missing");
  try {
    for (const change of changes) {
      for (let at = 0; at < change.ids.length; at += SAVE_ROWS) {
        const ids = change.ids.slice(at, at + SAVE_ROWS);
        if (!change.reflect) {
          await query(`DELETE FROM tile_reflect WHERE tileset = ? AND tile_id IN (${ids.map(() => "?").join(", ")})`, [change.tileset, ...ids]);
          continue;
        }
        const values = ids.map(() => "(?, ?)").join(", ");
        const params = ids.flatMap((id) => [change.tileset, id]);
        await query(
          sqlite()
            ? `INSERT OR IGNORE INTO tile_reflect (tileset, tile_id) VALUES ${values}`
            : `INSERT IGNORE INTO tile_reflect (tileset, tile_id) VALUES ${values}`,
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
  return getTileReflect();
}

export default { ensureTileReflectSchema, getTileReflect, mayEditTileReflect, readReflectChanges, saveTileReflect };
