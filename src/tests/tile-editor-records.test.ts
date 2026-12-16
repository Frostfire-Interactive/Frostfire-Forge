import { afterAll, beforeEach, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule, standInFor } from "./setup";

// The map editor's Activities tab: what it is told, and what it saves. Run against a real (in-memory) SQLite database.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO").replace(/\bON DUPLICATE KEY UPDATE\b/i, "ON CONFLICT DO UPDATE SET");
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
    item("Trout", { type: "material" }),
    item("Bluefin", { type: "material" }),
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

await standInFor("../socket/authentication_pool", () => ({ refreshAuthItems: async () => {} }));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const crafting = await import("../systems/crafting");
const store = await import("../systems/activities/store");
const tiles = await import("../systems/activities/tiles");
const { tileEditorData, saveTileMarks } = await import("../systems/editors/tilerecords");

const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");

const FISHING = 2, CRAFTING = 3;
beforeEach(async () => {
  db = new Database(":memory:");
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  expect(await store.ensureActivitySchema()).toBe(true);
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Angling', ?, ?)", [JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  const rule = "INSERT INTO activity_rules (id, name, activity_id, profession_id, required_skill, tools, gives) VALUES (?, ?, ?, ?, 0, ?, ?)";
  const give = (item: string, chance: number, min = 1, max = 1) => ({ item, chance, min, max, skill: 0 });
  db.run(rule, [1, "Lake", FISHING, 1, '["Iron Sword"]', JSON.stringify([give("Trout", 60), give("Bluefin", 40, 2, 3)])]);
  db.run(rule, [2, "Iron", 1, null, "[]", JSON.stringify([give("Iron Ore", 100, 2, 2)])]);
  await clearCaches();
  await tiles.refreshTiles();
});
const change = (over: object = {}) => ({ tileset: "water", ids: [3, 4], activity: FISHING, mark: { rule: 1, zones: true }, ...over });

test("it is told the marks, and what can be picked for them, in words", async () => {
  expect(await saveTileMarks({ changes: [change()] })).toEqual({ ok: true, tiles: 2 });
  expect(await tileEditorData()).toEqual({
    marks: [{ tileset: "water", id: 3, activity: FISHING, rule: 1, zones: true }, { tileset: "water", id: 4, activity: FISHING, rule: 1, zones: true }],
    activities: [{ id: FISHING, name: "Fishing", where: "tiles" }],
    rules: [{ id: 1, name: "Lake", activity: FISHING, profession: "Angling", gives: "Trout 60 %, 2 to 3 Bluefin 40 %", tools: "Iron Sword" }],
    grounds: {},
  });
});

test("what is done anywhere is there for zones to pick, and no tile takes it", async () => {
  const { ORIGINALS } = await import("../systems/activities/model");
  db.run("INSERT INTO activities (id, name, definition) VALUES (9, 'Write', ?), (10, 'Skin', ?)", ["anywhere", "creatures"].map((where) => JSON.stringify({ ...ORIGINALS.gathering, where })));
  db.run("INSERT INTO activity_rules (id, name, activity_id, required_skill, tools, gives) VALUES (3, 'Letters', 9, 0, '[]', '[]'), (4, 'Hides', 10, 0, '[]', '[]')");
  await clearCaches();
  const data = await tileEditorData();
  expect(data.activities).toEqual([{ id: FISHING, name: "Fishing", where: "tiles" }, { id: 9, name: "Write", where: "anywhere" }]);
  expect(data.rules.map((one) => one.name)).toEqual(["Lake", "Letters"]);
  for (const [activity, rule] of [[9, 3], [10, 4]]) expect(await saveTileMarks({ changes: [change({ activity, mark: { rule, zones: true } })] })).toMatchObject({ ok: false });
});

test("a save that is not right changes nothing", async () => {
  for (const over of [{ activity: CRAFTING }, { activity: 99 }, { mark: { rule: 2, zones: true } }, { mark: { rule: 9, zones: true } }, { ids: [1_000_000] }, { tileset: "" }]) {
    expect(await saveTileMarks({ changes: [change(), change(over)] }), JSON.stringify(over)).toMatchObject({ ok: false, message: expect.any(String) });
  }
  expect(tiles.allMarks()).toEqual({});
});

test("it is for those who may save a map, and every player online is sent the tiles after a save", async () => {
  const { readFileSync } = await import("node:fs");
  expect(["server.admin", "server.*", "tools.profession_editor", "tools.*"].filter((permission) => tiles.mayMark([permission]))).toEqual(["server.admin", "server.*"]);
  const source = readFileSync(new URL("../socket/handlers/editors.ts", import.meta.url), "utf8");
  const body = source.slice(source.indexOf('case "TILE_ACTIVITY_LIST":'));
  const asked = body.indexOf("tiles.mayMark("), saved = body.indexOf("saveTileMarks("), told = body.indexOf('tileDataChanged({ kind: "activities" })');
  expect(asked).toBeGreaterThan(0);
  // the map editor asks whenever it opens: one who may not is only told so when they save
  expect(body.slice(asked, saved)).toContain('if (type === "TILE_ACTIVITY_SAVE") sendPacket(wt, packetManager.notify(');
  expect(saved).toBeGreaterThan(asked);
  expect(told).toBeGreaterThan(saved);
});
