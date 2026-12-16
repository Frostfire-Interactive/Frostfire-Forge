import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// The crafting stations there are: rows made in the profession editor, each with its name, sprite and size. Run against a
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
const crafting = await import("../systems/crafting");
const kinds = await import("../systems/stationkinds");

beforeEach(async () => {
  db = new Database(":memory:");
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  await clearCaches();
});

describe("the stations there are", () => {
  test("those made, each with its picture and size", async () => {
    db.run("INSERT INTO crafting_stations (id, label, sprite, size) VALUES ('rune_altar', 'Rune Altar', 'altar', 96)");
    await kinds.forgetStationKinds();
    expect((await kinds.stationKinds()).map((k) => k.id)).toEqual(["alchemy_table", "anvil", "cooking_fire", "forge", "loom", "rune_altar", "workbench"]);
    expect(await kinds.stationKind("rune_altar")).toEqual({ id: "rune_altar", label: "Rune Altar", sprite: "altar", size: 96 });
    expect(await kinds.stationKind("oven")).toBeNull();
    expect(await kinds.stationLabel("forge")).toBe("Forge");
    expect(await kinds.stationLabel("oven")).toBe("oven");
  });

  test("a station's id is made from its name, apart from those there are", () => {
    expect(kinds.stationIdFrom("Rune Altar", [])).toBe("rune_altar");
    expect(kinds.stationIdFrom("Rune Altar", ["rune_altar"])).toBe("rune_altar_2");
    expect(kinds.stationIdFrom("  Old-Man's  Oven!", [])).toBe("old_man_s_oven");
    expect(kinds.stationIdFrom("\u0417\u0430\u0432\u043e\u0434", ["station"])).toBe("station_2");
    expect(kinds.stationIdFrom("x".repeat(64), []).length).toBe(32);
    expect(kinds.stationIdFrom("x".repeat(64), ["x".repeat(32)]).length).toBeLessThanOrEqual(32);
  });

  test("reading one from the editor: a name, a size in range, a sprite or none", () => {
    expect(kinds.readStationKind({ label: " Rune Altar ", sprite: "altar", size: 96 })).toEqual({ ok: true, kind: { label: "Rune Altar", sprite: "altar", size: 96 } });
    expect(kinds.readStationKind({ label: "Rune Altar", sprite: "", size: 16 })).toEqual({ ok: true, kind: { label: "Rune Altar", sprite: null, size: 16 } });
    expect(kinds.readStationKind({ label: " ", size: 32 })).toEqual({ ok: false, message: "A station needs a name." });
    for (const size of [15, 257, 20.5, "x"]) expect(kinds.readStationKind({ label: "A", size })).toEqual({ ok: false, message: "A station is 16 to 256 px." });
  });
});

describe("a station that is gone", () => {
  test("its recipe is still there for the editor, and its spots are skipped", async () => {
    db.run("INSERT INTO crafting_recipes (name, station, materials, result_item) VALUES ('Pie', 'oven', '[]', 'Pie')");
    db.run("INSERT INTO crafting_station_spots (map, spots) VALUES ('town', ?)", [JSON.stringify([{ x: 1, y: 2, station: "oven" }, { x: 3, y: 4, station: "forge" }])]);
    await crafting.forgetRecipes();
    await crafting.forgetStations();
    expect((await crafting.recipes()).map((r) => r.name)).toEqual(["Pie"]);
    expect(await crafting.stationsOn("town")).toEqual([{ x: 3, y: 4, station: "forge" }]);
    expect(await crafting.cannotUseStation({ location: { position: { x: 1, y: 2 } } }, [{ x: 1, y: 2, station: "oven" }], "oven")).toBe("That is not a crafting station.");
  });
});

describe("what a station is drawn with", () => {
  const icons = [{ name: "Anvil" }, { name: "wooden_staff" }];

  test("its own sprite, else the icon named after it", () => {
    expect(kinds.stationPicture({ id: "anvil", sprite: "kiln" }, icons)).toEqual({ from: "sprite", name: "kiln" });
    expect(kinds.stationPicture({ id: "anvil", sprite: null }, icons)).toEqual({ from: "icon", name: "Anvil" });
  });

  test("nothing when there is no such icon: the asset server answers any name, with a missing icon", () => {
    expect(kinds.stationPicture({ id: "forge", sprite: null }, icons)).toBeNull();
    const receiver = readFileSync(join(import.meta.dir, "../socket/receiver.ts"), "utf8");
    expect(receiver).toContain("stationPicture(kind, icons)");
  });
});
