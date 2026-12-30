import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { characterDatabaseModule, standInFor } from "./setup";
import { addStations } from "./station-helpers";

// The profession editor: recipes saved, renamed and deleted, the options of the item a recipe makes, the recipe item that
// teaches a recipe to be learned, and the stations placed on a map. Run against a real (in-memory) SQLite database.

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
const { ensureGatheringSchema } = await import("../systems/gathering/areas");
const { ensureActivitySchema } = await import("../systems/activities/store");
const editor = await import("../systems/professioneditor");


const COLUMNS = ["name", "quality", "type", "description", "icon", "stat_armor", "stat_damage", "stat_healing", "stat_critical_chance", "stat_critical_damage", "stat_health", "stat_mana", "stat_avoidance", "stat_resilience", "level_requirement", "equipable", "equipment_slot", "sell_price", "buy_price", "restore_health", "restore_mana", "no_combat", "teleports_home", "soulbound", "sprite_sheet", "binding", "sellable", "teaches_recipe", "effect_seconds", "effect_group"];
const admin = { username: "maker", isAdmin: true };
const world = { here: "town", isMap: async (map: string) => map === "town" || map === "cave", creatures: async () => [], npcs: async () => [], maps: async () => [], sprites: async () => [], icons: async () => [], preview: async () => null, };
const ask = (type: string, data: any = {}, who: any = admin) => editor.handleEditorPacket(who, type, data, world);
const recipe = (over: Record<string, any> = {}) => ({
  name: "Iron Bar", station: "forge", materials: [{ item: "Iron Ore", quantity: 2 }], result_item: "Iron Bar", result_quantity: 1, profession_id: null, required_skill: 0, learned_by: "known", train_cost: 0, colors: null, tools: [], craft_ms: 0, ...over,
});
const itemNamed = async (name: string) => ((await assetCache.get("items")) as Item[]).find((i) => i.name === name);
const { default: assetCache } = await import("../services/assetCache");
const { packetManager } = await import("../socket/packet_manager");
const decode = (packets: any[]) => JSON.parse(new TextDecoder().decode(packets[0]));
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
  expect(await ensureGatheringSchema()).toBe(true);
  expect(await ensureActivitySchema()).toBe(true);
  await clearCaches();
  await crafting.forgetRecipes();
  await crafting.forgetStations();
});

describe("who may use the profession editor", () => {
  test("an admin, or one holding its permission; nobody else, and no guest", async () => {
    expect(await editor.canUseEditor(admin)).toBe(true);
    expect(await editor.canUseEditor({ username: "guest", isAdmin: true, isGuest: true })).toBe(false);
    expect(editor.EDITOR_PERMISSIONS).toEqual(["tools.profession_editor", "tools.*", "server.admin", "server.*"]);
    expect(editor.mayHaveEditorOpen({ permissions: ["tools.profession_editor"] })).toBe(true);
    expect(editor.mayHaveEditorOpen({ permissions: ["tools.item_editor"] })).toBe(false);
  });

  test("anyone else is refused and nothing is saved", async () => {
    const answer = await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe(), { username: "nobody" });
    expect(answer).toMatchObject({ kind: "result", ok: false, denied: true, errors: [editor.DENIED] });
    expect(await crafting.recipes()).toEqual([]);
  });
});

describe("opening the window", () => {
  const grant = (username: string, held: string) => {
    db.run("INSERT INTO permissions (username, permissions) VALUES (?, ?)", [username, held]);
    return { username };
  };

  test("only its own permission opens it: not the one areas used to have", async () => {
    expect(await editor.canUseEditor(grant("crafter", "tools.profession_editor"))).toBe(true);
    expect(await editor.canUseEditor(grant("builder", "tools.*"))).toBe(true);
    expect(await editor.canUseEditor(grant("planter", "tools.gathering"))).toBe(false);
    expect(await ask("PROFESSION_EDITOR_SAVE_AREA", {}, { username: "planter" })).toMatchObject({ ok: false, denied: true });
  });

  test("/professions is the only command for it", () => {
    const commands = readFileSync(new URL("../socket/handlers/commands.ts", import.meta.url), "utf8");
    expect(commands).toContain('case "PROFESSIONS":');
    expect(commands).not.toMatch(/case "(CRAFTING|GATHERING)":/);
  });

  test("the staff bar has its button for who may use it", async () => {
    const { staffToolsFor } = await import("../systems/stafftools");
    const toolsOf = async (username: string, held: string) => staffToolsFor({ ...grant(username, held), permissions: [held] });
    expect(await toolsOf("crafter", "tools.profession_editor")).toEqual(["profession_editor"]);
    expect(await toolsOf("planter", "tools.gathering")).toEqual([]);
  });

  test("the command opens it", () => {
    expect(decode(packetManager.toggleProfessionEditor())).toEqual({ type: "TOGGLE_PROFESSION_EDITOR", data: null });
  });
});

describe("recipes", () => {
  test("saved, renamed and deleted", async () => {
    const saved = await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe());
    expect(saved).toMatchObject({ kind: "result", ok: true, recipesChanged: true });
    const [made] = await crafting.recipes();
    expect(made).toMatchObject(recipe());
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ id: made.id, name: "Bar of Iron" }))).toMatchObject({ ok: true });
    expect((await crafting.recipes()).map((r) => [r.id, r.name])).toEqual([[made.id, "Bar of Iron"]]);
    expect(await ask("PROFESSION_EDITOR_DELETE_RECIPE", { id: made.id })).toMatchObject({ ok: true, recipesChanged: true });
    expect(await crafting.recipes()).toEqual([]);
  });

  test("a recipe that cannot be read, or a name another recipe has, is refused", async () => {
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ materials: [] }))).toMatchObject({ ok: false, errors: ["A recipe needs 1 to 8 materials."] });
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe());
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ name: "iron bar" }))).toMatchObject({ ok: false, errors: ["Another recipe is called iron bar."] });
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ id: 999 }))).toMatchObject({ ok: false, errors: ["That recipe does not exist."] });
  });

  test("deleting a recipe forgets who knew it", async () => {
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ learned_by: "item" }));
    const [made] = await crafting.recipes();
    db.run("INSERT INTO crafting_known (username, recipe_id) VALUES ('hero', ?)", [made.id]);
    await ask("PROFESSION_EDITOR_DELETE_RECIPE", { id: made.id });
    expect(db.query("SELECT * FROM crafting_known").all()).toEqual([]);
  });

  test("saving writes the options of the item it makes", async () => {
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ result_item: "Iron Sword", result_sellable: false, result_binding: "equip" }));
    expect(await itemNamed("Iron Sword")).toMatchObject({ sellable: false, binding: "equip", soulbound: false });
    expect(db.query("SELECT sellable, binding FROM items WHERE name = 'Iron Sword'").get()).toEqual({ sellable: 0, binding: "equip" });
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ name: "Other", result_binding: "always" }))).toMatchObject({ ok: false, errors: ["Binding is not valid."] });
  });

  test("a recipe to be learned gets its recipe item, once", async () => {
    const saved = await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ learned_by: "item" }));
    const [made] = await crafting.recipes();
    expect(saved).toMatchObject({ ok: true, notes: ["Made the item Recipe: Iron Bar, which teaches it."] });
    expect(await itemNamed("Recipe: Iron Bar")).toMatchObject({ type: "consumable", teaches_recipe: made.id });
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ id: made.id, learned_by: "item" }));
    expect(((await assetCache.get("items")) as Item[]).filter((i) => i.name.startsWith("Recipe:")).length).toBe(1);
  });

  test("or teaches through the consumable picked for it", async () => {
    assets.set("items", [...assets.get("items"), item("Old Scroll", { type: "consumable" })]);
    db.run("INSERT INTO items (name, type) VALUES ('Old Scroll', 'consumable')");
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ learned_by: "item", recipe_item: "Old Scroll" }));
    const [made] = await crafting.recipes();
    expect(await itemNamed("Old Scroll")).toMatchObject({ teaches_recipe: made.id });
    expect(await itemNamed("Recipe: Iron Bar")).toBeUndefined();
    expect(await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ id: made.id, learned_by: "item", recipe_item: "Iron Ore" }))).toMatchObject({ ok: false, errors: ["The recipe item must be a consumable."] });
  });

  test("the editor is told the options of every item that does not sell, or binds", async () => {
    const items = (await assetCache.get("items")) as Item[];
    await assetCache.set("items", [...items, item("Old Rod", { soulbound: 1 as any, binding: "none" }), item("Keepsake", { sellable: false })]);
    const listed = await ask("PROFESSION_EDITOR_LIST");
    await assetCache.set("items", items);
    if (listed.kind !== "data") throw new Error("no data");
    const named = (name: string) => listed.data.itemOptions.find((held) => held.name === name);
    expect(named("Old Rod")).toEqual({ name: "Old Rod", sellable: true, binding: "soulbound" });
    expect(named("Ward Ring")).toEqual({ name: "Ward Ring", sellable: true, binding: "equip" });
    expect(named("Keepsake")).toEqual({ name: "Keepsake", sellable: false, binding: "none" });
    expect(named("Iron Ore")).toBeUndefined();
  });

  test("the editor's list shows each recipe with its item's options and recipe items", async () => {
    await ask("PROFESSION_EDITOR_SAVE_RECIPE", recipe({ learned_by: "item" }));
    const listed = await ask("PROFESSION_EDITOR_LIST");
    if (listed.kind !== "data") throw new Error("no data");
    expect(listed.data.recipes[0]).toMatchObject({ name: "Iron Bar", result_sellable: true, result_binding: "none", recipe_items: ["Recipe: Iron Bar"] });
    expect(listed.data.stationKinds.map((s) => s.id)).toEqual(["alchemy_table", "anvil", "cooking_fire", "forge", "loom", "workbench"]);
    expect(listed.data.here).toBe("town");
    expect(listed.data.items).toContain("Iron Ore");
  });
});

describe("stations", () => {
  test("placed on a map, and the map is named as changed", async () => {
    const answer = await ask("PROFESSION_EDITOR_SAVE_STATIONS", { map: "town", stations: [{ x: 10.4, y: 20, station: "forge" }] });
    expect(answer).toMatchObject({ ok: true, changedMaps: ["town"] });
    expect(await crafting.stationsOn("town")).toEqual([{ x: 10, y: 20, station: "forge" }]);
    await ask("PROFESSION_EDITOR_SAVE_STATIONS", { map: "town", stations: [] });
    expect(await crafting.stationsOn("town")).toEqual([]);
  });

  test("a kind there is not, a spot out of range, two on one spot, or no such map, is refused", async () => {
    const save = (stations: any[], map = "town") => ask("PROFESSION_EDITOR_SAVE_STATIONS", { map, stations });
    expect(await save([{ x: 1, y: 1, station: "oven" }])).toMatchObject({ ok: false, errors: ["That is not a crafting station."] });
    expect(await save([{ x: -1, y: 1, station: "forge" }])).toMatchObject({ ok: false, errors: [`X and Y must be whole numbers from 0 to ${editor.COORDINATE_MAX}.`] });
    expect(await save([{ x: 1, y: 1, station: "forge" }, { x: 1, y: 1, station: "anvil" }])).toMatchObject({ ok: false, errors: ["Another station stands on the same spot."] });
    expect(await save([{ x: 1, y: 1, station: "forge" }], "nowhere")).toMatchObject({ ok: false, errors: ["There is no map called nowhere."] });
    expect(await crafting.stationsOn("town")).toEqual([]);
  });

  test("players on a changed map are sent its stations again", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const handler = readFileSync(join(import.meta.dir, "../socket/handlers/editors.ts"), "utf8");
    expect(handler).toContain("await craftStationsChangedHere(maps,");
    expect(handler).toContain("await sendCraftStations(other.wt, map);");
  });
});
