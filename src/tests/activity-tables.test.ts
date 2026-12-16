import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

// The tables of activities and rule sets, and what becomes of the gathering areas made before them.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const statement = db.query(sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO"));
  if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes };
};
mock.module("../controllers/sqldatabase", () => databaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { ensureCraftingSchema } = await import("../systems/crafting");
const { ensureGatheringSchema } = await import("../systems/gathering/areas");
const { ensureActivitySchema, activities, ruleSets, forgetActivities } = await import("../systems/activities/store");
const { groundRules } = await import("../systems/activities/store");
const { ACTIVITY_TABLES, makeActivityTables } = await import("../systems/activities/tables");
const { forgetProfessions, professionById } = await import("../systems/professions");
const { ORIGINALS } = await import("../systems/activities/model");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");

const rows = (sql: string) => db.query(sql).all() as any[];
const start = async () => {
  await ensureGatheringSchema();
  await ensureCraftingSchema();
  const made = await ensureActivitySchema();
  await forgetActivities();
  await forgetProfessions();
  return made;
};
const area = (item: string, over: Record<string, unknown> = {}) => {
  const row = { map: "development", x: 1, y: 2, item, quantity_min: 1, quantity_max: 1, profession_id: null, required_skill: 0, colors: null, ...over } as Record<string, any>;
  db.run(`INSERT INTO gathering_areas (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
};
const links = () => rows("SELECT a.id, r.name FROM gathering_areas a LEFT JOIN activity_rules r ON r.id = a.rule_id ORDER BY a.id").map((row) => [row.id, row.name]);

/** The live database as it is before the first start: the tables of gathering and crafting, with a profession of its own. */
beforeEach(async () => {
  db = new Database(":memory:");
  await ensureGatheringSchema();
  await ensureCraftingSchema();
  for (const [id, name] of [[2, "Gathering"], [3, "Smithing"], [4, "Angling"], [5, "Idling"]]) {
    db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (?, ?, ?, ?)", [id!, name!, JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  }
});

describe("the activities there are to begin with", () => {
  test("are the three originals, as they are filled in", async () => {
    expect(await start()).toBe(true);
    expect((await activities()).map(({ name, builtin }) => [name, builtin])).toEqual([["Crafting", "crafting"], ["Fishing", "fishing"], ["Gathering", "gathering"]]);
    const { name: _name, ...gathering } = ORIGINALS.gathering;
    expect((await activities()).find((one) => one.builtin === "gathering")).toMatchObject(gathering);
  });

  test("one deleted does not come back", async () => {
    await start();
    db.run("DELETE FROM activities WHERE builtin = 'fishing'");
    await start();
    expect((await activities()).map((one) => one.name)).toEqual(["Crafting", "Gathering"]);
  });

  test("the definition of one that cannot be read is its original, and of one made here a blank", async () => {
    await start();
    db.run("UPDATE activities SET definition = 'oops' WHERE builtin = 'gathering'");
    db.run("INSERT INTO activities (name, definition) VALUES ('Dig', '{\"verb\":\"dig\"}')");
    await forgetActivities();
    const all = await activities();
    expect(all.find((one) => one.builtin === "gathering")!.steps).toEqual(ORIGINALS.gathering.steps);
    expect(all.find((one) => one.name === "Dig")).toMatchObject({ verb: "dig", reach: 100, where: "world", builtin: null });
  });
});

describe("the gathering areas there were", () => {
  test("the one of the live database asks and gives what it did", async () => {
    area("Pebbles", { profession_id: 2 });
    await start();
    expect(await ruleSets()).toEqual([{
      id: 1, name: "Pebbles", activity_id: (await activities()).find((one) => one.builtin === "gathering")!.id, profession_id: 2, required_skill: 0, tools: [],
      gives: [{ item: "Pebbles", chance: 100, min: 1, max: 1, skill: 0 }], pick: "one", fail_chance: 0, fail_until: 0, colors: null, xp: 0, xp_gray: true, creatures: { types: [], named: [] }, skill_per_level: 0,
    }]);
    expect(links()).toEqual([[1, "Pebbles"]]);
  });

  test("alike ones share a rule set, unlike ones of an item get their own, and the old columns stay", async () => {
    const colors = JSON.stringify(DEFAULT_GAINS);
    area("Ore", { quantity_max: 3 });
    area("Ore", { quantity_max: 3, x: 90, map: "caves" });
    area("Ore", { quantity_max: 3, profession_id: 2, required_skill: 20, colors });
    area("ore", { quantity_max: 5 });
    await start();
    expect(links()).toEqual([[1, "Ore"], [2, "Ore"], [3, "Ore 2"], [4, "ore 3"]]);
    expect((await ruleSets()).find((rule) => rule.name === "Ore 2")).toMatchObject({ profession_id: 2, required_skill: 20, colors: DEFAULT_GAINS });
    expect(rows("SELECT quantity_max, required_skill FROM gathering_areas WHERE id = 3")).toEqual([{ quantity_max: 3, required_skill: 20 }]);
  });

  test("a later start changes nothing, and one area left over is carried then", async () => {
    area("Ore");
    await start();
    const before = [rows("SELECT * FROM activity_rules"), rows("SELECT * FROM activities"), rows("SELECT * FROM gathering_areas"), rows("SELECT * FROM professions")];
    await start();
    expect([rows("SELECT * FROM activity_rules"), rows("SELECT * FROM activities"), rows("SELECT * FROM gathering_areas"), rows("SELECT * FROM professions")]).toEqual(before);
    db.run("UPDATE activity_rules SET gives = '[]' WHERE id = 1");
    area("Ore");
    await start();
    expect(links()).toEqual([[1, "Ore"], [2, "Ore 2"]]);
  });

  test("two engines at once make one of each", async () => {
    area("Ore"), area("Ore", { quantity_max: 2 }), area("Herb");
    const ask = async (sql: string, values?: any[]) => {
      await Promise.resolve();
      return run(sql, values ?? []);
    };
    await Promise.all([makeActivityTables(ask, "sqlite"), makeActivityTables(ask, "sqlite"), makeActivityTables(ask, "sqlite")]);
    expect(rows("SELECT name FROM activities").length).toBe(3);
    expect(links()).toEqual([[1, "Ore"], [2, "Ore 2"], [3, "Herb"]]);
    expect(rows("SELECT name FROM activity_rules").length).toBe(3);
  });

  test("one whose activity was deleted is left as it is", async () => {
    await start();
    db.run("DELETE FROM activities WHERE builtin = 'gathering'");
    area("Ore");
    expect(await start()).toBe(true);
    expect(links()).toEqual([[1, null]]);
  });
});

test("a profession has the activities it was used for, and one changed since keeps what it has", async () => {
  area("Pebbles", { profession_id: 2 });
  db.run("INSERT INTO crafting_recipes (name, station, materials, result_item, profession_id) VALUES ('Nail', 'forge', '[]', 'Nail', 3)");
  db.run("INSERT INTO fishing_grounds (name, profession_id, catches) VALUES ('Lake', 4, '[]')");
  await start();
  const ids = new Map((await activities()).map((one) => [one.id, one.builtin as string]));
  const has = async (id: number) => (await professionById(id))!.activities.map((one) => ids.get(one));
  expect(await has(2)).toEqual(["gathering"]);
  expect(await has(3)).toEqual(["crafting"]);
  expect(await has(4)).toEqual(["fishing"]);
  expect(await has(5)).toEqual([]);
  db.run("UPDATE professions SET activities = '[]' WHERE id = 2");
  await start();
  expect(await has(2)).toEqual([]);
});

describe("the fishing and crafting there were", () => {
  const water = () => db.run("CREATE TABLE fishing_tiles (tileset TEXT NOT NULL, tile_id INTEGER NOT NULL, catches TEXT NOT NULL, tools TEXT, ground_id INTEGER, PRIMARY KEY (tileset, tile_id))");
  const pebbles = [{ item: "Pebbles", chance: 100 }], rod = ["Wooden Fishing Rod"];
  const tile = (id: number, catches: unknown[], tools: string[] | null, ground: number | null = null) =>
    db.run("INSERT INTO fishing_tiles (tileset, tile_id, catches, tools, ground_id) VALUES ('environment', ?, ?, ?, ?)", [id, JSON.stringify(catches), tools && JSON.stringify(tools), ground]);
  const ground = (name: string, over: Record<string, unknown> = {}) => {
    const row = { name, profession_id: 4, required_skill: 75, catches: JSON.stringify([{ item: "Trout", chance: 80, skill: 0 }, { item: "Bluefin", chance: 20, skill: 150 }]), escape_chance: 40, escape_until: 150, ...over } as Record<string, any>;
    db.run(`INSERT INTO fishing_grounds (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
  };
  const marks = () => rows("SELECT t.tile_id, r.name, t.zones FROM activity_tiles t LEFT JOIN activity_rules r ON r.id = t.rule_id ORDER BY t.tile_id").map((row) => [row.tile_id, row.name, row.zones]);
  const everything = () => ["activities", "activity_rules", "activity_tiles", "fishing_tiles", "fishing_grounds", "crafting_recipes"].map((table) => rows(`SELECT * FROM ${table}`));
  const builtin = async (which: string) => (await activities()).find((one) => one.builtin === which)!;

  test("the two tiles of the live database share a rule set anyone may use, and zones can override them", async () => {
    water();
    tile(3, pebbles, rod), tile(22612, pebbles, rod);
    await start();
    expect(marks()).toEqual([[3, "Pebbles", 1], [22612, "Pebbles", 1]]);
    expect(await ruleSets()).toMatchObject([{
      name: "Pebbles", activity_id: (await builtin("fishing")).id, profession_id: null, required_skill: 0, tools: rod, pick: "one", fail_chance: 0, fail_until: 0, xp: 0,
      gives: [{ item: "Pebbles", chance: 100, min: 1, max: 1, skill: 0 }],
    }]);
  });

  test("fishing and crafting stored before they could be changed get how they play, and keep their names", async () => {
    await start();
    const { name: _f, ...fishing } = ORIGINALS.fishing, { name: _c, ...crafting } = ORIGINALS.crafting;
    db.run("UPDATE activities SET name = 'Angling', definition = ? WHERE builtin = 'fishing'", [JSON.stringify({ ...fishing, steps: [], texts: { far: "old" } })]);
    db.run("UPDATE activities SET definition = ? WHERE builtin = 'crafting'", [JSON.stringify({ ...crafting, peace: true, steps: [] })]);
    await start();
    expect(await builtin("fishing")).toMatchObject({ name: "Angling", ...fishing });
    expect(await builtin("crafting")).toMatchObject(crafting);
    // one the developer changed stays as they made it
    db.run("UPDATE activities SET definition = ? WHERE builtin = 'fishing'", [JSON.stringify({ ...fishing, reach: 99 })]);
    await start();
    expect((await builtin("fishing")).reach).toBe(99);
  });

  test("a ground is a rule set for each list of tools of its tiles, which zones cannot override, and one with none for zones", async () => {
    water();
    ground("Deep Lake");
    ground("Pond", { required_skill: 1, escape_chance: 0, escape_until: 0, colors: JSON.stringify(DEFAULT_GAINS) });
    tile(1, [], rod, 1), tile(2, [], ["Steel Rod"], 1), tile(4, [], rod, 1);
    await start();
    expect(marks()).toEqual([[1, "Deep Lake 2", 0], [2, "Deep Lake 3", 0], [4, "Deep Lake 2", 0]]);
    expect((await ruleSets()).map(({ name, tools }) => [name, tools])).toEqual([["Deep Lake", []], ["Deep Lake 2", rod], ["Deep Lake 3", ["Steel Rod"]], ["Pond", []]]);
    expect((await ruleSets())[1]).toMatchObject({
      profession_id: 4, required_skill: 75, fail_chance: 40, fail_until: 150, colors: null,
      gives: [{ item: "Trout", chance: 80, min: 1, max: 1, skill: 0 }, { item: "Bluefin", chance: 20, min: 1, max: 1, skill: 150 }],
    });
    expect((await ruleSets())[3]).toMatchObject({ colors: DEFAULT_GAINS });
    expect([...(await groundRules())]).toEqual([[1, (await ruleSets())[0]!.id], [2, (await ruleSets())[3]!.id]]);
  });

  test("a later start changes nothing, and a tile unmarked since stays so", async () => {
    water();
    ground("Deep Lake"), tile(1, [], rod, 1), tile(3, pebbles, rod);
    db.run("INSERT INTO crafting_recipes (name, station, materials, result_item) VALUES ('Nail', 'forge', '[]', 'Nail')");
    await start();
    const before = everything();
    await start();
    expect(everything()).toEqual(before);
    db.run("DELETE FROM activity_tiles WHERE tile_id = 3");
    await start();
    expect(marks()).toEqual([[1, "Deep Lake 2", 0]]);
  });

  test("three engines at once make one of each", async () => {
    water();
    ground("Deep Lake"), tile(1, [], rod, 1), tile(2, [], ["Steel Rod"], 1), tile(3, pebbles, rod);
    const ask = async (sql: string, values?: any[]) => {
      await Promise.resolve();
      return run(sql, values ?? []);
    };
    await Promise.all([makeActivityTables(ask, "sqlite"), makeActivityTables(ask, "sqlite"), makeActivityTables(ask, "sqlite")]);
    expect(marks().length).toBe(3);
    expect(rows("SELECT name FROM activity_rules").length).toBe(4);
  });

  test("tiles saved before they had tools or grounds are carried too, and ones with nothing to catch are left", async () => {
    db.run("CREATE TABLE fishing_tiles (tileset TEXT NOT NULL, tile_id INTEGER NOT NULL, catches TEXT NOT NULL, PRIMARY KEY (tileset, tile_id))");
    db.run("INSERT INTO fishing_tiles VALUES ('environment', 3, ?), ('environment', 4, 'oops')", [JSON.stringify(pebbles)]);
    expect(await start()).toBe(true);
    expect(marks()).toEqual([[3, "Pebbles", 1]]);
    expect((await ruleSets())[0]!.tools).toEqual([]);
  });

  test("recipes belong to crafting, and one given another activity keeps it", async () => {
    db.run("INSERT INTO crafting_recipes (name, station, materials, result_item) VALUES ('Nail', 'forge', '[]', 'Nail'), ('Bar', 'forge', '[]', 'Bar')");
    db.run("UPDATE crafting_recipes SET activity_id = 77 WHERE name = 'Bar'");
    await start();
    expect(rows("SELECT activity_id FROM crafting_recipes ORDER BY id")).toEqual([{ activity_id: (await builtin("crafting")).id }, { activity_id: 77 }]);
  });

  test("a recipe saved with no activity keeps none at a later start", async () => {
    db.run("INSERT INTO crafting_recipes (name, station, materials, result_item) VALUES ('Nail', 'forge', '[]', 'Nail')");
    await start();
    db.run("INSERT INTO crafting_recipes (name, station, materials, result_item, activity_id) VALUES ('Bar', 'forge', '[]', 'Bar', NULL)");
    await start();
    expect(rows("SELECT name, activity_id FROM crafting_recipes ORDER BY id")).toEqual([{ name: "Nail", activity_id: (await builtin("crafting")).id }, { name: "Bar", activity_id: null }]);
  });

  test("a database that never had fishing needs none of it", async () => {
    db.run("DROP TABLE fishing_grounds");
    expect(await makeActivityTables(async (sql, values) => run(sql, values ?? []), "sqlite")).toBeUndefined();
    expect(marks()).toEqual([]);
    expect((await groundRules()).size).toBe(0);
  });
});

test("tables made before there were creatures and waits get their columns, and what is in them plays the same", async () => {
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql.replace("creatures TEXT DEFAULT NULL, skill_per_level REAL NOT NULL DEFAULT 0, ", ""));
  const { name: _name, body: _body, usual: _usual, ...old } = ORIGINALS.gathering;
  const before = { ...old, success: { message: "Done.", tool_chance: 3 }, failure: { message: "", tool_chance: 0 } };
  db.run("INSERT INTO activities (id, name, definition) VALUES (9, 'Dig', ?)", [JSON.stringify(before)]);
  db.run("INSERT INTO activity_rules (id, name, activity_id, tools, gives) VALUES (7, 'Clay', 9, '[]', '[]')");
  await start();
  await start();
  const dig = (await activities()).find((one) => one.id === 9)!;
  expect(dig).toMatchObject({ ...old, body: ORIGINALS.gathering.body, usual: null, success: { message: "Done.", tool_chance: 3, wait: 0 }, failure: { message: "", tool_chance: 0, wait: 0 } });
  expect((await ruleSets())[0]).toMatchObject({ id: 7, creatures: { types: [], named: [] }, skill_per_level: 0 });
  expect(rows("PRAGMA table_info(gathering_areas)").map((column) => column.name)).toContain("stays");
});

test("both databases get the same columns", () => {
  const names = (sql: string) => sql.slice(sql.indexOf("(") + 1, -1).split(/,\s*(?![^(]*\))/).map((part) => part.trim().split(" ")[0]!).filter((word) => !/^(UNIQUE|PRIMARY|INDEX)/.test(word));
  expect(ACTIVITY_TABLES.mysql.map(names)).toEqual(ACTIVITY_TABLES.sqlite.map(names));
});

test("the setup scripts make them too, after the gathering areas", async () => {
  for (const script of ["database_setup.ts", "database_setup_sqlite.ts"]) {
    const text = await Bun.file(new URL(`../utility/${script}`, import.meta.url)).text();
    expect(text.indexOf("await makeActivityTables(")).toBeGreaterThan(text.indexOf("CREATE TABLE IF NOT EXISTS gathering_areas"));
    expect(text).toContain("rule_id");
  }
});
