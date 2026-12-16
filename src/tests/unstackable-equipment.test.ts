import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// Equipment no longer stacks: each copy is its own row of the inventory, so one copy can be bound to its owner while
// another is not. Materials, potions and bags stack as before. Run against a real (in-memory) SQLite database.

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
const { default: inventory, splitEquipmentStacks, ensureInventoryBoundColumn } = await import("../systems/inventory");
const { readGift } = await import("../systems/trades");
const { atomically } = await import("../services/batch");

const rowsOf = (username: string) =>
  db.query("SELECT item, quantity, equipped, slot, bound FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
const gift = (name: string, quantity: number) => ({ items: [{ name, quantity }] });
const tradeRules = { most: 8, holder: "A trade", verb: "traded" };

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL)");
  db.run("CREATE TABLE currency (username TEXT NOT NULL PRIMARY KEY, copper INTEGER NOT NULL DEFAULT 0, silver INTEGER NOT NULL DEFAULT 0, gold INTEGER NOT NULL DEFAULT 0)");
  await ensureInventoryBoundColumn();
  await clearCaches();
});

describe("adding items", () => {
  test("each copy of a piece of equipment is its own row", async () => {
    await inventory.add("hero", { name: "Iron Sword", quantity: 3 });
    expect(rowsOf("hero")).toEqual([0, 1, 2].map(() => ({ item: "Iron Sword", quantity: 1, equipped: 0, slot: null, bound: 0 })));
  });

  test("materials and bags still stack", async () => {
    await inventory.add("hero", { name: "Iron Ore", quantity: 3 });
    await inventory.add("hero", { name: "Iron Ore", quantity: 2 });
    await inventory.add("hero", { name: "Small Pouch", quantity: 2 });
    expect(rowsOf("hero").map((row) => [row.item, row.quantity])).toEqual([["Iron Ore", 5], ["Small Pouch", 2]]);
  });

  test("a soulbound piece is bound as it is had; one bound when equipped is not yet", async () => {
    await inventory.add("hero", { name: "Oath Blade", quantity: 1 });
    await inventory.add("hero", { name: "Ward Ring", quantity: 1 });
    expect(rowsOf("hero").map((row) => [row.item, row.bound])).toEqual([["Oath Blade", 1], ["Ward Ring", 0]]);
  });

  test("in a batch, the same", async () => {
    await atomically(["hero"], async (batch) => {
      await inventory.add("hero", { name: "Iron Sword", quantity: 2 }, batch);
      await inventory.add("hero", { name: "Iron Ore", quantity: 2 }, batch);
    });
    expect(rowsOf("hero").map((row) => [row.item, row.quantity])).toEqual([["Iron Sword", 1], ["Iron Sword", 1], ["Iron Ore", 2]]);
  });

  test("the rows read carry their id and whether they are bound", async () => {
    await inventory.add("hero", { name: "Oath Blade", quantity: 1 });
    const [blade] = await inventory.get("hero");
    expect(blade).toMatchObject({ name: "Oath Blade", bound: 1 });
    expect(typeof blade.id).toBe("number");
  });
});

describe("taking items away", () => {
  test("unequipped, unbound copies go first, then bound ones, the equipped one last", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, equipped, bound) VALUES ('hero', 'Iron Sword', 1, 1, 1), ('hero', 'Iron Sword', 1, 0, 1), ('hero', 'Iron Sword', 1, 0, 0)");
    await inventory.remove("hero", { name: "Iron Sword", quantity: 1 });
    expect(rowsOf("hero").map((row) => [row.equipped, row.bound])).toEqual([[1, 1], [0, 1]]);
    await inventory.remove("hero", { name: "Iron Sword", quantity: 1 });
    expect(rowsOf("hero").map((row) => [row.equipped, row.bound])).toEqual([[1, 1]]);
  });

  test("in a batch, the same, and what is held counts every copy", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, equipped, bound) VALUES ('hero', 'Iron Sword', 1, 1, 0), ('hero', 'Iron Sword', 1, 0, 1), ('hero', 'Iron Sword', 1, 0, 0)");
    await atomically(["hero"], async (batch) => {
      expect(await inventory.heldIn(batch, "hero", "Iron Sword")).toEqual({ quantity: 3, equipped: true, giveable: 1, unequipped: 2 });
      await inventory.remove("hero", { name: "Iron Sword", quantity: 2 }, batch);
    });
    expect(rowsOf("hero").map((row) => [row.equipped, row.bound])).toEqual([[1, 0]]);
  });
});

describe("splitting the stacks made before", () => {
  test("a stack of five becomes five rows: the equipped one keeps its slot, none lost", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, equipped, slot, bag_slot) VALUES ('hero', 'Iron Sword', 5, 1, 4, 0), ('hero', 'Iron Ore', 7, 0, 5, 0)");
    expect(await splitEquipmentStacks()).toBe(1);
    const swords = rowsOf("hero").filter((row) => row.item === "Iron Sword");
    expect(swords.length).toBe(5);
    expect(swords.reduce((sum, row) => sum + row.quantity, 0)).toBe(5);
    expect(swords.filter((row) => row.equipped === 1)).toEqual([{ item: "Iron Sword", quantity: 1, equipped: 1, slot: 4, bound: 0 }]);
    expect(swords.filter((row) => row.slot !== null).length).toBe(1);
    expect(rowsOf("hero").find((row) => row.item === "Iron Ore")?.quantity).toBe(7);
  });

  test("a second run changes nothing", async () => {
    db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', 'Iron Sword', 3)");
    await splitEquipmentStacks();
    expect(await splitEquipmentStacks()).toBe(0);
    expect(rowsOf("hero").length).toBe(3);
  });
});

describe("giving equipment away", () => {
  test("a bound copy cannot be part of it", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, bound) VALUES ('hero', 'Iron Sword', 1, 1), ('hero', 'Iron Sword', 1, 0)");
    expect(await readGift("hero", gift("Iron Sword", 2), tradeRules)).toBe("Iron Sword is soulbound and cannot be traded.");
  });

  test("the unbound copies can", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, bound) VALUES ('hero', 'Iron Sword', 1, 1), ('hero', 'Iron Sword', 1, 0), ('hero', 'Iron Sword', 1, 0)");
    expect(await readGift("hero", gift("Iron Sword", 2), tradeRules)).toEqual({ items: [{ name: "Iron Sword", quantity: 2 }], coins: { copper: 0, silver: 0, gold: 0 } });
  });

  test("the equipped copy is in use", async () => {
    db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES ('hero', 'Iron Sword', 1, 1), ('hero', 'Iron Sword', 1, 0)");
    expect(await readGift("hero", gift("Iron Sword", 2), tradeRules)).toBe("Only 1 Iron Sword can be traded: the rest is in use.");
  });
});
