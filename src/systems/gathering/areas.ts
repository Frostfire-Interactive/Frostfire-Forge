// The gathering areas: their table, and the writes the profession editor makes to it (editors/arearecords.ts).
import query from "../../controllers/sqldatabase";
import log from "../../modules/logger";
import { tableCache } from "../../services/datacache";
import { addColumn } from "../craftingtables";
import type { GatherArea } from "./types";

/** How big a node is drawn (px, its picture's longest side) when its area sets nothing else. */
export const DEFAULT_SIZE = 32;

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
export const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** The table, as the setup scripts make it. */
export const GATHERING_AREAS_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS gathering_areas (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    map VARCHAR(191) NOT NULL,
    x INT NOT NULL,
    y INT NOT NULL,
    radius INT NOT NULL DEFAULT 128,
    size INT NOT NULL DEFAULT 32,
    item VARCHAR(255) NOT NULL,
    quantity_min INT NOT NULL DEFAULT 1,
    quantity_max INT NOT NULL DEFAULT 1,
    max_nodes INT NOT NULL DEFAULT 5,
    respawn_min_s INT NOT NULL DEFAULT 60,
    respawn_max_s INT NOT NULL DEFAULT 120,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    profession_id INT NULL,
    required_skill INT NOT NULL DEFAULT 0,
    colors TEXT NULL,
    rule_id INT NULL,
    stays TINYINT(1) NOT NULL DEFAULT 0,
    INDEX idx_gathering_areas_map (map)
  )`,
  sqlite: `CREATE TABLE IF NOT EXISTS gathering_areas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    map TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    radius INTEGER NOT NULL DEFAULT 128,
    size INTEGER NOT NULL DEFAULT 32,
    item TEXT NOT NULL,
    quantity_min INTEGER NOT NULL DEFAULT 1,
    quantity_max INTEGER NOT NULL DEFAULT 1,
    max_nodes INTEGER NOT NULL DEFAULT 5,
    respawn_min_s INTEGER NOT NULL DEFAULT 60,
    respawn_max_s INTEGER NOT NULL DEFAULT 120,
    enabled INTEGER NOT NULL DEFAULT 1,
    profession_id INTEGER DEFAULT NULL,
    required_skill INTEGER NOT NULL DEFAULT 0,
    colors TEXT DEFAULT NULL,
    rule_id INTEGER DEFAULT NULL,
    stays INTEGER NOT NULL DEFAULT 0
  )`,
};

/** Columns that came after the table. One made before them gets them: nodes at the default size, for anyone to gather. */
const ADDED_COLUMNS: ReadonlyArray<{ column: string; mysql: string; sqlite: string }> = [
  { column: "size", mysql: `INT NOT NULL DEFAULT ${DEFAULT_SIZE}`, sqlite: `INTEGER NOT NULL DEFAULT ${DEFAULT_SIZE}` },
  { column: "profession_id", mysql: "INT NULL", sqlite: "INTEGER DEFAULT NULL" },
  { column: "required_skill", mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
  { column: "colors", mysql: "TEXT NULL", sqlite: "TEXT DEFAULT NULL" },
  { column: "rule_id", mysql: "INT NULL", sqlite: "INTEGER DEFAULT NULL" },
  { column: "stays", mysql: "TINYINT(1) NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
];

let ready = false;
/** Whether there is a table: areas can be saved. */
export const areasReady = () => ready;

export async function ensureGatheringSchema(): Promise<boolean> {
  ready = false;
  try {
    const engine = sqlite() ? "sqlite" : "mysql";
    await query(GATHERING_AREAS_TABLE[engine]);
    for (const { column, ...type } of ADDED_COLUMNS) await addColumn(query, engine, "gathering_areas", column, type[engine]);
    ready = true;
  } catch (error) {
    log.warn(`[Gathering] The gathering_areas table could not be made, so nothing can be gathered: ${error}`);
  }
  return ready;
}

// What they give and ask for is their rule set's. The columns it was in before are only read to make those (activities/tables.ts).
const COLUMNS = ["map", "x", "y", "radius", "size", "item", "max_nodes", "respawn_min_s", "respawn_max_s", "enabled", "rule_id", "stays"] as const;

const rows = tableCache<any>("gathering_areas", async () => (ready ? ((await query(`SELECT id, ${COLUMNS.join(", ")} FROM gathering_areas`)) as any[]) || [] : []));

/** A row as the spawner holds it: numbers as numbers, keys always in this order (the spawner compares areas by it). */
const toArea = (row: any): GatherArea => ({
  id: Number(row.id),
  map: mapName(row.map),
  x: Number(row.x),
  y: Number(row.y),
  radius: Number(row.radius),
  size: Number(row.size) || DEFAULT_SIZE,
  item: String(row.item),
  rule_id: Number(row.rule_id) || 0,
  max_nodes: Number(row.max_nodes),
  respawn_min_s: Number(row.respawn_min_s),
  respawn_max_s: Number(row.respawn_max_s),
  enabled: Boolean(Number(row.enabled)),
  stays: Boolean(Number(row.stays)),
});

/** Reads them again: another game server saved one. */
export const forgetAreas = (): Promise<void> => rows.drop();

export async function allAreas(): Promise<GatherArea[]> {
  return ready ? (await rows.all()).map(toArea) : [];
}

/** Writes an area, a new one when `id` is null, and answers its id. */
export async function writeArea(id: number | null, area: Omit<GatherArea, "id">): Promise<number> {
  const values = COLUMNS.map((column) => (column === "enabled" || column === "stays" ? Number(area[column]) : area[column]));
  try {
    if (id !== null) {
      await query(`UPDATE gathering_areas SET ${COLUMNS.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`, [...values, id]);
      return id;
    }
    const result: any = await query(`INSERT INTO gathering_areas (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`, values);
    const made = Number(result?.lastInsertRowid ?? result?.insertId ?? 0);
    if (!made) throw new Error("the database gave no id");
    return made;
  } finally {
    await rows.drop();
  }
}

export async function removeArea(id: number): Promise<void> {
  try {
    await query("DELETE FROM gathering_areas WHERE id = ?", [id]);
  } finally {
    await rows.drop();
  }
}
