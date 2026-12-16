// The tables of crafting, professions, crafting stations and fishing grounds, as systems/crafting.ts makes them at
// startup and the setup scripts make them. No imports: the setup scripts load it.
export type Engine = "mysql" | "sqlite";
export type Ask = (sql: string, values?: any[]) => Promise<any>;

export const CRAFTING_TABLES: Record<Engine, string[]> = {
  mysql: [
    "CREATE TABLE IF NOT EXISTS crafting_recipes (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL UNIQUE, station VARCHAR(32) NOT NULL, materials TEXT NOT NULL, result_item VARCHAR(255) NOT NULL, result_quantity INT NOT NULL DEFAULT 1, learned INT NOT NULL DEFAULT 0, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS crafting_known (character_id INT NOT NULL, recipe_id INT NOT NULL, PRIMARY KEY (character_id, recipe_id))",
    "CREATE TABLE IF NOT EXISTS crafting_station_spots (map VARCHAR(191) NOT NULL PRIMARY KEY, spots MEDIUMTEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS professions (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL UNIQUE, icon VARCHAR(255) DEFAULT NULL, description TEXT NULL, kind VARCHAR(16) NOT NULL DEFAULT 'primary', start_skill INT NOT NULL DEFAULT 1, ranks TEXT NOT NULL, gains TEXT NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS character_professions (character_id INT NOT NULL, profession_id INT NOT NULL, skill INT NOT NULL DEFAULT 1, ranks_trained INT NOT NULL DEFAULT 1, PRIMARY KEY (character_id, profession_id))",
    "CREATE TABLE IF NOT EXISTS crafting_stations (id VARCHAR(32) NOT NULL PRIMARY KEY, label VARCHAR(64) NOT NULL, sprite VARCHAR(255) DEFAULT NULL, size INT NOT NULL DEFAULT 32, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS fishing_grounds (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL UNIQUE, profession_id INT NOT NULL, required_skill INT NOT NULL DEFAULT 0, catches TEXT NOT NULL, escape_chance DOUBLE NOT NULL DEFAULT 0, escape_until INT NOT NULL DEFAULT 0, colors TEXT NULL, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
  ],
  sqlite: [
    "CREATE TABLE IF NOT EXISTS crafting_recipes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, station TEXT NOT NULL, materials TEXT NOT NULL, result_item TEXT NOT NULL, result_quantity INTEGER NOT NULL DEFAULT 1, learned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS crafting_known (character_id INTEGER NOT NULL, recipe_id INTEGER NOT NULL, PRIMARY KEY (character_id, recipe_id))",
    "CREATE TABLE IF NOT EXISTS crafting_station_spots (map TEXT NOT NULL PRIMARY KEY, spots TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS professions (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, icon TEXT DEFAULT NULL, description TEXT DEFAULT NULL, kind TEXT NOT NULL DEFAULT 'primary', start_skill INTEGER NOT NULL DEFAULT 1, ranks TEXT NOT NULL, gains TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS character_professions (character_id INTEGER NOT NULL, profession_id INTEGER NOT NULL, skill INTEGER NOT NULL DEFAULT 1, ranks_trained INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (character_id, profession_id))",
    "CREATE TABLE IF NOT EXISTS crafting_stations (id TEXT NOT NULL PRIMARY KEY, label TEXT NOT NULL, sprite TEXT DEFAULT NULL, size INTEGER NOT NULL DEFAULT 32, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS fishing_grounds (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, profession_id INTEGER NOT NULL, required_skill INTEGER NOT NULL DEFAULT 0, catches TEXT NOT NULL, escape_chance REAL NOT NULL DEFAULT 0, escape_until INTEGER NOT NULL DEFAULT 0, colors TEXT DEFAULT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
  ],
};

/** Columns added to tables there before professions were. `learned` is no longer read: `learned_by` says it. */
export const CRAFTING_COLUMNS: ReadonlyArray<{ table: string; column: string; mysql: string; sqlite: string }> = [
  { table: "crafting_recipes", column: "profession_id", mysql: "INT NULL", sqlite: "INTEGER DEFAULT NULL" },
  { table: "crafting_recipes", column: "required_skill", mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
  { table: "crafting_recipes", column: "train_cost", mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
  { table: "crafting_recipes", column: "colors", mysql: "TEXT NULL", sqlite: "TEXT DEFAULT NULL" },
  { table: "crafting_recipes", column: "tools", mysql: "TEXT NULL", sqlite: "TEXT DEFAULT NULL" },
  { table: "crafting_recipes", column: "craft_ms", mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
  { table: "crafting_recipes", column: "learned_by", mysql: "VARCHAR(16) NOT NULL DEFAULT 'known'", sqlite: "TEXT NOT NULL DEFAULT 'known'" },
  // The activity it is made by (activities/tables.ts gives those before it that of crafting).
  // 0: from before recipes named one, and given crafting by makeActivityTables. Null: saved with none.
  { table: "crafting_recipes", column: "activity_id", mysql: "INT NULL DEFAULT 0", sqlite: "INTEGER DEFAULT 0" },
  { table: "crafting_recipes", column: "xp", mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" },
  { table: "crafting_recipes", column: "xp_gray", mysql: "TINYINT(1) NOT NULL DEFAULT 1", sqlite: "INTEGER NOT NULL DEFAULT 1" },
  // The ids of its activities, as JSON. Not filled in until activities/tables.ts has.
  { table: "professions", column: "activities", mysql: "TEXT NULL", sqlite: "TEXT DEFAULT NULL" },
  { table: "npcs", column: "trainer_profession", mysql: "INT NULL", sqlite: "INTEGER DEFAULT NULL" },
  { table: "npcs", column: "trainer_ranks", mysql: "INT NULL", sqlite: "INTEGER DEFAULT NULL" },
];

export async function hasTable(ask: Ask, engine: Engine, table: string): Promise<boolean> {
  const found = engine === "sqlite"
    ? await ask("SELECT COUNT(*) AS count FROM sqlite_master WHERE type = 'table' AND name = ?", [table])
    : await ask("SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?", [table]);
  return Number(found?.[0]?.count) > 0;
}

async function hasColumn(ask: Ask, engine: Engine, table: string, column: string): Promise<boolean> {
  if (engine === "sqlite") {
    const found = await ask("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?", [table]);
    return new RegExp(`\\b${column}\\b`).test(String(found?.[0]?.sql || ""));
  }
  const found = await ask("SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?", [table, column]);
  return Number(found?.[0]?.count) > 0;
}

/** Adds a column unless it is there. True when this call added it. */
export async function addColumn(ask: Ask, engine: Engine, table: string, column: string, type: string): Promise<boolean> {
  if (await hasColumn(ask, engine, table, column)) return false;
  try {
    await ask(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
    return true;
  } catch (error) {
    // another realm starting at the same moment may have added it first
    if (!(await hasColumn(ask, engine, table, column))) throw error;
    return false;
  }
}

/** Makes every table and column, and fills them from what a database made before them has. Again changes nothing.
 * No kind of station is put in: the developer makes their own in the profession editor. */
export async function makeCraftingTables(ask: Ask, engine: Engine): Promise<void> {
  for (const sql of CRAFTING_TABLES[engine]) await ask(sql);
  for (const { table, column, ...type } of CRAFTING_COLUMNS) {
    // the setup scripts make the npcs table after these, with its columns
    if (table === "npcs" && !(await hasTable(ask, engine, "npcs"))) continue;
    const added = await addColumn(ask, engine, table, column, type[engine]);
    if (added && column === "learned_by") await ask("UPDATE crafting_recipes SET learned_by = 'item' WHERE learned = 1");
  }
}
