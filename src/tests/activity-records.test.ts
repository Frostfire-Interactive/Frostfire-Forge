import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule, standInFor } from "./setup";
import { addStations } from "./station-helpers";

// The profession editor's activities, rule sets and gathering areas: saved, copied, shared, deleted, and kept while
// something uses them. Run against a real (in-memory) SQLite database.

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
const editor = await import("../systems/professioneditor");
const professions = await import("../systems/professions");
const tiles = await import("../systems/activities/tiles");
const { BLANK, ORIGINALS } = await import("../systems/activities/model");
const store = await import("../systems/activities/store");
const gathering = await import("../systems/gathering/areas");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");


const admin = { username: "maker", isAdmin: true };
/** Every map, with its zones. */
let maps: any[] = [];
const WOLF = { id: 30, name: "Wolf", type: "beast", from: 3, to: 6 }, BEAR = { id: 31, name: "Bear", type: "beast", from: 8, to: 8 };
let creatures = [WOLF, BEAR];
const mark = async (tile: number, activity: number, rule_id: number | null, zones = 1) => {
  db.run("INSERT INTO activity_tiles VALUES ('water', ?, ?, ?, ?)", [tile, activity, rule_id, zones]);
  await tiles.forgetMarks();
};
const marks = () => (db.query("SELECT tile_id, activity_id, rule_id, zones FROM activity_tiles ORDER BY tile_id, activity_id").all() as any[]).map((row) => Object.values(row));
let spots: Array<{ x: number; y: number }> | null = [{ x: 1, y: 2 }];
const world = {
  here: "town", isMap: async () => true, creatures: async () => creatures, npcs: async () => [], maps: async () => maps, sprites: async () => [], icons: async () => [], preview: async () => spots,
};
const ask = (type: string, data: any = {}, who: any = admin): Promise<any> => editor.handleEditorPacket(who, `PROFESSION_EDITOR_${type}`, data, world);
const refusal = async (asked: Promise<any>) => { const answer = await asked; return answer.ok ? null : answer.errors[0]; };
const made = async (type: string, data: any) => {
  const answer = await ask(type, data);
  expect(answer.errors).toEqual([]);
  return answer;
};
const profession = async (name: string) => (await made("SAVE_PROFESSION", { name, icon: null, description: "", kind: "secondary", start_skill: 1, ranks: DEFAULT_RANKS, gains: DEFAULT_GAINS })).id as number;
const listOf = async (id: number) => (await professions.professionById(id))!.activities;
const GATHERING = 1, FISHING = 2, CRAFTING = 3;
const rule = (over: Record<string, any> = {}) => ({
  id: null, name: "Iron", activity_id: GATHERING, profession_id: null, required_skill: 0, tools: [], gives: [{ item: "iron ore", chance: 100, min: 1, max: 2, skill: 0 }],
  pick: "one", fail_chance: 0, fail_until: 0, colors: null, xp: 0, xp_gray: true, creatures: { types: [], named: [] }, skill_per_level: 0, ...over,
});
const recipe = (over: Record<string, any> = {}) => ({
  name: "Bar", station: "forge", materials: [{ item: "Iron Ore", quantity: 2 }], result_item: "Iron Bar", result_quantity: 1, profession_id: null, required_skill: 0, learned_by: "known", ...over,
});
const area = (over: Record<string, any> = {}) => ({ id: null, x: 500, y: 500, radius: 128, size: 24, item: "iron ore", rule_id: 1, max_nodes: 6, respawn_min_s: 30, respawn_max_s: 60, enabled: true, stays: false, ...over });

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE permission_types (name TEXT PRIMARY KEY)");
  db.run("INSERT INTO permission_types (name) VALUES ('tools.gathering')");
  db.run("CREATE TABLE permissions (username TEXT PRIMARY KEY, permissions TEXT)");
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  expect(await gathering.ensureGatheringSchema()).toBe(true);
  expect(await store.ensureActivitySchema()).toBe(true);
  await clearCaches();
  await tiles.refreshTiles();
  maps = [];
  creatures = [WOLF, BEAR];
  spots = [{ x: 1, y: 2 }];
});

test("the permission areas had of their own is gone", () => {
  expect(db.query("SELECT name FROM permission_types").all()).toEqual([{ name: "tools.profession_editor" }]);
});

test("every one of them asks for the permission, and is a packet the server takes", async () => {
  const { readFileSync } = await import("node:fs");
  const source = readFileSync(new URL("../socket/handlers/editors.ts", import.meta.url), "utf8");
  for (const type of ["SAVE_ACTIVITY", "RESET_ACTIVITY", "DELETE_ACTIVITY", "ADD_ACTIVITY", "REMOVE_ACTIVITY", "SPLIT_ACTIVITY", "SAVE_RULE", "DELETE_RULE", "SAVE_AREA", "DELETE_AREA", "PREVIEW_AREA"]) {
    expect(await ask(type, { id: 1 }, { username: "nobody" })).toMatchObject({ ok: false, denied: true });
    expect(source).toContain(`case "PROFESSION_EDITOR_${type}":`);
    expect(source).toContain(`"PROFESSION_EDITOR_${type}", `);
  }
});

test("one answer tells the window of everything", async () => {
  const mining = await profession("Mining");
  await made("ADD_ACTIVITY", { profession_id: mining, from: "existing", activity_id: GATHERING });
  await made("SAVE_RULE", rule());
  await made("SAVE_AREA", area());
  const { data } = await ask("LIST");
  expect(data.activities.map(({ name, builtin, used_by }: any) => [name, builtin, used_by])).toEqual([["Crafting", "crafting", []], ["Fishing", "fishing", []], ["Gathering", "gathering", ["Mining"]]]);
  expect(data.rules).toMatchObject([{ name: "Iron", areas: 1 }]);
  expect(data.areas).toMatchObject([{ map: "town", item: "Iron Ore", rule_id: 1 }]);
  expect(data.readyAreas).toBe(true);
  expect(data.animations[0]).toEqual({ value: "cast_*", label: expect.any(String) });
  expect(data.activityTexts.find((text: any) => text.key === "full")).toEqual({ key: "full", text: "Your bags are full." });
  expect(data.limits).toMatchObject({ activity: { steps: 8 }, rule: { gives: 12 }, area: { radiusMin: 32 } });
});

describe("activities", () => {
  const gatheringNow = async () => (await store.activityById(GATHERING))!;

  test("one is changed, and what is wrong is said by its field", async () => {
    const answer = await ask("SAVE_ACTIVITY", { ...(await gatheringNow()), name: "Foraging", reach: 200 });
    expect(answer).toMatchObject({ ok: true, id: GATHERING, played: true });
    expect(await gatheringNow()).toMatchObject({ name: "Foraging", reach: 200, builtin: "gathering", verb: "gather" });
    const bad = await ask("SAVE_ACTIVITY", { ...(await gatheringNow()), reach: 0, steps: [] });
    expect(bad).toMatchObject({ ok: false, errors: ["2 fields need fixing."], fields: { reach: expect.any(String), steps: "Add 1 to 8 steps." } });
    expect(await refusal(ask("SAVE_ACTIVITY", { ...(await gatheringNow()), name: "fishing" }))).toBe("Another activity is called fishing.");
    expect(await refusal(ask("SAVE_ACTIVITY", { ...(await gatheringNow()), id: 99 }))).toBe("That activity does not exist.");
  });

  test("an animation it has stays allowed when the character has it no longer; any other is refused", async () => {
    const held = await gatheringNow(), [step] = held.steps;
    db.run("UPDATE activities SET definition = ? WHERE id = 1", [JSON.stringify({ ...held, steps: [{ ...step, animation: "dig" }] })]);
    await store.forgetActivities();
    expect(await ask("SAVE_ACTIVITY", { ...(await gatheringNow()), reach: 90 })).toMatchObject({ ok: true });
    expect(await ask("SAVE_ACTIVITY", { ...(await gatheringNow()), steps: [{ ...step, animation: "dance" }] })).toMatchObject({ ok: false, fields: { "steps.0.animation": "The character has no such animation." } });
  });

  test("an original is put back to how it played, and keeps its name", async () => {
    await made("SAVE_ACTIVITY", { ...(await gatheringNow()), name: "Foraging", reach: 200, verb: "pick" });
    expect(await ask("RESET_ACTIVITY", { id: GATHERING })).toMatchObject({ ok: true, played: true });
    const { name: _name, ...original } = ORIGINALS.gathering;
    expect(await gatheringNow()).toEqual({ id: GATHERING, name: "Foraging", builtin: "gathering", ...original });
    const mining = await profession("Mining");
    const { id } = await made("ADD_ACTIVITY", { profession_id: mining, from: "blank" });
    expect(await refusal(ask("RESET_ACTIVITY", { id }))).toBe("Mining is not one of the originals.");
  });

  test("a profession is given one there is, a copy, an original or a blank one", async () => {
    const mining = await profession("Mining");
    await made("ADD_ACTIVITY", { profession_id: mining, from: "existing", activity_id: FISHING });
    expect(await refusal(ask("ADD_ACTIVITY", { profession_id: mining, from: "existing", activity_id: FISHING }))).toBe("Mining already has Fishing.");
    await made("SAVE_ACTIVITY", { ...(await gatheringNow()), reach: 200 });
    const copy = await made("ADD_ACTIVITY", { profession_id: mining, from: "copy", activity_id: GATHERING });
    const original = await made("ADD_ACTIVITY", { profession_id: mining, from: "original", original: "gathering" });
    const blank = await made("ADD_ACTIVITY", { profession_id: mining, from: "blank" });
    expect(await listOf(mining)).toEqual([FISHING, copy.id, original.id, blank.id]);
    expect(await store.activityById(copy.id)).toMatchObject({ name: "Gathering (Mining)", reach: 200, builtin: null });
    expect(await store.activityById(original.id)).toMatchObject({ name: "Gathering (Mining) 2", reach: 100, builtin: null });
    expect(await store.activityById(blank.id)).toEqual({ ...BLANK, id: blank.id, name: "Mining", builtin: null });
    expect(await refusal(ask("ADD_ACTIVITY", { profession_id: 99, from: "blank" }))).toBe("That profession does not exist.");
    expect(await refusal(ask("ADD_ACTIVITY", { profession_id: mining, from: "original", original: "toString" }))).toBe("That activity does not exist.");
    expect(await refusal(ask("ADD_ACTIVITY", { profession_id: mining }))).toBe("That activity does not exist.");
  });

  test("one is made that no profession has yet, from a copy, an original or blank", async () => {
    const copy = await made("ADD_ACTIVITY", { profession_id: null, from: "copy", activity_id: GATHERING });
    const original = await made("ADD_ACTIVITY", { profession_id: null, from: "original", original: "gathering" });
    const blank = await made("ADD_ACTIVITY", { profession_id: null, from: "blank" });
    expect((await store.activityById(copy.id))?.name).toBe("Gathering copy");
    expect((await store.activityById(original.id))?.name).toBe("Gathering 2");
    expect(await store.activityById(blank.id)).toEqual({ ...BLANK, id: blank.id, name: "New activity", builtin: null });
    expect(await refusal(ask("ADD_ACTIVITY", { profession_id: null, from: "existing", activity_id: GATHERING }))).toBe("That profession does not exist.");
  });

  test("fishing and crafting are changed, put back, copied, started from and deleted like any other", async () => {
    const angling = await profession("Angling");
    for (const [id, builtin] of [[FISHING, "fishing"], [CRAFTING, "crafting"]] as const) {
      const now = async () => (await store.activityById(id))!;
      await made("SAVE_ACTIVITY", { ...(await now()), verb: "work" });
      expect((await now()).verb).toBe("work");
      await made("RESET_ACTIVITY", { id });
      expect((await now()).verb).toBe(ORIGINALS[builtin].verb);
      const copy = await made("ADD_ACTIVITY", { profession_id: angling, from: "copy", activity_id: id }), original = await made("ADD_ACTIVITY", { profession_id: null, from: "original", original: builtin });
      expect((await store.activityById(copy.id))!.steps).toEqual(ORIGINALS[builtin].steps);
      await made("DELETE_ACTIVITY", { id: original.id });
      await made("DELETE_ACTIVITY", { id });
    }
  });

  test("where one is done stays while rule sets, tiles or recipes are under it", async () => {
    const moved = async (id: number, where: string) => {
      const held = (await store.activityById(id))!, { steps, tool } = ORIGINALS[where === "station" ? "crafting" : "gathering"];
      return (await ask("SAVE_ACTIVITY", { ...held, where, steps, tool })).fields ?? null;
    };
    const { id } = await made("SAVE_RULE", rule({ activity_id: FISHING }));
    expect(await moved(FISHING, "world")).toEqual({ where: "Delete or move what is under it first: the rule set Iron." });
    await made("DELETE_RULE", { id });
    await mark(3, FISHING, null);
    expect(await moved(FISHING, "world")).toEqual({ where: "Delete or move what is under it first: 1 tile." });
    db.run("DELETE FROM activity_tiles");
    await tiles.forgetMarks();
    expect(await moved(FISHING, "world")).toBeNull();
    await made("SAVE_RULE", rule({ activity_id: FISHING }));
    expect((await ask("RESET_ACTIVITY", { id: FISHING })).fields).toEqual({ where: "Delete or move what is under it first: the rule set Iron." });
    await made("SAVE_RECIPE", recipe({ activity_id: CRAFTING }));
    expect(await moved(CRAFTING, "world")).toEqual({ where: "Delete or move what is under it first: the recipe Bar." });
  });

  test("one is deleted once no profession and no rule set uses it", async () => {
    const mining = await profession("Mining");
    const { id } = await made("ADD_ACTIVITY", { profession_id: mining, from: "blank" });
    const ruled = await made("SAVE_RULE", rule({ activity_id: id, profession_id: mining }));
    expect(await refusal(ask("DELETE_ACTIVITY", { id }))).toBe("Mining is used by the profession Mining and the rule set Iron.");
    expect(await refusal(ask("REMOVE_ACTIVITY", { profession_id: mining, activity_id: id }))).toBe("Mining of Mining is used by the rule set Iron.");
    await made("DELETE_RULE", { id: ruled.id });
    await made("REMOVE_ACTIVITY", { profession_id: mining, activity_id: id });
    expect(await listOf(mining)).toEqual([]);
    await made("DELETE_ACTIVITY", { id });
    expect(await store.activityById(id)).toBeNull();
  });

  test("an activity is not taken from a profession with recipes or rule sets under it", async () => {
    const [smithing, angling] = [await profession("Smithing"), await profession("Angling")];
    await made("ADD_ACTIVITY", { profession_id: smithing, from: "existing", activity_id: CRAFTING });
    await made("ADD_ACTIVITY", { profession_id: angling, from: "existing", activity_id: FISHING });
    await made("SAVE_RECIPE", recipe({ profession_id: smithing, learned_by: "skill", activity_id: CRAFTING }));
    await made("SAVE_RULE", rule({ name: "Lake", activity_id: FISHING, profession_id: angling }));
    expect(await refusal(ask("REMOVE_ACTIVITY", { profession_id: smithing, activity_id: CRAFTING }))).toBe("Crafting of Smithing is used by the recipe Bar.");
    expect(await refusal(ask("REMOVE_ACTIVITY", { profession_id: angling, activity_id: FISHING }))).toBe("Fishing of Angling is used by the rule set Lake.");
    expect(await refusal(ask("REMOVE_ACTIVITY", { profession_id: angling, activity_id: GATHERING }))).toBe("Angling does not have Gathering.");
  });

  test("a profession gets its own copy of a shared one, with its own rule sets moved onto it and no other's", async () => {
    const [mining, herbs] = [await profession("Mining"), await profession("Herbalism")];
    for (const id of [mining, herbs]) await made("ADD_ACTIVITY", { profession_id: id, from: "existing", activity_id: GATHERING });
    const iron = await made("SAVE_RULE", rule({ profession_id: mining })), leaf = await made("SAVE_RULE", rule({ name: "Leaf", profession_id: herbs })), free = await made("SAVE_RULE", rule({ name: "Free" }));
    const split = await ask("SPLIT_ACTIVITY", { profession_id: mining, activity_id: GATHERING });
    expect(split).toMatchObject({ ok: true, played: true });
    const under = async (id: number) => (await store.ruleSetById(id))!.activity_id;
    expect([await under(iron.id), await under(leaf.id), await under(free.id)]).toEqual([split.id, GATHERING, GATHERING]);
    expect([await listOf(mining), await listOf(herbs)]).toEqual([[split.id], [GATHERING]]);
    expect(await store.activityById(split.id)).toMatchObject({ name: "Gathering (Mining)", builtin: null });
  });

  test("a copy of one on tiles takes its tiles along, and works by zones wherever the other does", async () => {
    const [angling, diving] = [await profession("Angling"), await profession("Diving")];
    for (const id of [angling, diving]) await made("ADD_ACTIVITY", { profession_id: id, from: "existing", activity_id: FISHING });
    const [lake, reef] = [await made("SAVE_RULE", rule({ name: "Lake", activity_id: FISHING, profession_id: angling })), await made("SAVE_RULE", rule({ name: "Reef", activity_id: FISHING, profession_id: diving }))];
    await mark(1, FISHING, lake.id, 0), await mark(2, FISHING, lake.id), await mark(3, FISHING, reef.id), await mark(4, FISHING, reef.id, 0), await mark(5, FISHING, null);
    const { id } = await made("SPLIT_ACTIVITY", { profession_id: angling, activity_id: FISHING });
    expect(marks()).toEqual([
      [1, id, lake.id, 0], [2, FISHING, null, 1], [2, id, lake.id, 1], [3, FISHING, reef.id, 1], [3, id, null, 1], [4, FISHING, reef.id, 0], [5, FISHING, null, 1], [5, id, null, 1],
    ]);
    expect(tiles.allMarks().water!["1"]).toEqual([{ activity: id, rule: lake.id, zones: false }]);
    // with nothing left under the shared one, none of its tiles stay behind
    await made("SPLIT_ACTIVITY", { profession_id: diving, activity_id: FISHING });
    expect(marks().some(([, activity]) => activity === FISHING)).toBe(false);
  });

  test("a copy of crafting takes the profession's recipes along", async () => {
    const [smithing, sewing] = [await profession("Smithing"), await profession("Sewing")];
    for (const id of [smithing, sewing]) {
      await made("ADD_ACTIVITY", { profession_id: id, from: "existing", activity_id: CRAFTING });
      await made("SAVE_RECIPE", recipe({ name: `Bar ${id}`, profession_id: id, learned_by: "skill", activity_id: CRAFTING }));
    }
    const { id } = await made("SPLIT_ACTIVITY", { profession_id: smithing, activity_id: CRAFTING });
    expect((await crafting.recipes()).map((one) => one.activity_id)).toEqual([id, CRAFTING]);
  });
});

describe("rule sets", () => {
  test("one is saved with its items as they are spelled, changed, and deleted once no area goes by it", async () => {
    const answer = await ask("SAVE_RULE", rule({ tools: ["iron sword"], xp: 5, xp_gray: false }));
    expect(answer).toMatchObject({ ok: true, played: true });
    expect(await store.ruleSetById(answer.id)).toEqual({ ...rule({ tools: ["Iron Sword"], xp: 5, xp_gray: false }), id: answer.id, gives: [{ item: "Iron Ore", chance: 100, min: 1, max: 2, skill: 0 }] } as any);
    await made("SAVE_RULE", rule({ id: answer.id, name: "Iron Vein", pick: "each" }));
    expect(await store.ruleSets()).toMatchObject([{ id: answer.id, name: "Iron Vein", pick: "each" }]);
    await made("SAVE_AREA", area({ rule_id: answer.id }));
    expect(await refusal(ask("DELETE_RULE", { id: answer.id }))).toBe("Iron Vein is used by 1 gathering area.");
    await made("DELETE_AREA", { id: 1 });
    expect(await refusal(ask("SAVE_RULE", rule({ id: answer.id, activity_id: FISHING })))).toBeNull();
    await mark(3, FISHING, answer.id), await mark(4, FISHING, answer.id);
    maps = [{ name: "overworld", zones: [{ name: "Harbor", rules: [answer.id] }, { name: "Bay", rules: [99] }] }];
    expect((await ask("LIST")).data.rules).toMatchObject([{ areas: 0, tiles: 2, zones: ["Harbor on overworld"] }]);
    expect(await refusal(ask("DELETE_RULE", { id: answer.id }))).toBe("Iron is used by the zone Harbor on overworld and 2 tiles.");
    expect(await refusal(ask("SAVE_RULE", rule({ id: answer.id, activity_id: GATHERING })))).toBe("Iron is used by the zone Harbor on overworld and 2 tiles.");
    expect(await refusal(ask("DELETE_ACTIVITY", { id: FISHING }))).toBe("Fishing is used by the rule set Iron and 2 tiles.");
    db.run("DELETE FROM activity_tiles");
    maps = [];
    await made("DELETE_RULE", { id: answer.id });
    expect(await store.ruleSets()).toEqual([]);
  });

  test("what cannot be one is refused", async () => {
    const mining = await profession("Mining");
    await made("SAVE_RULE", rule());
    expect(await ask("SAVE_RULE", rule({ gives: [{ item: "Gold", chance: 100, min: 1, max: 1, skill: 0 }] }))).toMatchObject({ ok: false, fields: { "gives.0.item": "There is no item called Gold." } });
    expect(await ask("SAVE_RULE", rule({ name: "iron" }))).toMatchObject({ ok: false, errors: ["Gathering already has a rule set called iron."], fields: { name: expect.any(String) } });
    expect(await refusal(ask("SAVE_RULE", rule({ name: "Coal", profession_id: mining })))).toBe("Mining does not have Gathering.");
    expect(await refusal(ask("SAVE_RULE", rule({ id: 99 })))).toBe("That rule set does not exist.");
    expect(await ask("SAVE_RULE", rule({ name: "Coal", activity_id: CRAFTING }))).toMatchObject({ ok: false, fields: { activity_id: "Crafting goes by recipes, not rule sets." } });
  });
});

describe("what is done on dead creatures", () => {
  const skinning = async () => {
    const { id } = await made("ADD_ACTIVITY", { profession_id: null, from: "blank" });
    await made("SAVE_ACTIVITY", { ...(await store.activityById(id)), name: "Skin", where: "creatures", body: { looted: false, who: "group", stays: 5000, goes: false } });
    return id as number;
  };

  test("keeps its settings for the body", async () => {
    expect(await store.activityById(await skinning())).toMatchObject({ where: "creatures", body: { looted: false, who: "group", stays: 5000, goes: false } });
  });

  test("has rule sets for types and for creatures by name, which the window can pick from", async () => {
    const activity_id = await skinning();
    expect((await ask("LIST")).data.creatures).toEqual([BEAR, WOLF]);
    const on = { types: [{ type: "beast", from: 1, to: 10 }], named: [30] };
    const { id } = await made("SAVE_RULE", rule({ activity_id, creatures: on }));
    expect(await store.ruleSetById(id)).toMatchObject({ creatures: on });
    expect((await ask("SAVE_RULE", rule({ id, activity_id, creatures: { types: [], named: [99] } }))).fields).toEqual({ "creatures.named.0": "That creature does not exist." });
  });

  test("a creature that was deleted stays in the rule set that names it, which can still be saved, and in no other", async () => {
    const activity_id = await skinning(), on = { types: [], named: [30, 31] };
    const { id } = await made("SAVE_RULE", rule({ activity_id, creatures: on }));
    creatures = [BEAR];
    await made("SAVE_RULE", rule({ id, activity_id, name: "Hides", creatures: on }));
    expect((await store.ruleSetById(id))!.creatures).toEqual(on);
    expect((await ask("SAVE_RULE", rule({ activity_id, name: "Other", creatures: on }))).fields).toEqual({ "creatures.named.0": "That creature does not exist." });
  });

  test("no area takes its rule sets", async () => {
    const { id } = await made("SAVE_RULE", rule({ activity_id: await skinning(), creatures: { types: [], named: [30] } }));
    expect((await ask("SAVE_AREA", area({ rule_id: id }))).fields).toEqual({ rule_id: "That is not a rule set of something done in the world." });
  });
});

describe("what is done anywhere", () => {
  const writing = async (profession_id: number | null = null) => {
    const { id } = await made("ADD_ACTIVITY", { profession_id, from: "blank" });
    await made("SAVE_ACTIVITY", { ...(await store.activityById(id)), name: "Write", where: "anywhere" });
    return id as number;
  };
  const usual = async (id: number, rule_id: unknown) => ask("SAVE_ACTIVITY", { ...(await store.activityById(id)), usual: rule_id });
  const usualOf = async (id: number) => (await store.activityById(id))!.usual;

  test("its usual rule set is one of its own", async () => {
    const id = await writing(), own = await made("SAVE_RULE", rule({ activity_id: id })), other = await made("SAVE_RULE", rule());
    for (const wrong of [other.id, 99]) expect((await usual(id, wrong)).fields).toEqual({ usual: "Pick one of its own rule sets." });
    expect(await usual(id, own.id)).toMatchObject({ ok: true });
    expect(await usualOf(id)).toBe(own.id);
    expect((await ask("LIST")).data.rules.map((one: any) => one.usual)).toEqual([["Write"], []]);
  });

  test("a rule set that is the usual one is not deleted, and does not go to another activity", async () => {
    const id = await writing(), own = await made("SAVE_RULE", rule({ activity_id: id }));
    await usual(id, own.id);
    expect(await refusal(ask("DELETE_RULE", { id: own.id }))).toBe("Iron is used by the activity Write.");
    expect(await refusal(ask("SAVE_RULE", rule({ id: own.id })))).toBe("Iron is used by the activity Write.");
    expect((await ask("SAVE_ACTIVITY", { ...(await store.activityById(id)), where: "world" })).fields).toEqual({ where: "Delete or move what is under it first: the rule set Iron." });
    await usual(id, null);
    await made("DELETE_RULE", { id: own.id });
  });

  test("a copy has none, and a split takes it along when that rule set is the profession's", async () => {
    const [scribing, spying] = [await profession("Scribing"), await profession("Spying")], id = await writing(scribing);
    await made("ADD_ACTIVITY", { profession_id: spying, from: "existing", activity_id: id });
    const letters = await made("SAVE_RULE", rule({ name: "Letters", activity_id: id, profession_id: scribing }));
    await made("SAVE_RULE", rule({ name: "Ciphers", activity_id: id, profession_id: spying }));
    await usual(id, letters.id);
    const copy = await made("ADD_ACTIVITY", { profession_id: null, from: "copy", activity_id: id });
    expect([await usualOf(copy.id), await usualOf(id)]).toEqual([null, letters.id]);
    const spies = await made("SPLIT_ACTIVITY", { profession_id: spying, activity_id: id });
    expect([await usualOf(spies.id), await usualOf(id)]).toEqual([null, letters.id]);
    const scribes = await made("SPLIT_ACTIVITY", { profession_id: scribing, activity_id: id });
    expect([await usualOf(scribes.id), await usualOf(id)]).toEqual([letters.id, null]);
  });

  test("where it is done does not change to dead creatures or back while it has rule sets", async () => {
    const id = await writing();
    await made("SAVE_RULE", rule({ activity_id: id }));
    expect((await ask("SAVE_ACTIVITY", { ...(await store.activityById(id)), where: "creatures" })).fields).toEqual({ where: "Delete or move what is under it first: the rule set Iron." });
  });
});

describe("gathering areas", () => {
  beforeEach(async () => { await made("SAVE_RULE", rule()); });
  const all = () => gathering.allAreas();

  test("a new one is on the admin's map; one there is stays on its own", async () => {
    expect(await ask("SAVE_AREA", area())).toMatchObject({ ok: true, id: 1, played: true });
    db.run("INSERT INTO gathering_areas (map, x, y, item, rule_id) VALUES ('cave', 5, 5, 'Coal', 1)");
    await gathering.forgetAreas();
    await made("SAVE_AREA", area({ id: 2, item: "Coal", max_nodes: 9 }));
    const { id: _id, rule_id, ...rest } = area({ item: "Iron Ore" });
    expect(await all()).toEqual([{ ...rest, id: 1, map: "town", rule_id }, expect.objectContaining({ id: 2, map: "cave", item: "Coal", max_nodes: 9 })] as any);
    await made("DELETE_AREA", { id: 2 });
    expect((await all()).map((one) => one.id)).toEqual([1]);
    expect(await refusal(ask("SAVE_AREA", area({ id: 42 })))).toBe("That area does not exist any more.");
    expect(await refusal(ask("DELETE_AREA", { id: 42 }))).toBe("That area does not exist any more.");
  });

  test("what cannot be one is refused by its field", async () => {
    await made("SAVE_RULE", rule({ name: "Pond", activity_id: FISHING }));
    const wrong = async (over: Record<string, any>) => Object.keys((await ask("SAVE_AREA", area(over))).fields ?? {});
    for (const [over, field] of [
      [{ item: "Gold Bar" }, "item"], [{ item: "" }, "item"], [{ radius: 10 }, "radius"], [{ max_nodes: 999 }, "max_nodes"], [{ x: 1.5 }, "x"], [{ size: 4 }, "size"], [{ size: 300 }, "size"],
      [{ respawn_min_s: 60, respawn_max_s: 30 }, "respawn_max_s"], [{ rule_id: 9 }, "rule_id"], [{ rule_id: null }, "rule_id"], [{ rule_id: 2 }, "rule_id"],
    ] as const) expect(await wrong(over), JSON.stringify(over)).toEqual([field]);
    expect(await all()).toEqual([]);
    await made("SAVE_AREA", area({ size: undefined }));
    expect((await all())[0]!.size).toBe(gathering.DEFAULT_SIZE);
  });

  test("one with no radius is an object: one thing, whatever count was sent, that may stay once it is used", async () => {
    await made("SAVE_AREA", area({ radius: 0, max_nodes: 9, stays: true }));
    expect((await all())[0]).toMatchObject({ radius: 0, max_nodes: 1, stays: true });
    expect(Object.keys((await ask("SAVE_AREA", area({ radius: 31 }))).fields ?? {})).toEqual(["radius"]);
    expect(Object.keys((await ask("SAVE_AREA", area({ radius: null }))).fields ?? {})).toEqual(["radius"]);
  });

  test("a preview shows where the nodes would stand, on the admin's own map", async () => {
    expect(await ask("PREVIEW_AREA", area({ max_nodes: 3 }))).toEqual({ kind: "preview", spots: [{ x: 1, y: 2 }], wanted: 3, note: "Only 1 of 3 nodes fit: the area has no more free walkable tiles." });
    db.run("INSERT INTO gathering_areas (map, x, y, item, rule_id) VALUES ('cave', 5, 5, 'Coal', 1)");
    await gathering.forgetAreas();
    expect(await refusal(ask("PREVIEW_AREA", area({ id: 1 })))).toBe("Go to cave to see where its nodes would stand.");
    spots = null;
    expect(await refusal(ask("PREVIEW_AREA", area()))).toBe("town has no collision data, so nodes cannot be placed on it.");
  });
});

test("a recipe names an activity done at stations, of its profession when it has one", async () => {
  const smithing = await profession("Smithing");
  const save = (over: Record<string, any>) => refusal(ask("SAVE_RECIPE", recipe(over)));
  expect(await save({ activity_id: GATHERING })).toBe("Gathering is not done at stations.");
  expect(await save({ activity_id: 99 })).toBe("That activity does not exist.");
  expect(await save({ profession_id: smithing, learned_by: "skill", activity_id: CRAFTING })).toBe("Smithing does not have Crafting.");
  expect(await save({ activity_id: CRAFTING })).toBeNull();
  expect((await ask("LIST")).data.recipes).toMatchObject([{ name: "Bar", activity_id: CRAFTING }]);
});
