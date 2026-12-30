import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { databaseModule, standInFor } from "./setup";

// Rows the mocked database returns for loot_table_items, and what was written.
let tableItems: any[] = [];
let written: any[][] = [];
/** How many pieces of gear the table promises, as its row has it. */
let gearMin: number | undefined;

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, params: any[] = []) => {
    if (sql.startsWith("SELECT * FROM loot_tables")) return [{ id: 1, name: "Wolf drops", created_at: null, gear_min: gearMin }];
    if (sql.startsWith("SELECT * FROM loot_table_items")) return tableItems;
    if (sql.startsWith("INSERT INTO loot_table_items") || sql.startsWith("UPDATE loot_table_items")) written.push(params);
    return [];
  },
}));
mock.module("../services/assetCache", () => ({
  // The quest definitions call onChange as they load: a file loaded later is handed this stand-in (mock.module outlives its file).
  default: { get: async () => [{ name: "Wolf Pelt", quality: "common", icon: "pelt" }, { name: "Iron Helm", type: "equipment", equipment_slot: "helmet" }, { name: "Iron Boots", type: "equipment", equipment_slot: "boots" }, { name: "Big Bag", type: "equipment", equipment_slot: "bag", bag_slots: 8 }], onChange: () => () => {} },
}));
await standInFor("../modules/spriteSheetManager", () => ({ getIconUrl: (name: string | null) => (name ? `icon:${name}` : null) }));

const { clearCaches } = await import("../services/datacache");
const { default: lootTable, normalizeDropChance } = await import("../systems/lootTable");

const row = (drop_chance: unknown) => ({ id: 1, loot_table_id: 1, item_name: "Wolf Pelt", min_quantity: 1, max_quantity: 1, drop_chance, quality: "common" });

// Each test gives the database other rows: the tables held of the last one are forgotten.
beforeEach(clearCaches);

afterEach(() => {
  tableItems = [];
  written = [];
  gearMin = undefined;
  mock.restore();
});

describe("drop chance", () => {
  test("0 stays 0; only a missing value means 100", () => {
    expect(normalizeDropChance(0)).toBe(0);
    expect(normalizeDropChance("0.00")).toBe(0);
    expect(normalizeDropChance(25.5)).toBe(25.5);
    expect(normalizeDropChance("50.00")).toBe(50);
    expect(normalizeDropChance(undefined)).toBe(100);
    expect(normalizeDropChance(null)).toBe(100);
    expect(normalizeDropChance("")).toBe(100);
    expect(normalizeDropChance("abc")).toBe(100);
    expect(normalizeDropChance(250)).toBe(100);
    expect(normalizeDropChance(-5)).toBe(0);
  });

  test("a 0% drop is stored as 0 on add and update", async () => {
    await lootTable.addItem(1, "Wolf Pelt", 1, 1, 0, "common");
    await lootTable.updateItem(7, 1, 2, 0, "common");
    expect(written[0][4]).toBe(0);
    expect(written[1][2]).toBe(0);
  });

  test("a 0% drop never rolls, even on the luckiest roll", async () => {
    tableItems = [row("0.00")];
    const random = spyOn(Math, "random").mockReturnValue(0);
    expect(await lootTable.roll(1)).toEqual([]);
    random.mockRestore();
  });

  test("100% always drops and a missing chance counts as 100%", async () => {
    tableItems = [row("100.00"), row(null)];
    const random = spyOn(Math, "random").mockReturnValue(0.999);
    expect((await lootTable.roll(1)).length).toBe(2);
    random.mockRestore();
  });
});

describe("the gear a table promises", () => {
  const item = (item_name: string, drop_chance: number) => ({ ...row(drop_chance), item_name });
  const names = async () => (await lootTable.roll(1)).map((r) => r.itemName);

  test("a roll whose chances gave none still holds one, drawn by how likely each is", async () => {
    gearMin = 1;
    tableItems = [item("Wolf Pelt", 100), item("Big Bag", 50), item("Iron Helm", 10), item("Iron Boots", 30)];
    const random = spyOn(Math, "random").mockReturnValue(0.999);
    expect(await names()).toEqual(["Wolf Pelt", "Iron Boots"]);
    // Every chance missed, then the draw: the helm has the first quarter of it.
    let calls = 0;
    random.mockImplementation(() => (++calls <= 5 ? 0.999 : 0.1));
    expect(await names()).toEqual(["Wolf Pelt", "Iron Helm"]);
  });

  test("gear that dropped by its own chance counts, and nothing is added to it", async () => {
    gearMin = 1;
    tableItems = [item("Iron Helm", 100), item("Iron Boots", 1)];
    spyOn(Math, "random").mockReturnValue(0.999);
    expect(await names()).toEqual(["Iron Helm"]);
  });

  test("no piece comes twice, one that never drops stays out, and a table with too little gives what it has", async () => {
    gearMin = 3;
    tableItems = [item("Iron Helm", 5), item("Iron Boots", 0), item("Wolf Pelt", 1)];
    spyOn(Math, "random").mockReturnValue(0.999);
    expect(await names()).toEqual(["Iron Helm"]);
  });

  test("a table that promises none rolls its chances alone", async () => {
    tableItems = [item("Iron Helm", 5)];
    spyOn(Math, "random").mockReturnValue(0.999);
    expect(await names()).toEqual([]);
  });
});

describe("the gear a boss of a dungeon drops", () => {
  const item = (item_name: string, drop_chance: number) => ({ ...row(drop_chance), item_name });

  test("exactly as many pieces as asked for, only gear, a likelier piece more often", async () => {
    gearMin = 1;
    tableItems = [item("Wolf Pelt", 100), item("Big Bag", 50), item("Iron Helm", 10), item("Iron Boots", 30)];
    const drawn = await lootTable.drawGear(1, 5);
    expect(drawn).toHaveLength(5);
    const many = (await lootTable.drawGear(1, 4000)).map((r) => r.itemName);
    expect(new Set(many)).toEqual(new Set(["Iron Helm", "Iron Boots"]));
    expect(many.filter((name) => name === "Iron Boots").length / many.length).toBeCloseTo(0.75, 1);
  });

  test("none from a table without gear, and none when none is asked for", async () => {
    tableItems = [item("Wolf Pelt", 100), item("Iron Helm", 0)];
    expect(await lootTable.drawGear(1, 5)).toEqual([]);
    tableItems = [item("Iron Helm", 10)];
    await clearCaches();
    expect(await lootTable.drawGear(1, 0)).toEqual([]);
  });
});

describe("rolled icons", () => {
  test("a rolled item has the item's own icon, as the bags show it", async () => {
    tableItems = [row(null)];
    expect((await lootTable.roll(1))[0].iconUrl).toBe("icon:pelt");
    const inline = await lootTable.roll(undefined, [{ itemName: "wolf pelt", minQuantity: 1, maxQuantity: 1, dropChance: 100, quality: "common" } as any]);
    expect(inline[0].iconUrl).toBe("icon:pelt");
  });
});
