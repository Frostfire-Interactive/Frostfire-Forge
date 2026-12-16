import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// Trainers: what an NPC teaches of a profession, and buying it: the coin taken and the rank or recipe learned together.
// Run against a real (in-memory) SQLite database.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  // MySQL's two forms of insert, as the database worker sends them to SQLite.
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO")
    .replace("ON DUPLICATE KEY UPDATE copper", "ON CONFLICT(username) DO UPDATE SET copper");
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
const crafting = await import("../systems/crafting");
const professions = await import("../systems/professions");
const { DEFAULT_GAINS } = await import("../systems/skillrules");
const trainers = await import("../systems/trainers");

const RANKS = [
  { name: "Apprentice", raise: 75, skill: 0, level: 5, cost: 10 },
  { name: "Journeyman", raise: 75, skill: 50, level: 10, cost: 150 },
  { name: "Expert", raise: 75, skill: 125, level: 20, cost: 500 },
];
const npc = (over: Record<string, any> = {}) => ({ id: 7, name: "Thorn", map: "town", hidden: false, position: { x: 100, y: 100, direction: "down" }, trainer_profession: 1, trainer_ranks: null, ...over }) as unknown as Npc;
const hero = (x = 100, over: Record<string, any> = {}) => ({ username: "hero", location: { map: "town", position: { x, y: 100 } }, ...over });

async function saved(name: string, over: Record<string, any> = {}): Promise<number> {
  const read = await crafting.readRecipe({
    name, station: "forge", materials: [{ item: "Iron Ore", quantity: 1 }], result_item: "Iron Bar", result_quantity: 1,
    profession_id: 1, required_skill: 1, learned_by: "trainer", train_cost: 40, colors: null, tools: [], craft_ms: 0, ...over,
  });
  if (!read.ok) throw new Error(read.message);
  return (await crafting.storeRecipe(null, read.recipe, "maker"))!;
}
async function smith(skill: number, ranks: number) {
  db.run("DELETE FROM character_professions");
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, ?, ?)", [skill, ranks]);
  await clearCaches();
}
const coin = async (copper: number) => { db.run("UPDATE currency SET copper = ?, silver = 0, gold = 0", [copper]); await clearCaches(); };
const purse = () => { const c = db.query("SELECT copper, silver, gold FROM currency").get() as any; return c.gold * 10000 + c.silver * 100 + c.copper; };
const offers = async (level = 60, who = npc()) => (await trainers.trainerOffers("hero", level, who)).map((o) => [o.kind, o.name, o.cost, o.state, o.reason]);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE currency (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, copper INTEGER NOT NULL DEFAULT 0, silver INTEGER NOT NULL DEFAULT 0, gold INTEGER NOT NULL DEFAULT 0)");
  db.run("INSERT INTO currency (username, copper) VALUES ('hero', 0)");
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  db.run("INSERT INTO professions (id, name, icon, ranks, gains) VALUES (1, 'Blacksmithing', 'anvil', ?, ?)", [JSON.stringify(RANKS), JSON.stringify(DEFAULT_GAINS)]);
  await clearCaches();
});

describe("what a trainer offers", () => {
  test("the next rank only, and the recipes trainers teach, each as it stands for the player", async () => {
    await saved("Nails");
    await saved("Steel", { required_skill: 60 });
    await saved("Known One", { required_skill: 2 });
    await saved("From an item", { learned_by: "item" });
    db.run("INSERT INTO crafting_known (username, recipe_id) VALUES ('hero', 3)");
    expect(await offers(4)).toEqual([
      ["rank", "Apprentice Blacksmithing", 10, "locked", "You need to be level 5."],
      ["recipe", "Nails", 40, "locked", "You need Blacksmithing for that."],
      ["recipe", "Known One", 40, "locked", "You need Blacksmithing for that."],
      ["recipe", "Steel", 40, "locked", "You need Blacksmithing for that."],
    ]);
    await smith(55, 1);
    expect(await offers()).toEqual([
      ["rank", "Journeyman Blacksmithing", 150, "available", null],
      ["recipe", "Nails", 40, "available", null],
      ["recipe", "Known One", 40, "known", null],
      ["recipe", "Steel", 40, "locked", "You need 60 Blacksmithing for that."],
    ]);
  });

  test("what each asks for, all of it, met or not", async () => {
    await saved("Nails");
    const needs = async (level: number) => (await trainers.trainerOffers("hero", level, npc())).map((o) => o.needs);
    expect(await needs(4)).toEqual([[{ text: "Level 5", met: false }], [{ text: "Blacksmithing (1)", met: false }]]);
    await smith(40, 1);
    expect(await needs(4)).toEqual([[{ text: "Level 10", met: false }, { text: "Blacksmithing (50)", met: false }], [{ text: "Blacksmithing (1)", met: true }]]);
    await smith(50, 1);
    expect((await needs(4))[0]).toEqual([{ text: "Level 10", met: false }, { text: "Blacksmithing (50)", met: true }]);
    expect((await needs(10))[0]).toEqual([{ text: "Level 10", met: true }, { text: "Blacksmithing (50)", met: true }]);
  });

  test("no more than the ranks it teaches: neither the rank after them nor a recipe past their skill", async () => {
    await saved("Steel", { required_skill: 150 });
    await saved("Mithril", { required_skill: 151 });
    await smith(150, 2);
    expect(await offers(60, npc({ trainer_ranks: 2 }))).toEqual([["recipe", "Steel", 40, "available", null]]);
    expect((await offers(60, npc({ trainer_ranks: 3 }))).map((o) => o[1])).toEqual(["Expert Blacksmithing", "Steel", "Mithril"]);
  });

  test("nothing when it trains no profession there is", async () => {
    expect(await offers(60, npc({ trainer_profession: null }))).toEqual([]);
    expect(await offers(60, npc({ trainer_profession: 99 }))).toEqual([]);
  });
});

describe("buying from a trainer", () => {
  const buy = (kind: string, id: number, who = npc(), level = 60) => trainers.buyTraining("hero", level, who, kind, id);

  test("takes the cost and teaches, together", async () => {
    const nails = await saved("Nails");
    await coin(100);
    expect(await buy("rank", 0)).toEqual({ ok: true, name: "Apprentice Blacksmithing" });
    expect(await professions.skillIn("hero", 1)).toBe(1);
    expect(await buy("recipe", nails)).toEqual({ ok: true, name: "Nails" });
    expect(await crafting.knows("hero", (await crafting.recipeById(nails))!)).toBe(true);
    expect(purse()).toBe(50);
  });

  test("too little coin: nothing is learned and none is taken", async () => {
    await coin(9);
    expect(await buy("rank", 0)).toEqual({ ok: false, message: "You cannot afford that." });
    expect(await professions.heldBy("hero")).toEqual([]);
    expect(purse()).toBe(9);
  });

  test("two sent at once: one is learned and paid for", async () => {
    const nails = await saved("Nails");
    await coin(1000);
    const ranks = await Promise.all([buy("rank", 0), buy("rank", 0)]);
    expect(ranks.filter((r) => r.ok).length).toBe(1);
    expect(purse()).toBe(990);
    const recipes = await Promise.all([buy("recipe", nails), buy("recipe", nails)]);
    expect(recipes.filter((r) => r.ok).length).toBe(1);
    expect(recipes.find((r) => !r.ok)).toEqual({ ok: false, message: "You already know Nails." });
    expect(purse()).toBe(950);
  });

  test("what it does not teach, or the player may not learn yet, is refused and free", async () => {
    const item = await saved("From an item", { learned_by: "item" });
    const steel = await saved("Steel", { required_skill: 60 });
    await smith(55, 1);
    await coin(10_000);
    expect(await buy("recipe", item)).toEqual({ ok: false, message: "They do not teach that." });
    expect(await buy("recipe", 999)).toEqual({ ok: false, message: "They do not teach that." });
    expect(await buy("rank", 1, npc({ trainer_ranks: 1 }))).toEqual({ ok: false, message: "They do not teach that." });
    expect(await buy("rank", 2)).toEqual({ ok: false, message: "They do not teach that." });
    expect(await buy("dance", 1)).toEqual({ ok: false, message: "They do not teach that." });
    expect(await buy("recipe", steel)).toEqual({ ok: false, message: "You need 60 Blacksmithing for that." });
    expect(await buy("rank", 1, npc(), 9)).toEqual({ ok: false, message: "You need to be level 10." });
    expect(purse()).toBe(10_000);
  });
});

describe("who can deal with a trainer", () => {
  test("one near it, alive and on its map", () => {
    expect(trainers.cannotTrainWith(hero(), npc())).toBeNull();
    expect(trainers.cannotTrainWith(hero(221), npc())).toBe("You are too far from that trainer.");
    expect(trainers.cannotTrainWith(hero(100, { location: { map: "cave", position: { x: 100, y: 100 } } }), npc())).toBe("You are too far from that trainer.");
    expect(trainers.cannotTrainWith(hero(100, { isDead: true }), npc())).toBe("You cannot train while dead.");
    expect(trainers.cannotTrainWith(hero(), npc({ hidden: true }))).toBe("They are not a trainer.");
    expect(trainers.cannotTrainWith(hero(), npc({ trainer_profession: null }))).toBe("They are not a trainer.");
    expect(trainers.cannotTrainWith(hero(), undefined)).toBe("They are not a trainer.");
  });
});

describe("a trainer among the NPCs", () => {
  const { readFileSync } = require("node:fs") as typeof import("node:fs");
  const { join } = require("node:path") as typeof import("node:path");
  const source = (file: string) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\r\n/g, "\n");

  test("talking to one offers its training, beside what else it does", () => {
    const handler = source("../socket/handlers/npcs.ts");
    expect(handler).toContain("const trains = (await professionTaughtBy(npc)) !== null;");
    expect(handler).toContain("if (visibleOffers.length === 1 && !sells && !keepsInn && !trains) {");
    expect(handler.match(/innkeeper: keepsInn, trainer: trains \}/g)?.length).toBe(2);
  });

  test("the NPC editor is sent the professions to pick from, each with its ranks by name", async () => {
    const professions = await trainers.professionChoices();
    expect(professions).toEqual([{ id: 1, name: "Blacksmithing", ranks: ["Apprentice", "Journeyman", "Expert"] }]);
    const sent = source("../socket/packet_manager.ts");
    expect(sent).toContain("professions: assets?.professions || []");
    expect(source("../socket/handlers/npcs.ts")).toContain("packetManager.npcList(resolvedNpcs, questCatalog, { spriteSheets, icons, items, professions: await professionChoices() })");
  });

  test("opening its window and learning are handled, each asking who may", () => {
    const handler = source("../socket/handlers/professions.ts");
    expect(handler).toContain('"TRAINER_OPEN", "TRAINER_LEARN"');
    expect(handler.match(/await trainerFor\(/g)?.length).toBe(2);
  });
});
