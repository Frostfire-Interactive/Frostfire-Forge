import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// Crafting: recipes, which a character knows, and making an item from its materials, all or nothing. Run against a
// real (in-memory) SQLite database.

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
const { listener } = await import("../modules/event_bus");
const { Events } = await import("../systems/events");

const holds = (username: string) => {
  const rows = db.query("SELECT item, quantity FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
  const counted: Record<string, number> = {};
  for (const row of rows) counted[row.item] = (counted[row.item] ?? 0) + row.quantity;
  return counted;
};
const recipe = (over: Record<string, any> = {}) => ({
  name: "Iron Bar", station: "forge", materials: [{ item: "Iron Ore", quantity: 2 }, { item: "Coal", quantity: 1 }],
  result_item: "Iron Bar", result_quantity: 1, profession_id: null, required_skill: 0, learned_by: "known", train_cost: 0, colors: null, tools: [], craft_ms: 0, xp: 0, xp_gray: true, ...over,
});
async function saved(over: Record<string, any> = {}): Promise<number> {
  const read = await crafting.readRecipe(recipe(over));
  if (!read.ok) throw new Error(read.message);
  return (await crafting.storeRecipe(null, read.recipe, "maker"))!;
}
const give = (item: string, quantity: number, over = "") =>
  db.run(`INSERT INTO inventory (username, item, quantity${over ? ", equipped" : ""}) VALUES ('hero', ?, ?${over ? ", 1" : ""})`, [item, quantity]);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("INSERT INTO bags (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  await clearCaches();
  await crafting.forgetRecipes();
});

describe("reading a recipe from the editor", () => {
  test("a good one is kept as given", async () => {
    expect(await crafting.readRecipe(recipe())).toEqual({ ok: true, recipe: { ...recipe(), activity_id: null } as any });
  });

  test("one to eight materials", async () => {
    expect(await crafting.readRecipe(recipe({ materials: [] }))).toEqual({ ok: false, message: "A recipe needs 1 to 8 materials." });
    const nine = Array.from({ length: 9 }, () => ({ item: "Coal", quantity: 1 }));
    expect(await crafting.readRecipe(recipe({ materials: nine }))).toEqual({ ok: false, message: "A recipe needs 1 to 8 materials." });
  });

  test("items that exist, a station there is, amounts in range", async () => {
    expect(await crafting.readRecipe(recipe({ materials: [{ item: "Moon Dust", quantity: 1 }] }))).toEqual({ ok: false, message: "There is no item named Moon Dust." });
    expect(await crafting.readRecipe(recipe({ result_item: "Moon Dust" }))).toEqual({ ok: false, message: "There is no item named Moon Dust." });
    expect(await crafting.readRecipe(recipe({ station: "oven" }))).toEqual({ ok: false, message: "That is not a crafting station." });
    expect(await crafting.readRecipe(recipe({ materials: [{ item: "Coal", quantity: 1000 }] }))).toEqual({ ok: false, message: "Each material is 1 to 999." });
    expect(await crafting.readRecipe(recipe({ result_quantity: 0 }))).toEqual({ ok: false, message: "A recipe makes 1 to 999." });
    expect(await crafting.readRecipe(recipe({ name: " " }))).toEqual({ ok: false, message: "A recipe needs a name." });
  });

  test("a material named twice is refused", async () => {
    expect(await crafting.readRecipe(recipe({ materials: [{ item: "Coal", quantity: 1 }, { item: "coal", quantity: 2 }] }))).toEqual({ ok: false, message: "Coal is in the recipe twice." });
  });
});

describe("crafting", () => {
  test("takes the materials and gives the item, in one transaction", async () => {
    const id = await saved();
    give("Iron Ore", 5);
    give("Coal", 2);
    expect(await crafting.craft("hero", id, 2, "forge")).toEqual({ ok: true, made: 2, item: "Iron Bar", skill: null, xp: null });
    expect(holds("hero")).toEqual({ "Iron Ore": 1, "Iron Bar": 2 });
  });

  test("tells listeners what was made", async () => {
    const id = await saved();
    give("Iron Ore", 2);
    give("Coal", 1);
    const heard: any[] = [];
    const hear = (event: any) => heard.push(event);
    listener.on(Events.ITEM_CRAFTED, hear);
    try {
      await crafting.craft("hero", id, 1, "forge");
    } finally {
      listener.off(Events.ITEM_CRAFTED, hear);
    }
    expect(heard).toEqual([{ username: "hero", recipe: "Iron Bar", item: "Iron Bar", quantity: 1, profession: null }]);
  });

  test("refuses, changing nothing: unknown recipe, wrong station, too few materials, a count out of range", async () => {
    const id = await saved();
    give("Iron Ore", 3);
    give("Coal", 1);
    expect(await crafting.craft("hero", 999, 1, "forge")).toEqual({ ok: false, message: "That recipe does not exist." });
    expect(await crafting.craft("hero", id, 1, "anvil")).toEqual({ ok: false, message: "That is made at a Forge." });
    expect(await crafting.craft("hero", id, 2, "forge")).toEqual({ ok: false, message: "You do not have enough Iron Ore." });
    expect(await crafting.craft("hero", id, 0, "forge")).toEqual({ ok: false, message: "That is not an amount." });
    expect(await crafting.craft("hero", id, 101, "forge")).toEqual({ ok: false, message: "That is not an amount." });
    expect(holds("hero")).toEqual({ "Iron Ore": 3, "Coal": 1 });
  });

  test("a recipe to be learned is refused until it is", async () => {
    const id = await saved({ learned_by: "item" });
    give("Iron Ore", 2);
    give("Coal", 1);
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "You do not know that recipe." });
    expect(holds("hero")).toEqual({ "Iron Ore": 2, "Coal": 1 });
  });

  test("full bags are refused before anything is taken", async () => {
    const id = await saved();
    give("Iron Ore", 2);
    give("Coal", 1);
    for (let i = 0; i < 23; i++) give("Iron Sword", 1);
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "Your bags are full." });
    expect(holds("hero")["Iron Ore"]).toBe(2);
    expect(holds("hero")["Iron Bar"]).toBeUndefined();
  });

  test("worn equipment as a material: the copy worn is never used up", async () => {
    const id = await saved({ name: "Melted Sword", materials: [{ item: "Iron Sword", quantity: 1 }] });
    give("Iron Sword", 1, "equipped");
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "You do not have enough Iron Sword." });
    expect(holds("hero")["Iron Sword"]).toBe(1);
  });

  test("two crafts at once with materials for one: one is made", async () => {
    const id = await saved();
    give("Iron Ore", 2);
    give("Coal", 1);
    const answers = await Promise.all([crafting.craft("hero", id, 1, "forge"), crafting.craft("hero", id, 1, "forge")]);
    expect(answers.filter((answer) => answer.ok).length).toBe(1);
    expect(holds("hero")).toEqual({ "Iron Bar": 1 });
  });
});

describe("what a station offers", () => {
  test("the recipes known for that station, with what is held of each material", async () => {
    await saved();
    await saved({ name: "Steel", station: "forge", learned_by: "item" });
    await saved({ name: "Bar at an anvil", station: "anvil" });
    give("Iron Ore", 3);
    const offered = await crafting.recipesAt("hero", "forge");
    expect(offered.map((r) => [r.name, r.have, r.canMake])).toEqual([["Iron Bar", [3, 0], false]]);
  });
});
