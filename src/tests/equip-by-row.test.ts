import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// With a row per copy of worn equipment, equipping, unequipping, deleting and moving act on one copy, named by its
// row. Equipping a copy of an item that binds when equipped binds that copy. Run against a real (in-memory) SQLite database.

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
const { default: inventory, ensureInventoryBoundColumn } = await import("../systems/inventory");
const { default: equipment } = await import("../systems/equipment");

const rowsOf = (username: string) =>
  db.query("SELECT id, item, equipped, slot, bound FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
const ids = (username: string, name: string) => rowsOf(username).filter((row) => row.item === name).map((row) => row.id as number);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL, ring_1 TEXT DEFAULT NULL, ring_2 TEXT DEFAULT NULL)");
  db.run("INSERT INTO equipment (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  await clearCaches();
});

describe("equipping one copy", () => {
  test("the copy named by its row is equipped, and no other", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 2 });
    const [, second] = ids("hero", "Iron Sword");
    expect(await equipment.equipItem("hero", "weapon", "Iron Sword", second)).toBe(true);
    expect(rowsOf("hero").map((row) => [row.id, row.equipped])).toEqual([[second - 1, 0], [second, 1]]);
  });

  test("with no row named, the first copy not equipped is", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 2 });
    await equipment.equipItem("hero", "weapon", "Iron Sword");
    expect(rowsOf("hero").map((row) => row.equipped)).toEqual([1, 0]);
  });

  test("a copy of an item that binds when equipped is bound by it, and stays bound off", async () => {
    await inventory.add("hero", { name: "Ward Ring", quantity: 2 });
    const [first] = ids("hero", "Ward Ring");
    await equipment.equipItem("hero", "ring_1", "Ward Ring", first);
    expect(rowsOf("hero").map((row) => [row.equipped, row.bound])).toEqual([[1, 1], [0, 0]]);
    await equipment.unEquipItem("hero", "ring_1", "Ward Ring", first);
    expect(rowsOf("hero").map((row) => [row.equipped, row.bound])).toEqual([[0, 1], [0, 0]]);
  });

  test("a plain item is not bound by being equipped", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 1 });
    await equipment.equipItem("hero", "weapon", "Iron Sword");
    expect(rowsOf("hero")[0].bound).toBe(0);
  });
});

describe("unequipping one copy", () => {
  test("into a slot, the copy named goes there", async () => {
    await inventory.add("hero", { name: "Ward Ring", quantity: 2 });
    const [first, second] = ids("hero", "Ward Ring");
    await equipment.equipItem("hero", "ring_1", "Ward Ring", first);
    await equipment.equipItem("hero", "ring_2", "Ward Ring", second);
    await equipment.unEquipItem("hero", "ring_2", "Ward Ring", second);
    await inventory.setUnequippedSlot("hero", "Ward Ring", 7, 0, second);
    expect(rowsOf("hero").map((row) => [row.equipped, row.slot])).toEqual([[1, null], [0, 7]]);
  });
});

describe("deleting one copy", () => {
  test("only the row named goes", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 3 });
    const [, second] = ids("hero", "Iron Sword");
    await inventory.delete("hero", { name: "Iron Sword", quantity: 0 }, second);
    expect(ids("hero", "Iron Sword")).toEqual([second - 1, second + 1]);
  });

  test("with no row named, one copy goes, not all of them", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 3 });
    await inventory.delete("hero", { name: "Iron Sword", quantity: 0 });
    expect(ids("hero", "Iron Sword").length).toBe(2);
  });
});

describe("moving copies between slots", () => {
  test("two copies of one item keep a slot each", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 2 });
    const [first, second] = ids("hero", "Iron Sword");
    await inventory.saveSlots("hero", [{ item: "Iron Sword", slot: 3, bag_slot: 0, id: first }, { item: "Iron Sword", slot: 9, bag_slot: 0, id: second }]);
    expect(rowsOf("hero").map((row) => row.slot)).toEqual([3, 9]);
    expect((await inventory.get("hero")).map((row: any) => row.slot)).toEqual([3, 9]);
  });
});

describe("what the client is told", () => {
  test("the login list and the handlers name a copy by its row", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const source = (file: string) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\r\n/g, "\n");
    expect(source("../socket/authentication.ts")).toContain('"SELECT id, item, quantity, equipped, slot, bag_slot, bound FROM inventory WHERE character_id = ?"');
    const handlers = source("../socket/handlers/items.ts");
    expect(handlers).toContain("await equipment.equipItem(currentPlayer.username, slot, item, foundEquipment?.id);");
    expect(handlers).toContain("await equipment.unEquipItem(currentPlayer.username, slot, equippedItemName, wornCopy?.id);");
    expect(handlers).toContain("await inventory.delete(currentPlayer.username, { name: invItem.name, quantity: 0 }, invItem.id);");
    expect(handlers).toContain("...(Number.isInteger(s.id) ? { id: s.id } : {}),");
  });
});
