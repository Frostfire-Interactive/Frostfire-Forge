import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule, standInFor } from "./setup";
import { addStations } from "./station-helpers";

// The profession editor's professions and kinds of station: saved, deleted, and kept while something uses
// them. Run against a real (in-memory) SQLite database.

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
const gathering = await import("../systems/gathering/areas");
const { ensureActivitySchema, forgetActivities } = await import("../systems/activities/store");
const { stationKinds } = await import("../systems/stationkinds");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");


const COLUMNS = ["name", "quality", "type", "description", "icon", "stat_armor", "stat_damage", "stat_healing", "stat_critical_chance", "stat_critical_damage", "stat_health", "stat_stamina", "stat_avoidance", "level_requirement", "equipable", "equipment_slot", "sell_price", "buy_price", "restore_health", "restore_stamina", "no_combat", "teleports_home", "soulbound", "sprite_sheet", "binding", "sellable", "teaches_recipe"];
const admin = { username: "maker", isAdmin: true };
const npcs: any[] = [];
const maps: any[] = [];
const world = {
  here: "town", isMap: async (map: string) => map === "town" || map === "cave",
  creatures: async () => [], npcs: async () => npcs, maps: async () => maps, sprites: async () => [{ name: "altar", image: "/sprite?name=altar" }], icons: async () => [{ name: "anvil", image: "/icon?name=anvil" }], preview: async () => null,
};
const ask = (type: string, data: any = {}, who: any = admin) => editor.handleEditorPacket(who, type, data, world);
const recipe = (over: Record<string, any> = {}) => ({
  name: "Iron Bar", station: "forge", materials: [{ item: "Iron Ore", quantity: 2 }], result_item: "Iron Bar", result_quantity: 1, profession_id: null, required_skill: 0, learned_by: "known", train_cost: 0, colors: null, tools: [], craft_ms: 0, ...over,
});
const startingItems = assets.get("items");

beforeEach(async () => {
  db = new Database(":memory:");
  db.run(`CREATE TABLE items (id INTEGER PRIMARY KEY AUTOINCREMENT, ${COLUMNS.map((c) => `${c} ${c === "name" ? "TEXT UNIQUE" : ""}`).join(", ")})`);
  db.run("CREATE TABLE permission_types (name TEXT PRIMARY KEY)");
  db.run("CREATE TABLE permissions (username TEXT PRIMARY KEY, permissions TEXT)");
  assets.set("items", structuredClone(startingItems));
  for (const held of startingItems) db.run("INSERT INTO items (name, type) VALUES (?, ?)", [held.name, held.type]);
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  expect(await gathering.ensureGatheringSchema()).toBe(true);
  expect(await ensureActivitySchema()).toBe(true);
  await clearCaches();
  npcs.length = maps.length = 0;
  await crafting.forgetRecipes();
  await crafting.forgetStations();
});

const profession = (over: Record<string, any> = {}) => ({ name: "Smithing", icon: "anvil", description: "Metal.", kind: "primary", start_skill: 1, ranks: DEFAULT_RANKS, gains: DEFAULT_GAINS, ...over });
const refusal = async (asked: Promise<any>) => { const answer = await asked; return answer.ok ? null : answer.errors[0]; };
const smithing = async (over: Record<string, any> = {}) => {
  const saved: any = await ask("PROFESSION_EDITOR_SAVE_PROFESSION", profession(over));
  expect(saved.errors).toEqual([]);
  return (await professions.professions()).find((p) => p.name === (over.name ?? "Smithing"))!;
};
const data = async () => { const answer: any = await ask("PROFESSION_EDITOR_LIST"); return answer.data as import("../systems/professioneditor").EditorData; };

describe("every record asks for the permission", () => {
  test("and nothing is written without it", async () => {
    for (const type of ["SAVE_PROFESSION", "DELETE_PROFESSION", "SAVE_STATION_KIND", "DELETE_STATION_KIND"]) {
      expect(await ask(`PROFESSION_EDITOR_${type}`, { ...profession(), id: "forge", label: "X", size: 32 }, { username: "nobody" })).toMatchObject({ ok: false, denied: true });
    }
    expect(await professions.professions()).toEqual([]);
    expect((await stationKinds()).length).toBe(6);
  });
});

describe("professions", () => {
  test("saved, renamed and listed with who trains them and how many have them", async () => {
    const made = await smithing();
    expect(made).toMatchObject({ name: "Smithing", icon: "anvil", description: "Metal.", kind: "primary", start_skill: 1, ranks: DEFAULT_RANKS, gains: DEFAULT_GAINS });
    expect(await ask("PROFESSION_EDITOR_SAVE_PROFESSION", profession({ id: made.id, name: "Blacksmithing", kind: "secondary" }))).toMatchObject({ ok: true, recipesChanged: true });
    db.run("INSERT INTO character_professions (username, profession_id) VALUES ('hero', ?), ('rogue', ?)", [made.id, made.id]);
    npcs.push({ id: 1, name: "Thorn", map: "town", trainer_profession: made.id }, { id: 2, name: "Bree", map: "town", trainer_profession: null });
    expect((await data()).professions).toEqual([{ ...made, name: "Blacksmithing", kind: "secondary", trainers: ["Thorn"], players: 2 }]);
  });

  test("what cannot be one is refused", async () => {
    await smithing();
    const save = (over: any) => refusal(ask("PROFESSION_EDITOR_SAVE_PROFESSION", profession({ name: "Tailoring", ...over })));
    expect(await save({ name: " " })).toBe("A profession needs a name.");
    expect(await save({ name: "smithing" })).toBe("Another profession is called smithing.");
    expect(await save({ id: 99 })).toBe("That profession does not exist.");
    expect(await save({ ranks: [] })).toBe("A profession needs at least one rank.");
    expect(await save({ gains: {} })).toBe("The skill gain of orange is missing.");
    expect(await save({ start_skill: 76 })).toBe("The skill it starts with is 0 to 75, what its first rank reaches.");
    expect((await professions.professions()).length).toBe(1);
  });

  test("ranks may reach less than a recipe needs, and it is said", async () => {
    const made = await smithing();
    const steel = { profession_id: made.id, learned_by: "trainer", required_skill: 200 };
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ ...steel, name: "Steel" }));
    const lower = () => ask("PROFESSION_EDITOR_SAVE_PROFESSION", profession({ id: made.id, ranks: DEFAULT_RANKS.slice(0, 2) }));
    expect(await lower()).toMatchObject({ ok: true, notes: ["1 recipe needs more skill than Smithing now reaches."] });
    expect((await crafting.recipes())[0]!.required_skill).toBe(200);
    await smithing({ id: made.id });
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ ...steel, name: "Mithril" }));
    expect(await lower()).toMatchObject({ ok: true, notes: ["2 recipes need more skill than Smithing now reaches."] });
  });

  test("deleted with the skill players have in it, and not while something uses it", async () => {
    const made = await smithing();
    const remove = () => ask("PROFESSION_EDITOR_DELETE_PROFESSION", { id: made.id });
    db.run("INSERT INTO character_professions (username, profession_id) VALUES ('hero', ?), ('hero', 77)", [made.id]);
    expect(await professions.skillIn("hero", made.id)).toBe(1);
    npcs.push({ id: 1, name: "Thorn", map: "town", trainer_profession: made.id });
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ profession_id: made.id, learned_by: "trainer" }));
    expect(await refusal(remove())).toBe("Smithing is used by the recipe Iron Bar and the trainer Thorn.");
    npcs.length = 0;
    await ask("PROFESSION_EDITOR_DELETE_RECIPE", { id: (await crafting.recipes())[0]!.id });
    for (const name of ["Iron", "Coal"]) db.run("INSERT INTO activity_rules (name, activity_id, profession_id, tools, gives) VALUES (?, 1, ?, '[]', '[]')", [name, made.id]);
    await forgetActivities();
    await clearCaches();
    expect(await refusal(remove())).toBe("Smithing is used by the rule sets Coal and Iron.");
    db.run("DELETE FROM activity_rules");
    await forgetActivities();
    await clearCaches();
    expect(await remove()).toMatchObject({ ok: true, skillsGone: true });
    expect(await professions.professions()).toEqual([]);
    expect(db.query("SELECT profession_id FROM character_professions").all()).toEqual([{ profession_id: 77 }]);
    expect(await professions.skillIn("hero", made.id)).toBeNull();
    expect(await refusal(remove())).toBe("That profession does not exist.");
  });
});

describe("kinds of station", () => {
  test("made with an id from its name, which a new name leaves as it is", async () => {
    expect(await ask("PROFESSION_EDITOR_SAVE_STATION_KIND", { id: null, label: "Rune Altar", sprite: "altar", size: 48 })).toMatchObject({ ok: true });
    expect((await stationKinds()).find((kind) => kind.id === "rune_altar")).toEqual({ id: "rune_altar", label: "Rune Altar", sprite: "altar", size: 48 });
    await ask("PROFESSION_EDITOR_SAVE_STATIONS", { map: "cave", stations: [{ x: 1, y: 2, station: "rune_altar" }] });
    expect(await ask("PROFESSION_EDITOR_SAVE_STATION_KIND", { id: "rune_altar", label: "Altar", sprite: null, size: 64 })).toMatchObject({ ok: true, changedMaps: ["cave"] });
    expect((await data()).stationKinds.find((kind) => kind.id === "rune_altar")).toEqual({ id: "rune_altar", label: "Altar", sprite: null, size: 64, maps: ["cave"] });
    expect(await refusal(ask("PROFESSION_EDITOR_SAVE_STATION_KIND", { id: null, label: "forge", size: 32 }))).toBe("Another station is called forge.");
    expect(await refusal(ask("PROFESSION_EDITOR_SAVE_STATION_KIND", { id: "oven", label: "Oven", size: 32 }))).toBe("That station does not exist.");
    expect(await refusal(ask("PROFESSION_EDITOR_SAVE_STATION_KIND", { id: null, label: "Oven", size: 5 }))).toBe("A station is 16 to 256 px.");
  });

  test("not deleted while a recipe or a map has it", async () => {
    const remove = () => ask("PROFESSION_EDITOR_DELETE_STATION_KIND", { id: "forge" });
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ name: "Steel Bar" }));
    await ask("PROFESSION_EDITOR_SAVE_STATIONS", { map: "town", stations: [{ x: 1, y: 2, station: "forge" }] });
    expect(await refusal(remove())).toBe("Forge is used by the recipe Steel Bar and on the map town.");
    await ask("PROFESSION_EDITOR_DELETE_RECIPE", { id: (await crafting.recipes())[0]!.id });
    expect(await refusal(remove())).toBe("Forge is used on the map town.");
    await ask("PROFESSION_EDITOR_SAVE_STATIONS", { map: "town", stations: [] });
    expect(await remove()).toMatchObject({ ok: true });
    expect((await stationKinds()).some((kind) => kind.id === "forge")).toBe(false);
    expect(await refusal(remove())).toBe("That station does not exist.");
  });
});

test("the editor is sent what its pickers need", async () => {
  expect(await data()).toMatchObject({
    sprites: [{ name: "altar" }], icons: [{ name: "anvil" }], primaryMax: 2,
    defaults: { ranks: DEFAULT_RANKS, gains: DEFAULT_GAINS },
    limits: { materialsMax: 8, toolsMax: 4, craftMsMax: 60000, ranksMax: 50, stationSizeMin: 16, stationSizeMax: 256 },
  });
});

test("another game server reads every list again, and the skill of players when a profession is gone", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const handler = readFileSync(join(import.meta.dir, "../socket/handlers/editors.ts"), "utf8").replace(/\r\n/g, "\n");
  const peers = handler.slice(handler.indexOf('onPeerNews("crafting"'), handler.indexOf("type ChunkAt"));
  for (const read of ["forgetRecipes()", "forgetStations()", "forgetProfessions()", "forgetStationKinds()", "forgetActivities()", 'dropAllRows("character_professions")']) expect(peers).toContain(read);
  expect(handler).toContain('tellPeers("crafting", { maps, skillsGone: result.skillsGone === true, by: currentPlayer.username })');
});
