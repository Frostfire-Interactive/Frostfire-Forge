import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// Crafting stations placed on the maps, as mailboxes are: where they stand, who is within reach, and what the client is
// told. Run against a real (in-memory) SQLite database.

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


beforeEach(async () => {
  db = new Database(":memory:");
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  await clearCaches();
  await crafting.forgetStations();
});

const place = (map: string, spots: unknown) => db.run("INSERT INTO crafting_station_spots (map, spots) VALUES (?, ?)", [map, JSON.stringify(spots)]);

describe("where stations stand", () => {
  test("a map's stations, as placed", async () => {
    place("town", [{ x: 100, y: 200, station: "forge" }, { x: 300, y: 40, station: "anvil" }]);
    expect(await crafting.stationsOn("town")).toEqual([{ x: 100, y: 200, station: "forge" }, { x: 300, y: 40, station: "anvil" }]);
    expect(await crafting.stationsOn("town.json")).toEqual([{ x: 100, y: 200, station: "forge" }, { x: 300, y: 40, station: "anvil" }]);
  });

  test("none on a map with none, and a spot that cannot be read is left out", async () => {
    place("town", [{ x: 100, y: 200, station: "oven" }, { x: "a", y: 1, station: "forge" }, { x: 5, y: 6, station: "loom" }]);
    expect(await crafting.stationsOn("town")).toEqual([{ x: 5, y: 6, station: "loom" }]);
    expect(await crafting.stationsOn("elsewhere")).toEqual([]);
  });
});

describe("who may use a station", () => {
  const stations = [{ x: 100, y: 100, station: "forge" as const }];
  const who = (x: number, y: number, over: Record<string, any> = {}) => ({ username: "hero", location: { map: "town", position: { x, y } }, ...over });

  test("one within reach of a station of that kind", async () => {
    expect(await crafting.cannotUseStation(who(110, 100), stations, "forge")).toBeNull();
  });

  test("too far, or no station of that kind there", async () => {
    expect(await crafting.cannotUseStation(who(900, 100), stations, "forge")).toBe("You are too far from a Forge.");
    expect(await crafting.cannotUseStation(who(110, 100), stations, "anvil")).toBe("You are too far from an Anvil.");
  });

  test("not while dead, nor for a kind of station there is not", async () => {
    expect(await crafting.cannotUseStation(who(110, 100, { isDead: true }), stations, "forge")).toBe("You cannot craft while dead.");
    expect(await crafting.cannotUseStation(who(110, 100), stations, "oven")).toBe("That is not a crafting station.");
  });
});

describe("what the client is told", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const source = (file: string) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\r\n/g, "\n");

  test("the stations of the map, where the mailboxes are sent", () => {
    const receiver = source("../socket/receiver.ts");
    expect(receiver).toContain("await sendMailboxes(wt, name);\n    await sendCraftStations(wt, name);");
    expect(source("../socket/types.ts")).toContain('CRAFT_STATIONS: "CRAFT_STATIONS"');
  });

  test("how near a station and a trainer have to be: the client offers and closes by the settings", () => {
    expect(source("../socket/receiver.ts")).toContain("packetManager.craftStations({ map, stations: await stationsOn(map), kinds, range: stationRange() })");
    expect(source("../socket/handlers/professions.ts")).toContain("range: trainerRange(),");
  });

  test("opening a station and crafting are handled, each checking the player is there", () => {
    const handlers = source("../socket/handlers/crafting.ts");
    expect(handlers).toContain('new Set(["CRAFT_OPEN", "CRAFT_MAKE", "CRAFT_STOP"])');
    expect(handlers).toContain("await cannotUseStation(currentPlayer");
    // making one asks at the start and the end of its cast (socket/craftcast.ts)
    expect(source("../socket/receiver.ts")).toContain("return cannotUseStation(who, await stationsOn(who.location?.map), station, { texts, verb });");
    expect(source("../socket/handlers/index.ts")).toContain('import * as crafting from "./crafting";');
  });
});
