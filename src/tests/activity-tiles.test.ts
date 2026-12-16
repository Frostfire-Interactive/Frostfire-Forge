import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// Tiles marked for activities: what is under a point, which rule set applies there, which activity a click means, and
// what the map editor may save. In-memory SQLite.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));
const item = (name: string) => ({ name, quality: "common", type: "equipment", equipable: true, equipment_slot: "weapon", description: "" }) as unknown as Item;
const assets = new Map<string, any>([["items", [item("Pickaxe"), item("Chisel"), item("Steel Rod")]]]);
mock.module("../services/assetCache", () => ({
  default: { onChange: () => () => {}, get: async (key: string) => assets.get(key) ?? null, set: async () => {}, add: async () => {} },
}));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const { ensureCraftingSchema } = await import("../systems/crafting");
const { ORIGINALS } = await import("../systems/activities/model");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");
const tiles = await import("../systems/activities/tiles");

const MINE = 1, CARVE = 2, FISH = 3, SMELT = 4;
const { name: _name, ...onTiles } = ORIGINALS.fishing;
const activity = (id: number, name: string, over = {}) => db.run("INSERT INTO activities (id, name, definition) VALUES (?, ?, ?)", [id, name, JSON.stringify({ ...onTiles, verb: name.toLowerCase(), ...over })]);
const rule = (id: number, name: string, activity_id: number, tools: string[] = [], profession_id: number | null = null) =>
  db.run("INSERT INTO activity_rules (id, name, activity_id, profession_id, required_skill, tools, gives) VALUES (?, ?, ?, ?, 0, ?, '[]')", [id, name, activity_id, profession_id, JSON.stringify(tools)]);
const mark = (tile: number, activity_id: number, rule_id: number | null, zones = 1) => db.run("INSERT INTO activity_tiles VALUES ('rocks', ?, ?, ?, ?)", [tile, activity_id, rule_id, zones]);
const square = (x: number, size: number) => [[x, 0], [x + size, 0], [x + size, 1], [x, 1]];
const zone = (name: string, x: number, size: number, over = {}) => ({ name, bbox: { x, y: 0, w: size, h: 1 }, outline: [square(x, size)], ...over });
const map = (zones: object[] = [], layers: Array<{ name: string; tile: number }> = [{ name: "Ground", tile: 4 }]) => assets.set("maps", [{
  name: "cave.json",
  data: {
    width: 40, height: 1, tilewidth: 16, tileheight: 16, tilesets: [{ firstgid: 1, image: "img/Rocks.png" }], zones,
    layers: layers.map(({ name, tile }) => ({ type: "tilelayer", name, width: 40, height: 1, data: Array(40).fill(tile) })),
  },
}]);
const at = async (tile: number) => {
  await clearCaches();
  await tiles.refreshTiles();
  return (await tiles.offersAt("cave", tile * 16 + 4, 4)).map((offer) => [offer.activity.name, offer.rule?.name ?? null, offer.rule?.tools ?? null]);
};
const wield = (name: string | null) => db.run("UPDATE equipment SET weapon = ?", [name]);
const hero = { id: "1", username: "hero", stats: { level: 5 } };

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("INSERT INTO equipment (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  await ensureCraftingSchema();
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  db.run("CREATE TABLE IF NOT EXISTS fishing_grounds (id INTEGER PRIMARY KEY)");
  db.run("ALTER TABLE fishing_grounds ADD COLUMN rule_id INTEGER");
  db.run("INSERT INTO fishing_grounds (id, name, profession_id, catches, rule_id) VALUES (9, 'Old Lake', 1, '[]', 31)");
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Mining', ?, ?)", [JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  activity(MINE, "Mine"), activity(CARVE, "Carve"), activity(FISH, "Fish"), activity(SMELT, "Smelt", { where: "station" });
  rule(11, "Copper", MINE, ["Pickaxe"]), rule(12, "Iron", MINE, ["Chisel", "Pickaxe"]), rule(13, "Any ore", MINE), rule(21, "Statue", CARVE, ["Chisel"]);
  rule(31, "Lake", FISH), rule(32, "Creek", FISH, ["Steel Rod"]);
  map();
});

describe("what applies at a tile", () => {
  test("its own rule set, and in a zone with one of that activity the zone's, when zones can override", async () => {
    mark(3, MINE, 11);
    map([zone("Vale", 0, 10, { rules: [12] }), zone("Grove", 20, 10, { rules: [21] })]);
    expect(await at(5)).toEqual([["Mine", "Iron", ["Chisel", "Pickaxe"]]]);
    expect(await at(15)).toEqual([["Mine", "Copper", ["Pickaxe"]]]);
    expect(await at(25)).toEqual([["Mine", "Copper", ["Pickaxe"]]]);
  });

  test("its own everywhere when zones cannot", async () => {
    mark(3, MINE, 11, 0);
    map([zone("Vale", 0, 10, { rules: [12] })]);
    expect(await at(5)).toEqual([["Mine", "Copper", ["Pickaxe"]]]);
  });

  test("the smallest zone that has one decides, not one without", async () => {
    mark(3, MINE, 11);
    map([zone("Vale", 0, 30, { rules: [12] }), zone("Camp", 0, 5), zone("Pit", 10, 5, { rules: [13, 21] })]);
    expect((await at(2))[0]![1]).toBe("Iron");
    expect((await at(12))[0]![1]).toBe("Any ore");
  });

  test("a zone's that names no tools takes those of the tile", async () => {
    mark(3, MINE, 11);
    map([zone("Pit", 0, 10, { rules: [13] })]);
    expect(await at(5)).toEqual([["Mine", "Any ore", ["Pickaxe"]]]);
  });

  test("a tile with no rule set works only in a zone with one", async () => {
    mark(3, MINE, null);
    map([zone("Pit", 0, 10, { rules: [12] })]);
    expect(await at(5)).toEqual([["Mine", "Iron", ["Chisel", "Pickaxe"]]]);
    expect(await at(15)).toEqual([["Mine", null, null]]);
  });

  test("a zone saved before it could have rule sets goes by what its fishing ground became", async () => {
    mark(3, FISH, 32);
    map([zone("Lake", 0, 10, { fishing: 9 }), zone("Gone", 20, 10, { fishing: 10 })]);
    expect(await at(5)).toEqual([["Fish", "Lake", ["Steel Rod"]]]);
    expect(await at(25)).toEqual([["Fish", "Creek", ["Steel Rod"]]]);
  });

  test("a rule set or activity that is gone, or is not done on tiles, is none", async () => {
    mark(3, MINE, 99), mark(3, SMELT, null), mark(3, 77, 11);
    expect(await at(5)).toEqual([["Mine", null, null]]);
  });
});

describe("which tile is under a point", () => {
  test("for each activity the topmost one marked for it, past collision and tiles that are not", async () => {
    mark(3, MINE, 11), mark(3, FISH, 32), mark(4, MINE, 12);
    map([], [{ name: "Ground", tile: 4 }, { name: "Rocks", tile: 5 }, { name: "Leaves", tile: 9 }, { name: "Collision", tile: 4 }]);
    expect(await at(5)).toEqual([["Fish", "Creek", ["Steel Rod"]], ["Mine", "Iron", ["Chisel", "Pickaxe"]]]);
  });

  const marks = { rocks: { "3": [{ activity: MINE, rule: 11, zones: true }], "4": [{ activity: MINE, rule: 12, zones: true }] } };
  const tilesets = [{ firstgid: 1, image: "rocks.png" }, { firstgid: 100, image: "sand.png" }];

  test("flipped tiles are read as the tile, and groups are opened", () => {
    const layer = (data: number[]) => ({ type: "tilelayer", name: "Ground", width: 1, height: 1, data });
    expect(tiles.marksInMap({ width: 1, height: 1, tilesets, layers: [{ type: "group", layers: [layer([0x80000004])] }] }, 3, 3, marks)).toEqual(marks.rocks["3"]);
    expect(tiles.marksInMap({ width: 1, height: 1, tilesets, layers: [layer([103])] }, 3, 3, marks)).toEqual([]);
    expect(tiles.marksInMap({ width: 1, height: 1, tilesets, layers: [layer([4])] }, 20, 3, marks)).toEqual([]);
  });

  test("in a world's chunk the highest zIndex wins", () => {
    const chunk = { width: 1, height: 1, layers: [{ name: "Top", zIndex: 5, data: [5] }, { name: "Ground", zIndex: 0, data: [4] }] };
    expect(tiles.marksInChunk(chunk, 0, 0, tilesets, marks)).toEqual(marks.rocks["4"]);
    expect(tiles.marksInChunk(chunk, 1, 0, tilesets, marks)).toEqual([]);
  });
});

describe("which activity a click means", () => {
  const meant = async () => {
    await clearCaches();
    await tiles.refreshTiles();
    const answer = await tiles.choose(hero, await tiles.offersAt("cave", 8, 8));
    return "ask" in answer ? answer.ask.map((offer) => offer.activity.name) : answer.offer.activity.name;
  };

  test("the one whose tool is in the hand", async () => {
    mark(3, MINE, 11), mark(3, CARVE, 21);
    wield("Pickaxe");
    expect(await meant()).toBe("Mine");
    wield("Chisel");
    expect(await meant()).toBe("Carve");
    wield(null);
    expect(await meant()).toBe("Carve");
  });

  test("of two the tool is good for, the one they may do, and with both it is asked", async () => {
    mark(3, MINE, 12), mark(3, CARVE, 21);
    wield("Chisel");
    expect(await meant()).toEqual(["Carve", "Mine"]);
    db.run("UPDATE activity_rules SET profession_id = 1 WHERE id = 21");
    expect(await meant()).toBe("Mine");
    db.run("UPDATE activity_rules SET profession_id = 1 WHERE id = 12");
    expect(await meant()).toBe("Carve");
  });

  test("not one with nothing to do there, when there is another", async () => {
    mark(3, CARVE, null), mark(3, MINE, 11);
    expect(await meant()).toBe("Mine");
  });
});

test("players are sent which tiles are for what, and nothing of what they give", async () => {
  mark(3, MINE, 11), mark(3, FISH, 32), mark(8, SMELT, null);
  await clearCaches();
  await tiles.refreshTiles();
  expect(await tiles.publicTiles()).toEqual({
    tilesets: { rocks: { "3": [MINE, FISH] } },
    activities: { [MINE]: { name: "Mine", verb: "mine", reach: 256, line: true }, [CARVE]: { name: "Carve", verb: "carve", reach: 256, line: true }, [FISH]: { name: "Fish", verb: "fish", reach: 256, line: true } },
  });
});

describe("what the map editor saves", () => {
  const known = {
    activities: [{ id: MINE, name: "Mine", builtin: null, ...onTiles }, { id: SMELT, name: "Smelt", builtin: null, ...onTiles, where: "station" as const }],
    rules: [{ id: 11, activity_id: MINE }, { id: 21, activity_id: CARVE }],
  };
  const change = { tileset: " Rocks ", ids: [4, 3, 4], activity: MINE, mark: { rule: 11, zones: false } };
  const read = (over: object) => tiles.readMarks({ changes: [{ ...change, ...over }] }, known);

  test("is made tidy", () => {
    expect(read({})).toEqual({ changes: [{ tileset: "rocks", ids: [3, 4], activity: MINE, mark: { rule: 11, zones: false } }] });
    expect(read({ mark: null })).toMatchObject({ changes: [{ mark: null }] });
    expect(read({ mark: { rule: null, zones: true } })).toMatchObject({ changes: [{ mark: { rule: null, zones: true } }] });
  });

  test("is refused whole when one thing is wrong", () => {
    for (const over of [
      { tileset: "../x" }, { ids: [] }, { ids: [-1] }, { ids: [1.5] }, { activity: 99 }, { activity: SMELT }, { mark: { rule: 21, zones: true } }, { mark: { rule: 99, zones: true } }, { mark: { rule: null, zones: false } },
    ]) expect(read(over)).toHaveProperty("error");
    expect(tiles.readMarks({ changes: [change, { ...change, activity: 99 }] }, known)).toHaveProperty("error");
    expect(tiles.readMarks({ changes: Array(65).fill(change) }, known)).toHaveProperty("error");
    expect(tiles.readMarks({}, known)).toHaveProperty("error");
  });

  test("marks tiles for one activity and leaves the others' marks", async () => {
    mark(3, FISH, 32);
    await tiles.saveMarks([{ tileset: "rocks", ids: [3, 4], activity: MINE, mark: { rule: 11, zones: false } }]);
    expect(tiles.allMarks()).toEqual({ rocks: { "3": [{ activity: FISH, rule: 32, zones: true }, { activity: MINE, rule: 11, zones: false }], "4": [{ activity: MINE, rule: 11, zones: false }] } });
    await tiles.saveMarks([{ tileset: "rocks", ids: [3], activity: FISH, mark: null }, { tileset: "rocks", ids: [4], activity: MINE, mark: { rule: null, zones: true } }]);
    expect(tiles.allMarks()).toEqual({ rocks: { "3": [{ activity: MINE, rule: 11, zones: false }], "4": [{ activity: MINE, rule: null, zones: true }] } });
  });
});
