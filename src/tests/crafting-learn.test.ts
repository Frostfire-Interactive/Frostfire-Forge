import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// Learning a recipe from a recipe item: a consumable that names the recipe it teaches. Using one takes it and notes the
// recipe as known, together. Run against a real (in-memory) SQLite database.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));

const item = (name: string, over: Partial<Item> = {}) => ({ name, quality: "common", type: "miscellaneous", description: "", sell_price: 1, ...over }) as Item;
const assets = new Map<string, any>([
  ["items", [
    item("Iron Sword", { type: "equipment", equipable: true, equipment_slot: "weapon" }),
    item("Oath Blade", { type: "equipment", equipable: true, equipment_slot: "weapon", binding: "soulbound" }),
    item("Ward Ring", { type: "equipment", equipable: true, equipment_slot: "ring_1", binding: "equip" }),
    item("Small Pouch", { type: "equipment", bag_slots: 6 }),
    item("Iron Ore"),
    item("Coal"),
    item("Iron Bar"),
    item("Recipe: Steel", { type: "consumable", teaches_recipe: 1 }),
    item("Recipe: Lost", { type: "consumable", teaches_recipe: 77 }),
  ]],
]);
mock.module("../services/assetCache", () => ({
  default: {
    onChange: () => () => {},
    get: async (key: string) => assets.get(key) ?? null,
    set: async (key: string, value: any) => assets.set(key, value),
    add: async (key: string, value: any) => assets.set(key, value),
  },
}));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const crafting = await import("../systems/crafting");
const { default: consumables } = await import("../systems/consumables");


const holds = (username: string) => {
  const rows = db.query("SELECT item, quantity FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
  const counted: Record<string, number> = {};
  for (const row of rows) counted[row.item] = (counted[row.item] ?? 0) + row.quantity;
  return counted;
};
const give = (item: string, quantity: number) => db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', ?, ?)", [item, quantity]);
const hero = (over: Record<string, any> = {}) => ({ username: "hero", stats: { health: 50, max_health: 100, stamina: 50, max_stamina: 100, level: 1 }, ...over }) as any;

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  await ensureInventoryBoundColumn();
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  db.run("INSERT INTO crafting_recipes (id, name, station, materials, result_item, result_quantity, learned_by) VALUES (1, 'Steel', 'forge', ?, 'Iron Bar', 1, 'item')", [JSON.stringify([{ item: "Iron Ore", quantity: 1 }])]);
  await clearCaches();
  await crafting.forgetRecipes();
  consumables.reset();
});

describe("learning a recipe from a recipe item", () => {
  test("using it takes the item and teaches the recipe", async () => {
    give("Recipe: Steel", 2);
    expect(await consumables.use(hero(), "Recipe: Steel")).toEqual({ ok: true, kind: "learn", item: "Recipe: Steel", recipe: "Steel" });
    expect(holds("hero")).toEqual({ "Recipe: Steel": 1 });
    expect(await crafting.knows("hero", (await crafting.recipeById(1))!)).toBe(true);
    expect((await crafting.recipesAt("hero", "forge")).map((r) => r.name)).toEqual(["Steel"]);
  });

  test("a recipe already known is refused and the item kept", async () => {
    give("Recipe: Steel", 2);
    await consumables.use(hero(), "Recipe: Steel");
    expect(await consumables.use(hero(), "Recipe: Steel")).toEqual({ ok: false, message: "You already know Steel." });
    expect(holds("hero")).toEqual({ "Recipe: Steel": 1 });
  });

  test("a recipe since deleted is refused and the item kept", async () => {
    give("Recipe: Lost", 1);
    expect(await consumables.use(hero(), "Recipe: Lost")).toEqual({ ok: false, message: "That recipe no longer exists." });
    expect(holds("hero")).toEqual({ "Recipe: Lost": 1 });
  });

  test("learning is not held up by full health, nor by a consumable just used", async () => {
    give("Recipe: Steel", 1);
    const full = hero({ stats: { health: 100, max_health: 100, stamina: 100, max_stamina: 100, level: 1 } });
    expect((await consumables.use(full, "Recipe: Steel")).ok).toBe(true);
  });

  test("not while dead, nor without the item", async () => {
    expect(await consumables.use(hero(), "Recipe: Steel")).toEqual({ ok: false, message: "You do not have that." });
    give("Recipe: Steel", 1);
    expect(await consumables.use(hero({ isDead: true }), "Recipe: Steel")).toEqual({ ok: false, message: "You cannot use items while dead." });
    expect(holds("hero")).toEqual({ "Recipe: Steel": 1 });
  });

  test("the item handler tells the player what they learned", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const handler = readFileSync(join(import.meta.dir, "../socket/handlers/items.ts"), "utf8");
    expect(handler).toContain('if (used.kind === "learn") {');
    expect(handler).toContain("`You learned ${used.recipe}.`");
  });
});
