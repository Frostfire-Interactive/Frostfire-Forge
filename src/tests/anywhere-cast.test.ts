import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// What is done anywhere: from the window's button to what is written of it, by the zone around the player or the usual rule set. In-memory SQLite, with the clock moved by hand.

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
const ore = (name: string) => ({ name, quality: "rare", type: "miscellaneous", description: "" }) as unknown as Item;
const assets = new Map<string, any>([["items", [item("Knife"), item("Pick"), ore("Letter"), ore("Seal")]]]);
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
const { BLANK, ORIGINALS } = await import("../systems/activities/model");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");
const tiles = await import("../systems/activities/tiles");
const { professionsView } = await import("../systems/professionsview");
const { startWait } = await import("../systems/activities/waits");
const { castAnywhere } = await import("../socket/bodycast");
const { handClock, scene } = await import("./line-helpers");

const WRITE = 1, FISH = 2;
const { name: _name, ...gathering } = ORIGINALS.gathering, original = { ...gathering, texts: BLANK.texts };
const bar = (over = {}) => ({ kind: "cast", text: "Writing", ms: 1000, still: true, animation: null, face: true, ...over });
const activity = (id: number, name: string, over = {}) =>
  db.run("INSERT OR REPLACE INTO activities (id, name, definition) VALUES (?, ?, ?)", [id, name, JSON.stringify({ ...original, where: "anywhere", verb: name.toLowerCase(), tool: "hand", steps: [bar()], usual: 11, ...over })]);
const rule = (id: number, item: string, over: Record<string, unknown> = {}) => {
  const row = { id, name: `${item} ${id}`, activity_id: WRITE, profession_id: 1, required_skill: 1, tools: '["Knife"]', gives: JSON.stringify([{ item, chance: 100, min: 1, max: 1, skill: 0 }]), xp: 0, ...over };
  db.run(`INSERT OR REPLACE INTO activity_rules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as any[]);
};
const holds = (item: string) => Number((db.query("SELECT SUM(quantity) AS n FROM inventory WHERE item = ?").get(item) as any).n);
const zone = (name: string, x: number, w: number, rules: number[]) => ({ name, bbox: { x, y: 0, w, h: 10 }, outline: [[[x, 0], [x + w, 0], [x + w, 10], [x, 10]]], rules });
// 40 by 10 tiles of 16 px, with no tile marked for anything
const map = (zones: object[] = []) => assets.set("maps", [{ name: "town.json", data: { width: 40, height: 10, tilewidth: 16, tileheight: 16, tilesets: [], layers: [], zones } }]);

// the first item given loads this: loaded here, so that the clock need not wait for it
await import("../systems/quests/objectives");

let clock: ReturnType<typeof handClock>, at: ReturnType<typeof scene>, written: any[];
const start = async (data: unknown = { activity: WRITE }) => {
  await clearCaches();
  castAnywhere({
    ...at.hooks, inCombat: () => false, look: async (item: string) => ({ item }), ask: () => { throw new Error("nothing to pick"); },
    written: async (_who: any, attempt: any) => void written.push(attempt.gives.map((one: any) => one.item)),
  }, at.player, data);
  await clock.settled();
};
const stand = (tile: number) => Object.assign(at.player, { location: { map: "town", position: { x: tile * 16, y: 40, direction: "left" } } });

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("CREATE TABLE stats (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, health INTEGER, max_health INTEGER, stamina INTEGER, max_stamina INTEGER, xp INTEGER, max_xp INTEGER, level INTEGER)");
  await ensureInventoryBoundColumn();
  await ensureCraftingSchema();
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  for (const [id, name] of [[1, "Writing"], [2, "Cooking"]]) db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (?, ?, ?, ?)", [id, name, JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)] as any[]);
  db.run("INSERT INTO stats (username, health, max_health, stamina, max_stamina, xp, max_xp, level) VALUES ('hero', 50, 100, 50, 100, 0, 100, 5)");
  db.run("INSERT INTO equipment (username, weapon) VALUES ('hero', 'Knife')");
  db.run("INSERT INTO inventory (username, item, equipped) VALUES ('hero', 'Knife', 1)");
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, 1, 1)");
  activity(WRITE, "Write");
  rule(11, "Letter");
  map();
  clock = handClock();
  at = scene(clock);
  stand(5);
  Object.assign(at.player, { equipment: { weapon: "Knife" } });
  written = [];
});

describe("what is done anywhere", () => {
  test("goes by the usual rule set, where no zone has one, and turns the player nowhere", async () => {
    await start();
    expect([at.seen, at.player.location.position.direction]).toEqual([[["bar", "Writing", 1000]], "left"]);
    await clock.pass(1000);
    expect([written, holds("Letter")]).toEqual([[["Letter"]], 1]);
  });

  test("in a zone with one goes by that of the smallest, with the usual one's tools when it names none", async () => {
    rule(12, "Seal", { tools: "[]" }), rule(13, "Seal", { tools: '["Pick"]' });
    map([zone("Vale", 0, 20, [13]), zone("Desk", 0, 10, [12])]);
    await start();
    await clock.pass(1000);
    expect(written).toEqual([["Seal"]]);
    stand(15);
    at.seen.length = 0;
    await start();
    expect(at.seen).toEqual([["say", original.texts.tool.replace("{tool}", "Pick").replace("{verb}", "write")]]);
  });

  test("with neither can't be done there yet", async () => {
    activity(WRITE, "Write", { usual: null });
    await start();
    expect(at.seen).toEqual([["say", "You can't write there yet."]]);
    // a rule set of another activity is none
    activity(WRITE, "Write", { usual: 21 }), activity(FISH, "Fish"), rule(21, "Seal", { activity_id: FISH });
    at.seen.length = 0;
    await start();
    expect(at.seen).toEqual([["say", "You can't write there yet."]]);
  });

  test("starts nothing for an activity done elsewhere, for none, and while they cast", async () => {
    activity(FISH, "Fish", { where: "tiles" });
    for (const data of [{ activity: FISH }, { activity: 99 }, {}, null, { activity: "1" }]) await start(data);
    at.player.casting = true;
    await start();
    expect([at.seen, written]).toEqual([[], []]);
  });

  test("a step breaks what is done standing still, and not what is done walking, however far they go", async () => {
    await start();
    at.player.location.position.x += 5;
    await clock.pass(1000);
    expect(written).toEqual([]);
    at.player.casting = false;
    activity(WRITE, "Write", { steps: [bar({ still: false })] });
    await start();
    at.player.location.position.x += 400;
    await clock.pass(1000);
    expect(written).toEqual([["Letter"]]);
  });

  test("a later step does not turn one who walked on back to where they began", async () => {
    activity(WRITE, "Write", { steps: [bar({ still: false }), bar({ still: false })] });
    await start();
    Object.assign(at.player.location.position, { x: at.player.location.position.x + 100, direction: "right" });
    at.player.moving = false;
    await clock.pass(1000);
    expect(at.player.location.position.direction).toBe("right");
  });
});

describe("the window lists it", () => {
  const practices = (profession: number, ids: number[]) => db.run("UPDATE professions SET activities = ? WHERE id = ?", [JSON.stringify(ids), profession]);
  const starts = async () => {
    await clearCaches();
    const view = await professionsView("hero");
    return { none: view.starts, of: Object.fromEntries(view.professions.map((one) => [one.name, one.starts])) };
  };

  test("under its profession, with the wait that is left", async () => {
    activity(FISH, "Fish", { where: "tiles" });
    rule(21, "Seal", { activity_id: FISH });
    practices(1, [WRITE, FISH, 77]);
    expect(await starts()).toEqual({ none: [], of: { Writing: [{ id: WRITE, name: "Write", wait: 0 }] } });
    // an activity of its own id: a wait is kept for the whole run
    activity(77, "Seal", { usual: 71 }), rule(71, "Seal", { activity_id: 77 });
    startWait("hero", 77, 60_000);
    const waiting = (await starts()).of.Writing!.find((one) => one.id === 77)!;
    expect(waiting.wait).toBeGreaterThan(59_000);
  });

  test("by itself when no profession has it, and not at all when the player lacks the one that has", async () => {
    expect(await starts()).toEqual({ none: [{ id: WRITE, name: "Write", wait: 0 }], of: { Writing: [] } });
    practices(2, [WRITE]);
    expect(await starts()).toEqual({ none: [], of: { Writing: [] } });
  });
});

test("the zones around a point are found where no tile is marked, smallest first", async () => {
  map([zone("Vale", 0, 20, [13]), zone("Desk", 0, 10, [12])]);
  await clearCaches();
  expect((await tiles.zonesUnder("town", 40, 40)).map((one) => one.name)).toEqual(["Desk", "Vale"]);
  for (const [x, y] of [[-1, 4], [Number.NaN, 4]] as const) expect(await tiles.zonesUnder("town", x, y)).toEqual([]);
  expect(await tiles.zonesUnder("nowhere", 4, 4)).toEqual([]);
});
