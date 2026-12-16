import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

// The tables of professions, stations and fishing grounds, and what becomes of recipes made before them.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const statement = db.query(sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO"));
  if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes };
};
mock.module("../controllers/sqldatabase", () => databaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { ensureCraftingSchema } = await import("../systems/crafting");

const rows = (sql: string) => db.query(sql).all() as any[];
const columns = (table: string) => rows(`PRAGMA table_info(${table})`).map((c) => c.name);

/** A database as the crafting system first made it, with two recipes. */
beforeEach(() => {
  db = new Database(":memory:");
  db.run("CREATE TABLE crafting_recipes (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, station TEXT NOT NULL, materials TEXT NOT NULL, result_item TEXT NOT NULL, result_quantity INTEGER NOT NULL DEFAULT 1, learned INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)");
  db.run("CREATE TABLE crafting_known (character_id INTEGER NOT NULL, recipe_id INTEGER NOT NULL, PRIMARY KEY (character_id, recipe_id))");
  db.run("CREATE TABLE npcs (id INTEGER PRIMARY KEY, map TEXT NOT NULL)");
  db.run(`INSERT INTO crafting_recipes (name, station, materials, result_item, learned) VALUES ('Steel', 'forge', '[{"item":"Iron","quantity":2}]', 'Steel', 1), ('Rope', 'loom', '[]', 'Rope', 0)`);
  db.run("INSERT INTO crafting_known (character_id, recipe_id) VALUES (7, 1)");
});

describe("the crafting tables", () => {
  test("recipes made before keep what they had, and say how they are learned", async () => {
    expect(await ensureCraftingSchema()).toBe(true);
    expect(rows("SELECT id, name, station, materials, learned_by, craft_ms, profession_id, required_skill, train_cost, colors, tools FROM crafting_recipes ORDER BY id")).toEqual([
      { id: 1, name: "Steel", station: "forge", materials: '[{"item":"Iron","quantity":2}]', learned_by: "item", craft_ms: 0, profession_id: null, required_skill: 0, train_cost: 0, colors: null, tools: null },
      { id: 2, name: "Rope", station: "loom", materials: "[]", learned_by: "known", craft_ms: 0, profession_id: null, required_skill: 0, train_cost: 0, colors: null, tools: null },
    ]);
    expect(rows("SELECT * FROM crafting_known")).toEqual([{ character_id: 7, recipe_id: 1 }]);
  });

  test("how a recipe is learned is worked out once: a later start keeps what the editor set", async () => {
    await ensureCraftingSchema();
    db.run("UPDATE crafting_recipes SET learned_by = 'trainer' WHERE id = 1");
    expect(await ensureCraftingSchema()).toBe(true);
    expect(rows("SELECT learned_by FROM crafting_recipes WHERE id = 1")).toEqual([{ learned_by: "trainer" }]);
  });

  test("no kind of station is made: the developer makes their own, and those made stay as they are", async () => {
    await ensureCraftingSchema();
    expect(rows("SELECT id FROM crafting_stations")).toEqual([]);
    db.run("INSERT INTO crafting_stations (id, label) VALUES ('kiln', 'Kiln')");
    await ensureCraftingSchema();
    expect(rows("SELECT id, label FROM crafting_stations")).toEqual([{ id: "kiln", label: "Kiln" }]);
  });

  test("npcs can train, and the new tables are there", async () => {
    await ensureCraftingSchema();
    expect(columns("npcs")).toEqual(["id", "map", "trainer_profession", "trainer_ranks"]);
    expect(columns("professions")).toEqual(["id", "name", "icon", "description", "kind", "start_skill", "ranks", "gains", "updated_at", "updated_by", "activities"]);
    expect(columns("character_professions")).toEqual(["character_id", "profession_id", "skill", "ranks_trained"]);
    expect(columns("fishing_grounds")).toEqual(["id", "name", "profession_id", "required_skill", "catches", "escape_chance", "escape_until", "colors", "updated_at", "updated_by"]);
  });

  test("a database with no npcs table yet is made all the same", async () => {
    db.run("DROP TABLE npcs");
    expect(await ensureCraftingSchema()).toBe(true);
  });
});
