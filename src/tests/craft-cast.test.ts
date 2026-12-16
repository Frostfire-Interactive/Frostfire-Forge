import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// Making something takes its craft time: a count is made one craft after another, each kept on its own, and moving, dying,
// a stun, leaving reach or asking to stop ends it. Run against a real (in-memory) SQLite database, with the player and
// the clock as stand-ins.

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
    item("Hammer"),
    item("Smithing Gloves", { type: "equipment", equipable: true, equipment_slot: "weapon" }),
    item("Recipe: Steel", { type: "consumable", teaches_recipe: 1 }),
    item("Recipe: Lost", { type: "consumable", teaches_recipe: 77 }),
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
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const crafting = await import("../systems/crafting");
const { DEFAULT_GAINS } = await import("../systems/skillrules");


const holds = (username: string) => {
  const rows = db.query("SELECT item, quantity FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
  const counted: Record<string, number> = {};
  for (const row of rows) counted[row.item] = (counted[row.item] ?? 0) + row.quantity;
  return counted;
};
const give = (item: string, quantity: number) => db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', ?, ?)", [item, quantity]);
const { castCraft, stopCraft } = await import("../socket/craftcast");

let live: any;
let log: any[];
/** What happens while each craft's bar is up, in turn. */
let during: Array<() => unknown>;
let tooFar: string | null;

const hooks = {
  live: (id: string) => (live?.id === id ? live : null),
  refused: async () => tooFar,
  stunned: (player: any) => !!player.stunned,
  pose: async () => {},
  bar: (_player: any, name: string, ms: number) => log.push(["bar", name, ms]),
  interrupt: async (player: any) => { player.casting = false; player.castId++; log.push(["interrupted"]); },
  progress: (_player: any, p: any) => log.push(["progress", p.done, p.count, p.active]),
  result: (_player: any, r: any) => log.push(["result", r.ok, r.message]),
  made: async (_player: any, answer: any) => { log.push(["made", answer.made, answer.skill?.skill ?? null]); },
  wait: async () => { await during.shift()?.(); }, timing: () => {}, lag: () => 1000,
};
const make = (recipeId: unknown, count: unknown, station = "forge") => castCraft(hooks, live, recipeId, count, station);
async function saved(over: Record<string, any> = {}): Promise<number> {
  const read = await crafting.readRecipe({
    name: "Steel", station: "forge", materials: [{ item: "Iron Ore", quantity: 1 }], result_item: "Iron Bar", result_quantity: 1,
    profession_id: 1, required_skill: 1, learned_by: "skill", train_cost: 0, colors: null, tools: [], craft_ms: 2000, ...over,
  });
  if (!read.ok) throw new Error(read.message);
  return (await crafting.storeRecipe(null, read.recipe, "maker"))!;
}

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  await ensureInventoryBoundColumn();
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Blacksmithing', ?, ?)", [JSON.stringify([{ name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0 }]), JSON.stringify(DEFAULT_GAINS)]);
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, 1, 1)");
  await clearCaches();
  live = { id: "p1", username: "hero", location: { map: "town", position: { x: 10, y: 10 } } };
  log = [];
  during = [];
  tooFar = null;
  give("Iron Ore", 5);
});

describe("making something takes its time", () => {
  test("a count is made one after another, each shown and each with its own skill", async () => {
    await make(await saved(), 2);
    expect(log).toEqual([
      ["progress", 0, 2, true], ["bar", "Steel", 2000], ["result", true, "You made 1 Iron Bar."], ["made", 1, 2],
      ["progress", 1, 2, true], ["bar", "Steel", 2000], ["result", true, "You made 1 Iron Bar."], ["made", 1, 3],
      ["progress", 2, 2, false],
    ]);
    expect(holds("hero")).toEqual({ "Iron Ore": 3, "Iron Bar": 2 });
    expect(live.casting).toBe(false);
  });

  test("a recipe with no craft time is made whole at once, with no bar", async () => {
    await make(await saved({ craft_ms: 0 }), 3);
    expect(log).toEqual([["result", true, "You made 3 Iron Bar."], ["made", 3, 4]]);
    expect(holds("hero")).toEqual({ "Iron Ore": 2, "Iron Bar": 3 });
  });
});

describe("what stops it", () => {
  test("asking to: what was made is kept", async () => {
    during = [() => {}, () => { stopCraft("p1"); live.casting = false; live.castId++; }];
    await make(await saved(), 3);
    expect(holds("hero")).toEqual({ "Iron Ore": 4, "Iron Bar": 1 });
    expect(log.at(-1)).toEqual(["progress", 1, 3, false]);
  });

  test("asking to between two crafts", async () => {
    const id = await saved();
    const madeOnce = hooks.made;
    hooks.made = async (p, a) => { await madeOnce(p, a); stopCraft("p1"); };
    try {
      await make(id, 3);
    } finally {
      hooks.made = madeOnce;
    }
    expect(holds("hero")).toEqual({ "Iron Ore": 4, "Iron Bar": 1 });
  });

  test("moving, dying, becoming a ghost or a stun: nothing is taken for the craft under way", async () => {
    const id = await saved();
    for (const change of [() => { live.location.position.x = 20; }, () => { live.isDead = true; }, () => { live.isGhost = true; }, () => { live.stunned = true; }]) {
      live = { id: "p1", username: "hero", location: { map: "town", position: { x: 10, y: 10 } } };
      log = [];
      during = [change];
      await make(id, 2);
      expect(log.slice(-2)).toEqual([["interrupted"], ["progress", 0, 2, false]]);
    }
    expect(holds("hero")).toEqual({ "Iron Ore": 5 });
  });

  test("a step between two crafts", async () => {
    const id = await saved();
    const madeOnce = hooks.made;
    hooks.made = async (p, a) => { await madeOnce(p, a); live.location.position.x = 11; };
    try {
      await make(id, 3);
    } finally {
      hooks.made = madeOnce;
    }
    expect(holds("hero")).toEqual({ "Iron Ore": 4, "Iron Bar": 1 });
    expect(log.at(-1)).toEqual(["progress", 1, 3, false]);
  });

  test("leaving the station's reach, or losing the materials, before it ends", async () => {
    const id = await saved();
    during = [() => { tooFar = "You are too far from a Forge."; }];
    await make(id, 1);
    expect(log.slice(-2)).toEqual([["result", false, "You are too far from a Forge."], ["progress", 0, 1, false]]);
    tooFar = null;
    during = [async () => { db.run("DELETE FROM inventory"); await clearCaches(); }];
    await make(id, 2);
    expect(log.slice(-2)).toEqual([["result", false, "You do not have enough Iron Ore."], ["progress", 0, 2, false]]);
    expect(holds("hero")).toEqual({});
  });

  test("running out of materials: no bar for a craft that cannot be made", async () => {
    await make(await saved({ materials: [{ item: "Iron Ore", quantity: 3 }] }), 2);
    expect(log.filter((l) => l[0] === "bar").length).toBe(1);
    expect(log.slice(-2)).toEqual([["result", false, "You do not have enough Iron Ore."], ["progress", 1, 2, false]]);
  });

  test("leaving the game: no item and no skill", async () => {
    const id = await saved();
    during = [() => { live = null; }];
    await make(id, 2);
    expect(holds("hero")).toEqual({ "Iron Ore": 5 });
    expect(db.query("SELECT skill FROM character_professions").get()).toEqual({ skill: 1 });
  });
});

describe("what does not begin", () => {
  test("a second one while one runs, or one while casting something else", async () => {
    const id = await saved();
    during = [() => make(id, 1)];
    await make(id, 1);
    expect(holds("hero")).toEqual({ "Iron Ore": 4, "Iron Bar": 1 });
    expect(log.filter((l) => l[0] === "bar").length).toBe(1);
    live.casting = true;
    log = [];
    await make(id, 1);
    expect(log).toEqual([]);
  });

  test("one refused says why, with no bar", async () => {
    const id = await saved({ required_skill: 60 });
    await make(id, 1);
    expect(log).toEqual([["result", false, "You need 60 Blacksmithing for that."]]);
    log = [];
    for (const count of [0, 101, "x"]) await make(id, count);
    expect(log).toEqual(Array(3).fill(["result", false, "That is not an amount."]));
    log = [];
    tooFar = "You are too far from a Forge.";
    await make(id, 1);
    expect(log).toEqual([["result", false, "You are too far from a Forge."]]);
  });
});
