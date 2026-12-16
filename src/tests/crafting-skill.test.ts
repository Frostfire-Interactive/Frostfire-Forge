import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { addStations } from "./station-helpers";

// Recipes of a profession: the skill they need, the ways they are learned, the tools they ask for and the skill a craft
// gives. Run against a real (in-memory) SQLite database.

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
const { default: consumables } = await import("../systems/consumables");
const professions = await import("../systems/professions");
const { professionsView } = await import("../systems/professionsview");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS } = await import("../systems/skillrules");
const { listener } = await import("../modules/event_bus");
const { Events } = await import("../systems/events");


const holds = (username: string) => {
  const rows = db.query("SELECT item, quantity FROM inventory WHERE username = ? ORDER BY id").all(username) as any[];
  const counted: Record<string, number> = {};
  for (const row of rows) counted[row.item] = (counted[row.item] ?? 0) + row.quantity;
  return counted;
};
const give = (item: string, quantity: number) => db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', ?, ?)", [item, quantity]);
const hero = (over: Record<string, any> = {}) => ({ username: "hero", stats: { health: 50, max_health: 100, stamina: 50, max_stamina: 100, level: 1 }, ...over }) as any;


const SMITHING = 1;
const recipe = (over: Record<string, any> = {}) => ({
  name: "Steel", station: "forge", materials: [{ item: "Iron Ore", quantity: 1 }], result_item: "Iron Bar", result_quantity: 1,
  profession_id: SMITHING, required_skill: 50, learned_by: "skill", train_cost: 0, colors: null, tools: [], craft_ms: 2000, xp: 0, xp_gray: true, ...over,
});
async function saved(over: Record<string, any> = {}): Promise<number> {
  const read = await crafting.readRecipe(recipe(over));
  if (!read.ok) throw new Error(read.message);
  return (await crafting.storeRecipe(null, read.recipe, "maker"))!;
}
async function smith(skill: number, ranks = 2) {
  db.run("DELETE FROM character_professions");
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', ?, ?, ?)", [SMITHING, skill, ranks]);
  await clearCaches();
}
const known = (id: number) => db.run("INSERT INTO crafting_known (username, recipe_id) VALUES ('hero', ?)", [id]);
const knows = async (id: number) => crafting.knows("hero", (await crafting.recipeById(id))!);
const refusal = async (over: Record<string, any>) => {
  const read = await crafting.readRecipe(recipe(over));
  return read.ok ? null : read.message;
};

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  await ensureInventoryBoundColumn();
  expect(await crafting.ensureCraftingSchema()).toBe(true);
  addStations(db);
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  const ranks = [{ name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0 }, { name: "Journeyman", raise: 75, skill: 50, level: 1, cost: 0 }];
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Blacksmithing', ?, ?)", [JSON.stringify(ranks), JSON.stringify(DEFAULT_GAINS)]);
  await clearCaches();
  consumables.reset();
});

describe("which recipes a player knows", () => {
  test("one for everyone", async () => {
    expect(await knows(await saved({ profession_id: null, learned_by: "known" }))).toBe(true);
  });

  test("one known at a skill: with the profession and that skill", async () => {
    const id = await saved();
    expect(await knows(id)).toBe(false);
    await smith(49);
    expect(await knows(id)).toBe(false);
    await smith(50);
    expect(await knows(id)).toBe(true);
  });

  test("one from a trainer or an item: once learned, and only while they have the profession", async () => {
    for (const learned_by of ["trainer", "item"]) {
      const id = await saved({ name: learned_by, learned_by });
      await smith(150);
      expect(await knows(id)).toBe(false);
      known(id);
      await clearCaches();
      expect(await knows(id)).toBe(true);
      db.run("DELETE FROM character_professions");
      await clearCaches();
      expect(await knows(id)).toBe(false);
    }
  });
});

describe("crafting with skill", () => {
  test("below the skill is refused and takes nothing", async () => {
    const id = await saved();
    give("Iron Ore", 2);
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "You need Blacksmithing for that." });
    await smith(49);
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "You need 50 Blacksmithing for that." });
    expect(holds("hero")).toEqual({ "Iron Ore": 2 });
  });

  test("a craft raises the skill by its color, with the item it gives", async () => {
    const id = await saved();
    await smith(50);
    give("Iron Ore", 2);
    const heard: any[] = [];
    const hear = (event: any) => heard.push(event);
    listener.on(Events.ITEM_CRAFTED, hear);
    try {
      expect(await crafting.craft("hero", id, 1, "forge", 0.99)).toEqual({ ok: true, made: 1, item: "Iron Bar", skill: { profession: "Blacksmithing", skill: 51 }, xp: null });
    } finally {
      listener.off(Events.ITEM_CRAFTED, hear);
    }
    expect(heard).toEqual([{ username: "hero", recipe: "Steel", item: "Iron Bar", quantity: 1, profession: "Blacksmithing" }]);
    await smith(70);
    expect(await crafting.craft("hero", id, 1, "forge", 0.99)).toMatchObject({ ok: true, skill: null });
    expect(await professions.skillIn("hero", 1)).toBe(70);
  });

  test("one refused for materials raises nothing", async () => {
    const id = await saved();
    await smith(50);
    expect(await crafting.craft("hero", id, 1, "forge", 0)).toEqual({ ok: false, message: "You do not have enough Iron Ore." });
    expect(await professions.skillIn("hero", 1)).toBe(50);
  });

  test("a craft gives its experience for each of the count, and none once it is gray to the player", async () => {
    db.run("CREATE TABLE stats (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, health INTEGER, max_health INTEGER, stamina INTEGER, max_stamina INTEGER, xp INTEGER, max_xp INTEGER, level INTEGER)");
    db.run("INSERT INTO stats (username, health, max_health, stamina, max_stamina, xp, max_xp, level) VALUES ('hero', 50, 100, 50, 100, 0, 100, 1)");
    const id = await saved({ xp: 5 });
    give("Iron Ore", 5);
    await smith(50);
    expect(await crafting.craft("hero", id, 2, "forge", 0.99)).toMatchObject({ ok: true, xp: { amount: 10, before: 1, result: { xp: 10 } } });
    await smith(200);
    expect(await crafting.craft("hero", id, 1, "forge", 0.99)).toMatchObject({ ok: true, xp: null });
    const always = await saved({ name: "Steel Again", xp: 5, xp_gray: false });
    expect(await crafting.craft("hero", always, 1, "forge", 0.99)).toMatchObject({ ok: true, xp: { amount: 5 } });
    expect((db.query("SELECT xp FROM stats").get() as any).xp).toBe(15);
  });

  test("a recipe's own colors win over the profession's", async () => {
    const id = await saved({ colors: { ...DEFAULT_GAINS, orange: { after: 0, chance: 100, points: 5 } } });
    await smith(50);
    give("Iron Ore", 1);
    expect(await crafting.craft("hero", id, 1, "forge", 0)).toMatchObject({ skill: { skill: 55 } });
  });

  test("each of a count made at once has its own try", async () => {
    const id = await saved({ craft_ms: 0 });
    await smith(50);
    give("Iron Ore", 3);
    expect(await crafting.craft("hero", id, 3, "forge", 0)).toMatchObject({ made: 3, skill: { skill: 53 } });
  });

  test("a tool must be held, a worn one counts, and it is not used up", async () => {
    const id = await saved({ tools: ["Hammer", "Smithing Gloves"] });
    await smith(150);
    give("Iron Ore", 1);
    give("Hammer", 1);
    expect(await crafting.craft("hero", id, 1, "forge")).toEqual({ ok: false, message: "You need Smithing Gloves to make that." });
    db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES ('hero', 'Smithing Gloves', 1, 1)");
    await clearCaches();
    expect(await crafting.craft("hero", id, 1, "forge")).toMatchObject({ ok: true });
    expect(holds("hero")).toEqual({ Hammer: 1, "Smithing Gloves": 1, "Iron Bar": 1 });
  });

  test("a recipe made anywhere needs no station", async () => {
    const id = await saved({ station: "" });
    await smith(50);
    give("Iron Ore", 1);
    expect(await crafting.craft("hero", id, 1, "")).toMatchObject({ ok: true });
  });
});

describe("what a player is offered", () => {
  test("says the color, the profession and the tools missing", async () => {
    await saved({ tools: ["Hammer"] });
    await saved({ name: "Anywhere", station: "", required_skill: 1 });
    await smith(72);
    give("Iron Ore", 1);
    const bar = assets.get("items").find((i: Item) => i.name === "Iron Bar");
    Object.assign(bar, { icon: "bar", quality: "rare" });
    const [steel] = await crafting.recipesAt("hero", "forge");
    Object.assign(bar, { icon: undefined, quality: "common" });
    expect(steel).toMatchObject({ name: "Steel", color: "yellow", profession: "Blacksmithing", missingTools: ["Hammer"], have: [1], canMake: false, iconUrl: expect.stringContaining("name=bar"), quality: "rare" });
    expect((await crafting.knownRecipes("hero")).map((r) => [r.name, r.color, r.canMake])).toEqual([["Anywhere", "gray", true], ["Steel", "yellow", false]]);
  });
});

describe("what a player is told of their professions", () => {
  test("each they have, with its rank, skill, limit and next rank, and the recipes they know", async () => {
    await saved({ learned_by: "item" });
    await saved({ name: "Nails", required_skill: 1 });
    db.run("UPDATE professions SET icon = 'anvil', description = 'Hot work'");
    await smith(60, 1);
    const view = await professionsView("hero");
    expect(view.professions).toEqual([{
      id: 1, name: "Blacksmithing", iconUrl: expect.stringContaining("name=anvil"), description: "Hot work", kind: "primary",
      rank: "Apprentice", skill: 60, cap: 75, activities: [], starts: [], nextRank: { name: "Journeyman", skill: 50, level: 1 },
    }]);
    expect(view.primaryMax).toBe(2);
    expect(view.countMax).toBe(crafting.CRAFT_COUNT_MAX);
    expect(view.recipes.map((r) => r.name)).toEqual(["Nails"]);
    // what each recipe item asks for, so its tooltip can say so
    expect(view.teaches).toEqual([{ recipe: 1, profession: "Blacksmithing", skill: 50 }]);
  });

  test("at the last rank there is no next one, also when ranks were cut", async () => {
    await smith(140, 5);
    const [held] = (await professionsView("hero")).professions;
    expect(held).toMatchObject({ rank: "Journeyman", skill: 140, cap: 150, nextRank: null });
  });

  test("nothing for one with none", async () => {
    expect(await professionsView("hero")).toEqual({ professions: [], recipes: [], teaches: [], primaryMax: 2, countMax: crafting.CRAFT_COUNT_MAX, starts: [] });
  });
});

describe("a recipe item of a profession", () => {
  test("is refused, and kept, without the profession or the skill", async () => {
    await saved({ learned_by: "item" });
    give("Recipe: Steel", 1);
    expect(await consumables.use(hero(), "Recipe: Steel")).toEqual({ ok: false, message: "You need Blacksmithing for that." });
    await smith(49);
    expect(await consumables.use(hero(), "Recipe: Steel")).toEqual({ ok: false, message: "You need 50 Blacksmithing for that." });
    expect(holds("hero")).toEqual({ "Recipe: Steel": 1 });
    await smith(50);
    expect(await consumables.use(hero(), "Recipe: Steel")).toMatchObject({ ok: true, recipe: "Steel" });
    expect(holds("hero")).toEqual({});
  });
});

describe("reading a recipe of a profession from the editor", () => {
  test("a good one is kept as given, and read back the same", async () => {
    const given = recipe({ learned_by: "trainer", train_cost: 250, tools: ["Hammer"], colors: DEFAULT_GAINS });
    const id = await saved(given);
    expect(await crafting.recipeById(id)).toEqual({ id, activity_id: null, ...given } as any);
  });

  test("how it is learned must go with having a profession or not", async () => {
    expect(await refusal({ profession_id: null, learned_by: "known", station: "" })).toBe("A recipe made anywhere needs a profession.");
    expect(await refusal({ profession_id: null, learned_by: "trainer" })).toBe("A recipe learned from a trainer needs a profession.");
    expect(await refusal({ profession_id: null, learned_by: "skill" })).toBe("A recipe known at a skill level needs a profession.");
    expect(await refusal({ learned_by: "known" })).toBe("Everyone knows it only works without a profession.");
    expect(await refusal({ learned_by: "prayer" })).toBe("Pick how the recipe is learned.");
    expect(await refusal({ profession_id: 9 })).toBe("That profession does not exist.");
  });

  test("a skill its profession reaches, tools there are, a craft time in range", async () => {
    expect(await refusal({ required_skill: 150 })).toBeNull();
    expect(await refusal({ required_skill: 151 })).toBe("Blacksmithing only reaches 150 skill.");
    expect(await refusal({ required_skill: -1 })).toBe("The required skill is not a whole number.");
    expect(await refusal({ tools: ["Hammer", "Coal", "Iron Ore", "Iron Bar", "Iron Sword"] })).toBe("A recipe needs at most 4 tools.");
    expect(await refusal({ tools: ["Anvil"] })).toBe("There is no item named Anvil.");
    expect(await refusal({ tools: ["Hammer", "hammer"] })).toBe("Hammer is in the tools twice.");
    expect(await refusal({ craft_ms: 60_001 })).toBe("A craft takes 0 to 60 seconds.");
    expect(await refusal({ learned_by: "trainer", train_cost: -5 })).toBe("What a trainer asks is not an amount of coin.");
    expect(await refusal({ colors: { orange: DEFAULT_GAINS.orange } })).toBe("The skill gain of yellow is missing.");
  });

  test("what goes with a profession or a trainer is dropped without one", async () => {
    const read = await crafting.readRecipe(recipe({ profession_id: null, learned_by: "item", required_skill: 50, train_cost: 9, colors: DEFAULT_GAINS }));
    expect(read.ok && read.recipe).toMatchObject({ profession_id: null, required_skill: 0, train_cost: 0, colors: null });
  });
});
