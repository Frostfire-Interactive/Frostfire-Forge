import { afterAll, afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import type { Activity } from "../systems/activities/model";
import type { RuleSet } from "../systems/activities/rulesets";
import { openGrid, playing } from "./gathering-helpers";
import { characterDatabaseModule } from "./setup";

// Gathering by an activity and a rule set: what they ask for, what they bring, and what is said. Run through the engine side
// of gathering (startGather, finishGather) against a real (in-memory) SQLite database.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));
// Generated at server start and gitignored, so CI has no copy on disk.
mock.module("../config/settings.json", () => ({ default: { creatures: {} }, creatures: {} }));
const assets = new Map<string, any>([["items", ["Pebbles", "Gem", "Bait"].map((name) => ({ name, quality: "common", type: "material", description: "", sell_price: 1 })).concat([
  { name: "Pick", quality: "common", type: "equipment", description: "", sell_price: 1, equipable: true, equipment_slot: "weapon" } as any,
])]]);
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

const { ghosts } = await import("../cluster/ghosts");
const { linkCalls } = await import("../cluster/linkcalls");
const { clearCaches } = await import("../services/datacache");
const crafting = await import("../systems/crafting");
const { default: creatures } = await import("../systems/creatures");
const gathering = await import("../systems/gathering");
const { ensureGatheringSchema } = await import("../systems/gathering/areas");
const { ensureActivitySchema, forgetActivities } = await import("../systems/activities/store");
const { default: equipment } = await import("../systems/equipment");
const { default: log } = await import("../modules/logger");
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const { default: layerManager } = await import("../services/layermanager");
const { default: playerCache } = await import("../services/playermanager");
const professions = await import("../systems/professions");
const { DEFAULT_GAINS } = await import("../systems/skillrules");

const RANKS = [{ name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0 }];
const area = { id: 1, map: "main", x: 500, y: 500, radius: 64, size: 32, item: "Pebbles", rule_id: 1, max_nodes: 1, respawn_min_s: 10, respawn_max_s: 20, enabled: true, stays: false };
const give = (item: string, over = {}) => ({ item, chance: 100, min: 1, max: 1, skill: 0, ...over });

const restores: Array<() => void> = [];
const spy = (target: any, key: string, impl: (...args: any[]) => any) => {
  const made = spyOn(target, key).mockImplementation(impl as any);
  restores.push(() => made.mockRestore());
};
afterEach(() => {
  gathering.spawner.setAreas([], 0);
  gathering.plays.clear();
  for (const restore of restores.splice(0).reverse()) restore();
});

/** The one node of the area, gathered by Pebbles at 10 Gathering but for `rule` and `activity`, with the player beside it. */
function node(rule: Partial<RuleSet> = {}, activity: Partial<Activity> = {}, away = 10) {
  gathering.plays.set(1, playing({ profession_id: 1, required_skill: 10, gives: [give("Pebbles")], ...rule }, activity));
  gathering.spawner.setAreas([area], 0);
  gathering.spawner.setLayers(new Map([["main", ["L1"]]]), 0);
  gathering.spawner.tick(0);
  const made = gathering.spawner.nodesOn("main", "L1")[0]!;
  const player = { id: "7", username: "hero", stats: { level: 5 }, location: { map: "main", position: { x: made.x + away, y: made.y } } };
  spy(playerCache, "get", (id: string) => (id === "7" ? player : undefined));
  return made;
}
const skilled = async (skill: number) => {
  db.run("DELETE FROM character_professions");
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, ?, 1)", [skill]);
  await clearCaches();
};
const hold = async (item: string, quantity: number, equipped = 0) => {
  db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES ('hero', ?, ?, ?)", [item, quantity, equipped]);
  await clearCaches();
};
const held = (item: string) => db.query("SELECT quantity FROM inventory WHERE item = ?").all(item).reduce((sum: number, row: any) => sum + row.quantity, 0);
const start = (id: number) => gathering.startGather("7", id);
/** Starts and, `during` the cast, finishes. */
async function gather(id: number, during: () => unknown = () => {}): Promise<any> {
  const started = await start(id);
  if (!started.ok) return started;
  await during();
  return gathering.finishGather("7", started);
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("INSERT INTO bags (username) VALUES ('hero')");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  await ensureInventoryBoundColumn();
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  db.run("INSERT INTO professions (id, name, icon, kind, ranks, gains) VALUES (1, 'Gathering', 'pebbles', 'secondary', ?, ?)", [JSON.stringify(RANKS), JSON.stringify(DEFAULT_GAINS)]);
  await clearCaches();
  spy(creatures.navGrids, "get", () => openGrid());
  spy(layerManager, "getPlayerLayer", () => "L1");
  spy(layerManager, "countInBlock", () => 1);
});

describe("starting a gather", () => {
  test("asks for the profession of the rule set, then for its skill", async () => {
    const { id } = node();
    expect(await start(id)).toMatchObject({ ok: false, message: "You need Gathering to gather that." });
    await skilled(9);
    expect(await start(id)).toMatchObject({ ok: false, message: "Your Gathering must be 10 to gather that." });
    await skilled(10);
    expect((await start(id)).ok).toBe(true);
  });

  test("a rule set with no profession, or one that is gone, asks for nothing", async () => {
    expect((await start(node({ profession_id: null, required_skill: 0 }).id)).ok).toBe(true);
    expect((await start(node({ profession_id: 99 }).id)).ok).toBe(true);
  });

  test("the reach is the activity's, and what is said is in its words", async () => {
    await skilled(10);
    const texts = { ...playing().activity.texts, far: "Step up to {verb}." };
    expect((await start(node({}, { reach: 200, verb: "mine", texts }, 150).id)).ok).toBe(true);
    expect(await start(node({}, { reach: 140, verb: "mine", texts }, 150).id)).toEqual({ ok: false, reason: "far", message: "Step up to mine." });
  });

  test("a node of an area with no rule set is not gathered", async () => {
    const { id } = node();
    gathering.plays.clear();
    expect(await start(id)).toMatchObject({ ok: false, reason: "failed" });
  });
});

describe("finishing a gather", () => {
  test("gives the item and raises the skill, and says what it is now", async () => {
    await skilled(10);
    expect(await gather(node().id)).toMatchObject({ ok: true, written: { skill: { profession: "Gathering", skill: 11 } }, messages: [] });
    expect(held("Pebbles")).toBe(1);
    expect(await professions.skillIn("hero", 1)).toBe(11);
  });

  test("the rule set's own skill gain goes before the profession's", async () => {
    await skilled(10);
    const colors = { ...DEFAULT_GAINS, orange: { after: 0, chance: 100, points: 5 } };
    expect(await gather(node({ colors }).id)).toMatchObject({ written: { skill: { skill: 15 } } });
  });

  test("a gather far past the skill needed teaches nothing", async () => {
    await skilled(60);
    expect(await gather(node().id)).toMatchObject({ ok: true, written: { skill: null } });
    expect(await professions.skillIn("hero", 1)).toBe(60);
  });

  test("a profession given up during the cast: nothing is given and the node stays", async () => {
    await skilled(10);
    const made = node();
    const given = await gather(made.id, async () => { db.run("DELETE FROM character_professions"); await clearCaches(); });
    expect(given).toEqual({ ok: false, reason: null, message: "You need Gathering to gather that." });
    expect(held("Pebbles")).toBe(0);
    expect(gathering.spawner.get(made.id)).toBeDefined();
  });

  test("two items, each by its own chance, both go in the bags, and the message names them", async () => {
    await skilled(10);
    const texts = { success: { message: "You {verb} {item}.", tool_chance: 0, wait: 0 } };
    const given = await gather(node({ pick: "each", gives: [give("Pebbles", { min: 2, max: 2 }), give("Gem")] }, texts).id);
    expect(given).toMatchObject({ ok: true, attempt: { gives: [{ item: "Pebbles", quantity: 2 }, { item: "Gem", quantity: 1 }] }, messages: ["You gather 2 Pebbles, Gem."] });
    expect([held("Pebbles"), held("Gem")]).toEqual([2, 1]);
  });

  test("bags that fill during the cast: nothing is given and the node stays", async () => {
    await skilled(10);
    const made = node();
    spy(log, "error", () => {});
    const full = async () => {
      for (let i = 0; i < 40; i++) db.run("INSERT INTO inventory (username, item) VALUES ('hero', ?)", [`Thing ${i}`]);
      await clearCaches();
    };
    expect(await gather(made.id, full)).toMatchObject({ ok: false, message: "Your bags are full." });
    expect(gathering.spawner.get(made.id)).toBeDefined();
  });

  test("a tool in the hand is needed at the start and again at the end", async () => {
    await skilled(10);
    let weapon: string | null = null;
    spy(equipment, "list", async () => ({ weapon }));
    const made = node({ tools: ["Pick"] }, { tool: "hand" });
    const needs = "You need Pick to gather that.";
    expect(await start(made.id)).toMatchObject({ ok: false, message: needs });
    weapon = "Pick";
    expect(await gather(made.id, () => { weapon = null; })).toMatchObject({ ok: false, message: needs });
    expect(gathering.spawner.get(made.id)).toBeDefined();
    expect(held("Pebbles")).toBe(0);
  });

  test("an item it uses up that is traded away during the cast: refused, and the node stays", async () => {
    await skilled(10);
    await hold("Bait", 1);
    const made = node({}, { uses: [{ item: "Bait", quantity: 1 }] });
    const gone = await gather(made.id, async () => { db.run("DELETE FROM inventory"); await clearCaches(); });
    expect(gone).toMatchObject({ ok: false, message: "You need Bait to gather that." });
    expect(gathering.spawner.get(made.id)).toBeDefined();
  });

  test("a try that fails leaves the node, takes what it uses and says so", async () => {
    await skilled(10);
    await hold("Bait", 3);
    const made = node({ fail_chance: 100, fail_until: 300 }, { uses: [{ item: "Bait", quantity: 2 }], failure: { message: "The {verb}ing went wrong.", tool_chance: 0, wait: 0 } });
    expect(await gather(made.id)).toMatchObject({ ok: true, attempt: { failed: true }, messages: ["The gathering went wrong."] });
    expect(gathering.spawner.get(made.id)).toBeDefined();
    expect([held("Bait"), held("Pebbles")]).toEqual([1, 0]);
    expect(await professions.skillIn("hero", 1)).toBe(10);
  });

  test("a try that finds nothing uses up the node, and says so", async () => {
    await skilled(10);
    const made = node({ pick: "each", gives: [give("Pebbles", { chance: 0.01 })] });
    spy(Math, "random", () => 0.5);
    expect(await gather(made.id)).toMatchObject({ ok: true, messages: ["You found nothing."] });
    expect(gathering.spawner.get(made.id)).toBeUndefined();
  });
});

describe("an editor's change during a cast", () => {
  test("a rule set deleted: refused, and nothing is given", async () => {
    await skilled(10);
    expect(await gather(node().id, () => { gathering.plays.clear(); })).toMatchObject({ ok: false, reason: "failed" });
    expect(held("Pebbles")).toBe(0);
  });

  test("a rule set changed: what was settled at the start is given while it still could be, else nothing", async () => {
    await skilled(10);
    const change = (gives: any[]) => () => { gathering.plays.set(1, playing({ profession_id: 1, required_skill: 60, gives })); };
    const made = node();
    expect((await gather(made.id, change([give("Gem")]))).ok).toBe(false);
    expect(held("Pebbles")).toBe(0);
    expect(gathering.spawner.get(made.id)).toBeDefined();
    const again = node();
    expect((await gather(again.id, change([give("Pebbles", { max: 9 }), give("Gem")]))).ok).toBe(true);
    expect(held("Pebbles")).toBe(1);
  });
});

test("a hand-over of another node of the cluster raises the skill with the item", async () => {
  await skilled(10);
  node();
  const started: any = await start(gathering.spawner.nodesOn("main", "L1")[0]!.id);
  expect(await gathering.giveHanded({ username: "hero" }, started.attempt)).toMatchObject({ ok: true, written: { skill: { profession: "Gathering", skill: 11 } } });
  expect(held("Pebbles")).toBe(1);
});

test("a node of another node of the cluster asks for the same, and brings the same: two items of one try", async () => {
  const { x, y } = node({ pick: "each", gives: [give("Pebbles"), give("Gem")] });
  const far = { id: 9301, areaId: 1, map: "main", layerId: "L1", x, y, item: "Pebbles", tile: "0,0" };
  expect(gathering.addRemoteGatherNode(far)).toBe(true);
  restores.push(() => gathering.removeRemoteGatherNode(far.id));
  const asked: any[] = [];
  spy(ghosts, "ownerOf", () => "b");
  spy(linkCalls, "call", async (_owner: string, _type: string, request: any) => {
    asked.push([request.phase, request.gives]);
    return { ok: true, answer: { ok: true, node: far, gives: request.gives } };
  });
  expect(await start(far.id)).toMatchObject({ ok: false, message: "You need Gathering to gather that." });
  await skilled(10);
  asked.length = 0;
  // refused before the owner is asked to give it up: it would have taken the node
  const gone = await gather(far.id, async () => { db.run("DELETE FROM character_professions"); await clearCaches(); });
  expect(gone).toMatchObject({ ok: false, message: "You need Gathering to gather that." });
  const both = [{ item: "Pebbles", quantity: 1 }, { item: "Gem", quantity: 1 }];
  expect(asked).toEqual([["start", both]]);
  await skilled(10);
  expect(await gather(far.id)).toMatchObject({ ok: true, written: { skill: { profession: "Gathering", skill: 11 } } });
  expect(asked.slice(1)).toEqual([["start", both], ["finish", both]]);
  expect([held("Pebbles"), held("Gem")]).toEqual([1, 1]);
});

describe("reading the areas again", () => {
  const warned: string[] = [];
  const areaOf = (item: string, rule: number | null) => db.run("INSERT INTO gathering_areas (map, x, y, item, rule_id) VALUES ('main', 500, 500, ?, ?)", [item, rule]);
  const ruleOf = (name: string, activity: number, gives = "Pebbles") =>
    db.run("INSERT INTO activity_rules (name, activity_id, tools, gives) VALUES (?, ?, '[]', ?)", [name, activity, JSON.stringify([give(gives, { max: 7 })])]);

  test("an area whose rule set or activity is gone, is not for the world, or gives what is no item, spawns nothing and is logged", async () => {
    expect(await ensureGatheringSchema()).toBe(true);
    expect(await ensureActivitySchema()).toBe(true);
    const idOf = (builtin: string) => (db.query("SELECT id FROM activities WHERE builtin = ?").get(builtin) as any).id;
    ruleOf("Good", idOf("gathering"));
    ruleOf("Lost", 99);
    ruleOf("Wet", idOf("fishing"));
    ruleOf("Odd", idOf("gathering"), "Moonstone");
    for (const rule of [1, 2, 3, 4, 98]) areaOf("Pebbles", rule);
    areaOf("Sunstone", 1);
    await forgetActivities();
    await clearCaches();
    warned.length = 0;
    spy(log, "warn", (message: string) => { warned.push(message); });
    spy(creatures, "wantNavGrids", async () => {});
    await gathering.reloadAreas();
    expect([...gathering.plays.keys()]).toEqual([1]);
    expect(warned.map((line) => line.replace(/^.*on main /, ""))).toEqual([
      "goes by Lost, whose activity is gone: it spawns nothing.",
      "goes by Wet, and Fishing is not done in the world: it spawns nothing.",
      "needs Moonstone, which is not an item: it spawns nothing.",
      "has no rule set: it spawns nothing.",
      "needs Sunstone, which is not an item: it spawns nothing.",
    ]);
    // Nodes that stay are sent again once their reach changed.
    const sent: string[] = [];
    spy(gathering.sync, "resync", (id: string) => { sent.push(id); });
    const { default: mapIndex } = await import("../services/mapindex");
    spy(mapIndex, "getPlayersOnMap", () => ["7"]);
    await gathering.reloadAreas();
    expect(sent).toEqual([]);
    const definition = JSON.parse((db.query("SELECT definition FROM activities WHERE builtin = 'gathering'").get() as any).definition);
    db.run("UPDATE activities SET definition = ? WHERE builtin = 'gathering'", [JSON.stringify({ ...definition, reach: 250 })]);
    await forgetActivities();
    await gathering.reloadAreas();
    expect(sent).toEqual(["7"]);
    expect(gathering.plays.get(1)!.activity.reach).toBe(250);
  });
});

test("a preview of an object is its one spot, on a map with no collision data as well", async () => {
  expect(await gathering.previewArea("nowhere", { x: 41, y: 43, radius: 0, max_nodes: 1 })).toEqual([{ x: 41, y: 43 }]);
});
