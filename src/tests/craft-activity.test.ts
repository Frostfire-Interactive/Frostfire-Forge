import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// A craft plays by the activity its recipe names: its bars, its words, what it uses up besides the materials.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));
const item = (name: string) => ({ name, quality: "common", type: "miscellaneous", description: "" }) as unknown as Item;
const assets = new Map<string, any>([["items", [item("Iron Ore"), item("Coal"), item("Iron Bar"), item("Hammer")]]]);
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
const { default: playerCache } = await import("../services/playermanager");
const { listener, Events } = await import("../systems/events");
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const crafting = await import("../systems/crafting");
const { ORIGINALS } = await import("../systems/activities/model");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");
const { castCraft } = await import("../socket/craftcast");
const { pressBar } = await import("../socket/timingcast");

const { name: _name, ...crafted } = ORIGINALS.crafting;
const original = { ...crafted, success: { ...crafted.success, message: "You made {item}." } };
const heat = { kind: "cast", text: "Heat the forge", ms: 2000, still: true, animation: "cast_*", face: false };
const own = original.steps[0]!;
const activity = (over = {}) => db.run("INSERT OR REPLACE INTO activities (id, name, definition) VALUES (5, 'Smelting', ?)", [JSON.stringify({ ...original, verb: "smelt", ...over })]);
const recipe = (over: Record<string, unknown> = {}) => {
  const row = {
    id: 1, name: "Smelt Iron", station: "forge", materials: JSON.stringify([{ item: "Iron Ore", quantity: 1 }]), result_item: "Iron Bar", result_quantity: 1, profession_id: 1, required_skill: 1,
    learned_by: "skill", craft_ms: 3000, tools: "[]", activity_id: 5, ...over,
  };
  db.run(`INSERT OR REPLACE INTO crafting_recipes (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as any[]);
};
const give = (name: string, quantity: number) => db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', ?, ?)", [name, quantity]);
const holds = (name: string) => Number((db.query("SELECT SUM(quantity) AS n FROM inventory WHERE item = ?").get(name) as any).n);

let live: any, log: any[], during: Array<() => unknown>, refused: any[];
const hooks = {
  live: () => live, stunned: (who: any) => !!who.stunned, pose: async () => {},
  refused: async (_who: any, station: string, plays: any) => (refused.push([station, plays.name]), plays.peace && live.combat ? "Not in combat." : null),
  bar: (_who: any, text: string, ms: number) => log.push(["bar", text, ms]),
  interrupt: async (who: any) => { who.casting = false; who.castId++; log.push(["interrupted"]); },
  progress: (_who: any, p: any) => log.push(["progress", p.done, p.ms, p.active]),
  result: (_who: any, r: any) => log.push(["result", r.ok, r.message]),
  made: async () => {}, wait: async () => { await during.shift()?.(); },
  // pressed at once, at the start of the bar, where the zone is all of it or is not
  timing: (who: any, news: any) => { if (news.state === "round") queueMicrotask(() => pressBar(who.id, { round: news.round, ms: pressAt.shift() ?? 0 })); },
  lag: () => 1000,
};
let pressAt: number[] = [];
const make = async (count = 1, station = "forge") => {
  await clearCaches();
  await castCraft(hooks, live, 1, count, station);
  return log.filter(([what]) => what === "result").map(([, , message]) => message);
};

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  await ensureInventoryBoundColumn();
  await crafting.ensureCraftingSchema();
  addStations(db);
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Smithing', ?, ?)", [JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, 1, 1)");
  activity();
  recipe();
  live = { id: "p1", username: "hero", location: { map: "town", position: { x: 10, y: 10 } } };
  log = [], during = [], refused = [];
  give("Iron Ore", 5);
});

describe("the bars of an activity", () => {
  test("all play for each of the count, and the progress says how long they take together", async () => {
    activity({ steps: [heat, own] });
    await make(2);
    const one = [["bar", "Heat the forge", 2000], ["bar", "Smelt Iron", 3000]];
    expect(log).toEqual([
      ["progress", 0, 5000, true], ...one, ["result", true, "You made 1 Iron Bar."],
      ["progress", 1, 5000, true], ...one, ["result", true, "You made 1 Iron Bar."],
      ["progress", 2, 5000, false],
    ]);
  });

  test("of no time are left out, and with none left the count is made at once", async () => {
    recipe({ craft_ms: 0 });
    expect(await make(3)).toEqual(["You made 3 Iron Bar."]);
    expect(log.length).toBe(1);
    log = [];
    activity({ steps: [heat, own] });
    await make();
    expect(log.filter(([what]) => what === "bar")).toEqual([["bar", "Heat the forge", 2000]]);
  });

  test("broken in the first of them, by a step, a stun or a stop, take nothing", async () => {
    activity({ steps: [heat, own] });
    for (const breaks of [() => { live.location.position.x++; }, () => { live.stunned = true; }, () => { live.casting = false; }]) {
      live.casting = live.stunned = false;
      during = [breaks];
      expect(await make()).toEqual([]);
    }
    expect([holds("Iron Ore"), holds("Iron Bar")]).toEqual([5, 0]);
  });
});

describe("a timing bar at a station", () => {
  const steady = { kind: "timing", text: "Hammer", animation: null, face: false, zone: 100, cross: 1000, hits: 1, misses: 0, round: 5000 };

  test("missed, makes nothing, takes nothing and ends the count", async () => {
    activity({ steps: [steady, own], failure: { message: "The bar cracked.", tool_chance: 0, wait: 0 } });
    // a press from a time that has not come is a miss
    pressAt = [0, 4000];
    expect(await make(3)).toEqual(["You made 1 Iron Bar.", "The bar cracked."]);
    expect([holds("Iron Ore"), holds("Iron Bar")]).toEqual([4, 1]);
    activity({ steps: [steady, own] });
    pressAt = [4000];
    log = [];
    expect(await make()).toEqual(["That could not be made. Nothing changed."]);
  });

  test("with a recipe of no time it is still played", async () => {
    recipe({ craft_ms: 0 });
    activity({ steps: [steady, own] });
    pressAt = [0, 0];
    expect(await make(2)).toEqual(["You made 1 Iron Bar.", "You made 1 Iron Bar."]);
  });
});

test("a craft under way ends by the activity it began with", async () => {
  activity({ uses: [{ item: "Coal", quantity: 1 }] });
  give("Coal", 1);
  during = [async () => {
    activity({ uses: [{ item: "Coal", quantity: 9 }], success: { message: "Changed.", tool_chance: 0, wait: 0 } });
    await clearCaches();
  }];
  expect(await make()).toEqual(["You made 1 Iron Bar."]);
  expect(holds("Coal")).toBe(0);
});

describe("a wait before the next craft", () => {
  // each with an activity of its own: a wait outlives a test
  const slow = (id: number, over: Record<string, unknown>) => {
    db.run("INSERT INTO activities (id, name, definition) VALUES (?, ?, ?)", [id, `Slow ${id}`, JSON.stringify({ ...original, verb: "smelt", ...over })]);
    recipe({ activity_id: id });
  };
  const minute = (message = "") => ({ message, tool_chance: 0, wait: 60_000 });
  const again = async () => {
    log = [];
    return make();
  };

  test("begins once for a count, after the last of it", async () => {
    slow(81, { success: minute("Made.") });
    expect(await make(3)).toEqual(["Made.", "Made.", "Made."]);
    expect(await again()).toEqual(["You can smelt again in 60 seconds."]);
  });

  test("begins when a count is broken off after one was made, not before", async () => {
    slow(82, { success: minute("Made.") });
    during = [() => { live.location.position.x++; }];
    expect(await make(2)).toEqual([]);
    live.casting = false;
    during = [() => {}, () => { live.location.position.x++; }];
    expect(await again()).toEqual(["Made."]);
    live.casting = false;
    expect(await again()).toEqual(["You can smelt again in 60 seconds."]);
  });

  test("begins after a missed bar, and after a recipe of no time", async () => {
    slow(83, { steps: [{ kind: "timing", text: "Hammer", animation: null, face: false, zone: 100, cross: 1000, hits: 1, misses: 0, round: 5000 }], failure: minute("Cracked.") });
    pressAt = [4000];
    expect(await make()).toEqual(["Cracked."]);
    expect(await again()).toEqual(["You can smelt again in 60 seconds."]);
    slow(84, { success: minute("Made.") });
    recipe({ activity_id: 84, craft_ms: 0 });
    log = [];
    expect(await make(2)).toEqual(["Made."]);
    expect(await again()).toEqual(["You can smelt again in 60 seconds."]);
  });
});

describe("what it asks for, in its own words", () => {
  test("its texts, with the station named", async () => {
    activity({ texts: { ...original.texts, place: "Go to {station} to {verb}.", unknown: "Never heard of it.", skill: "{profession} {skill}!", tool: "Bring {tool}.", uses: "Out of {item}." }, success: { message: "Done: {item}", tool_chance: 0 } });
    const say = async (station?: string) => {
      log = [];
      return make(1, station);
    };
    expect(await say("anvil")).toEqual(["Go to a Forge to smelt."]);
    recipe({ station: "anvil" });
    expect(await say("forge")).toEqual(["Go to an Anvil to smelt."]);
    recipe({ required_skill: 9 });
    expect(await say()).toEqual(["Smithing 9!"]);
    recipe({ learned_by: "item" });
    expect(await say()).toEqual(["Never heard of it."]);
    recipe({ tools: '["Hammer"]' });
    expect(await say()).toEqual(["Bring Hammer."]);
    recipe({ materials: JSON.stringify([{ item: "Coal", quantity: 2 }]) });
    expect(await say()).toEqual(["Out of Coal."]);
    recipe();
    expect(await say()).toEqual(["Done: 1 Iron Bar"]);
  });

  test("what it uses goes with each craft, on top of a material that is the same item", async () => {
    activity({ uses: [{ item: "Coal", quantity: 1 }] });
    give("Coal", 2);
    expect(await make(3)).toEqual(["You made 1 Iron Bar.", "You made 1 Iron Bar.", "You do not have enough Coal."]);
    expect([holds("Coal"), holds("Iron Bar")]).toEqual([0, 2]);
    activity({ uses: [{ item: "Iron Ore", quantity: 3 }] });
    log = [];
    expect(await make()).toEqual(["You do not have enough Iron Ore."]);
    recipe({ craft_ms: 0 });
    activity({ uses: [{ item: "Coal", quantity: 1 }] });
    give("Coal", 3);
    log = [];
    await make(3);
    expect(holds("Coal")).toBe(0);
  });

  test("its level, and peace", async () => {
    activity({ level: 3, peace: true });
    expect(await make()).toEqual(["You must be level 3 to smelt that."]);
    activity({ peace: true });
    live.combat = true;
    log = [];
    expect(await make()).toEqual(["Not in combat."]);
    expect(refused.at(-1)).toEqual(["forge", "Smelting"]);
  });
});

test("the list says what a craft takes, the level it needs and how long its bars are, and offers none that would be refused", async () => {
  const shown = async () => {
    await clearCaches();
    const [row] = await crafting.recipesAt("hero", "forge");
    return [row!.materials, row!.have, row!.level, row!.underLevel, row!.craft_ms, row!.canMake];
  };
  const ore = { item: "Iron Ore", quantity: 1 }, coal = { item: "Coal", quantity: 2 };
  activity({ steps: [heat, own], uses: [coal] });
  expect(await shown()).toEqual([[ore, coal], [5, 0], 0, false, 5000, false]);
  give("Coal", 2);
  expect(await shown()).toEqual([[ore, coal], [5, 2], 0, false, 5000, true]);
  activity({ level: 3 });
  expect(await shown()).toEqual([[ore], [5], 3, true, 3000, false]);
});

test("a recipe with no activity, or one that is gone, plays as crafting did to begin with", async () => {
  for (const activity_id of [null, 99]) {
    log = [];
    recipe({ activity_id });
    expect(await make()).toEqual([""]);
    expect(log.some(([what, ok]) => what === "result" && ok)).toBe(true);
  }
  expect(refused.at(-1)).toEqual(["forge", "Crafting"]);
});

test("a craft is told as a craft, and as its activity", async () => {
  const told: any[] = [];
  const crafted = (event: any) => void told.push(["crafted", event.item, event.quantity]), done = (event: any) => void told.push([event.activity, event.profession, event.items, event.player.username]);
  listener.on(Events.ITEM_CRAFTED, crafted);
  listener.on(Events.ACTIVITY_COMPLETED, done);
  try {
    await make();
    expect(told).toEqual([["crafted", "Iron Bar", 1], ["Smelting", "Smithing", [{ item: "Iron Bar", quantity: 1 }], "hero"]]);
  } finally {
    listener.off(Events.ITEM_CRAFTED, crafted);
    listener.off(Events.ACTIVITY_COMPLETED, done);
  }
  expect(playerCache.getByUsername("hero")).toBeFalsy();
});
