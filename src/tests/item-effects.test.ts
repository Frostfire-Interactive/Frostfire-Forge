import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { characterDatabaseModule } from "./setup";

type Row = Record<string, any>;
let inventoryRows: Row[], effectRows: Row[];
let failing: RegExp | null;
const fold = (value: any) => String(value).toLowerCase();

/** The statements as the systems write them, with the character's name where its id was (characterDatabaseModule). */
function run(sql: string, params: any[] = []): any {
  const text = sql.replace(/\s+/g, " ").trim();
  if (failing?.test(text)) throw new Error("database gone");
  if (text === "SELECT * FROM inventory WHERE username = ?") return inventoryRows.filter((row) => row.username === fold(params[0])).map((row) => ({ ...row }));
  if (text === "UPDATE inventory SET quantity = ? WHERE item = ? AND username = ?") {
    const rows = inventoryRows.filter((row) => row.username === fold(params[2]) && fold(row.item) === fold(params[1]));
    rows.forEach((row) => { row.quantity = Number(params[0]); });
    return { affectedRows: rows.length };
  }
  if (/INTO item_effects/.test(text)) {
    const [who, effect_group, item, expires_at] = params;
    effectRows = [...effectRows.filter((row) => !(row.who === fold(who) && row.effect_group === effect_group)), { who: fold(who), effect_group, item, expires_at }];
    return { affectedRows: 1 };
  }
  if (/^SELECT .*FROM item_effects/.test(text)) return effectRows.filter((row) => row.who === fold(params[0])).map((row) => ({ ...row }));
  if (/^DELETE FROM item_effects .*expires_at <= \?/.test(text)) {
    effectRows = effectRows.filter((row) => !(row.who === fold(params[0]) && row.expires_at <= params[1]));
    return { affectedRows: 1 };
  }
  if (/^DELETE FROM item_effects/.test(text)) {
    effectRows = effectRows.filter((row) => !(row.who === fold(params[0]) && row.effect_group === params[1] && row.expires_at === params[2]));
    return { affectedRows: 1 };
  }
  if (text.startsWith("SELECT ")) return [];
  throw new Error(`The fake database does not understand: ${text}`);
}
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({
  default: async (sql: string, params: any[] = []) => run(sql, params),
  transaction: async (statements: Array<{ sql: string; values?: any[] }>) => {
    const before = structuredClone({ inventoryRows, effectRows });
    try {
      return statements.map((statement) => run(statement.sql, statement.values));
    } catch (error) {
      ({ inventoryRows, effectRows } = before);
      throw error;
    }
  },
}));

const item = (name: string, over: Row = {}): any => ({
  name, quality: "common", type: "consumable", description: "", icon: "vial.png", level_requirement: null,
  restore_health: 0, restore_stamina: 0, no_combat: false, teleports_home: false, teaches_recipe: null, effect_seconds: 0, effect_group: null, ...over,
});
const ITEMS = [
  item("Strong Brew", { effect_seconds: 600, effect_group: "Elixir", stat_damage: 12, stat_critical_chance: 2 }),
  item("Stone Brew", { effect_seconds: 600, effect_group: "elixir", stat_armor: 5 }),
  item("Big Dinner", { effect_seconds: 1200, effect_group: "Meal", stat_health: 40, stat_stamina: 20, restore_health: 50, no_combat: true }),
  item("Lone Tonic", { effect_seconds: 60, stat_avoidance: 3 }),
  item("Health Potion", { restore_health: 30 }),
];
const assets = new Map<string, any>();
mock.module("../services/assetCache", () => ({
  default: { onChange: () => () => {}, get: async (key: string) => assets.get(key) ?? null, set: async (key: string, value: any) => assets.set(key, value), add: async (key: string, value: any) => assets.set(key, value) },
}));

const configuredEngine = process.env.DATABASE_ENGINE;
delete process.env.DATABASE_ENGINE;
afterAll(() => {
  if (configuredEngine !== undefined) process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const { default: playerCache } = await import("../services/playermanager");
const { default: consumables } = await import("../systems/consumables");
const { default: itemEffects, effectOf, effectWords, setOnItemEffectsChange, EFFECT_SECONDS_MAX } = await import("../systems/itemeffects");
const { getEffectsPayload } = await import("../systems/spelleffects");
const { normalizeItem, validateItem } = await import("../systems/itemeditor");

const hero = (over: Row = {}): any => ({ id: "h1", username: "hero", combat: false, stats: { health: 100, max_health: 100, total_max_health: 100, stamina: 50, max_stamina: 50, total_max_stamina: 50, level: 5, ...over } });
const bonus = () => {
  const stats = { total_max_health: 100, total_max_stamina: 50, stat_damage: 10, stat_healing: 0, stat_armor: 1, stat_critical_chance: 5, stat_critical_damage: 0, stat_avoidance: 0 };
  itemEffects.addTo(stats, "Hero");
  return stats;
};
const plain = { total_max_health: 100, total_max_stamina: 50, stat_damage: 10, stat_healing: 0, stat_armor: 1, stat_critical_chance: 5, stat_critical_damage: 0, stat_avoidance: 0 };

beforeEach(async () => {
  failing = null;
  effectRows = [];
  inventoryRows = ITEMS.map((one, id) => ({ id: id + 1, username: "hero", item: one.name, quantity: 5, equipped: 0, slot: id, bag_slot: 0 }));
  assets.set("items", structuredClone(ITEMS));
  await clearCaches();
  consumables.reset();
  itemEffects.reset();
});
afterAll(() => {
  itemEffects.reset();
  setOnItemEffectsChange(() => {});
});

describe("what gives an effect", () => {
  test("a consumable with a time and a stat, and nothing else", () => {
    expect(effectOf(ITEMS[0])).toEqual({ group: "elixir", seconds: 600, stats: { stat_damage: 12, stat_critical_chance: 2 } });
    expect(effectOf(ITEMS[4])).toBeNull();
    expect(effectOf(item("Tease", { effect_seconds: 60 }))).toBeNull();
    expect(effectOf(item("Hat", { type: "equipment", effect_seconds: 60, stat_armor: 2 }))).toBeNull();
    expect(effectOf(item("Page", { teaches_recipe: 4, effect_seconds: 60, stat_armor: 2 }))).toBeNull();
    expect(effectOf(item("Stone", { teleports_home: true, effect_seconds: 60, stat_armor: 2 }))).toBeNull();
  });

  test("an item that names no group is a group of its own", () => {
    expect(effectOf(ITEMS[3])!.group).toBe("lone tonic");
  });

  test("its stats are put in words", () => {
    expect(effectWords({ stat_damage: 12, stat_critical_chance: 2, stat_armor: -1 })).toBe("+12 Damage, -1% Armor, +2% Critical Chance");
  });
});

describe("using an item that gives an effect", () => {
  test("takes one, keeps the effect, and adds its stats", async () => {
    const player = hero(), now = Date.now();
    expect(await consumables.use(player, "Strong Brew", { now })).toEqual({ ok: true, kind: "restore", item: "Strong Brew", health: 0, stamina: 0, cooldown: 0, effect: true });
    expect(inventoryRows[0]!.quantity).toBe(4);
    expect(effectRows).toEqual([{ who: "hero", effect_group: "elixir", item: "Strong Brew", expires_at: now + 600_000 }]);
    expect(bonus()).toEqual({ ...plain, stat_damage: 22, stat_critical_chance: 7 });
    expect(getEffectsPayload(player)).toMatchObject([{ id: "item:elixir:Strong Brew", spell: "Strong Brew", kind: "item", duration: 600, remaining: 600, description: "+12 Damage, +2% Critical Chance" }]);
  });

  test("one of the same group replaces it, one of another adds to it", async () => {
    await consumables.use(hero(), "Strong Brew");
    await consumables.use(hero(), "Stone Brew");
    await consumables.use(hero(), "Lone Tonic");
    expect(bonus()).toEqual({ ...plain, stat_armor: 6, stat_avoidance: 3 });
    expect(effectRows.map((row) => row.item)).toEqual(["Stone Brew", "Lone Tonic"]);
  });

  test("neither waits for a potion nor makes one wait", async () => {
    await consumables.use(hero({ health: 10 }), "Health Potion");
    expect(await consumables.use(hero(), "Strong Brew")).toMatchObject({ ok: true });
    consumables.reset();
    await consumables.use(hero(), "Strong Brew");
    expect(await consumables.use(hero({ health: 10 }), "Health Potion")).toMatchObject({ ok: true, health: 30 });
  });

  test("a meal is eaten at full health for its effect, and one that restores starts the wait", async () => {
    expect(await consumables.use(hero(), "Big Dinner")).toMatchObject({ ok: true, health: 0, effect: true });
    expect(bonus()).toEqual({ ...plain, total_max_health: 140, total_max_stamina: 70 });
    expect(await consumables.use(hero(), "Big Dinner")).toEqual({ ok: false, message: "You cannot use another item yet." });
  });

  test("nothing is taken or given when it cannot be written", async () => {
    failing = /INTO item_effects/;
    expect(await consumables.use(hero(), "Strong Brew")).toEqual({ ok: false, message: "That could not be used. Nothing changed." });
    expect(inventoryRows[0]!.quantity).toBe(5);
    expect(bonus()).toEqual(plain);
  });
});

describe("how long it lasts", () => {
  test("a login reads what is left, and drops what ran out", async () => {
    const now = Date.now();
    effectRows = [
      { who: "hero", effect_group: "elixir", item: "Strong Brew", expires_at: now + 90_000 },
      { who: "hero", effect_group: "meal", item: "Big Dinner", expires_at: now - 1 },
      { who: "rival", effect_group: "meal", item: "Big Dinner", expires_at: now + 90_000 },
    ];
    expect(await itemEffects.load(hero())).toBe(true);
    expect(bonus()).toEqual({ ...plain, stat_damage: 22, stat_critical_chance: 7 });
    expect(effectRows.map((row) => `${row.who} ${row.item}`)).toEqual(["hero Strong Brew", "rival Big Dinner"]);
    expect(getEffectsPayload(hero())[0].remaining).toBe(90);
  });

  test("an item deleted since gives nothing", async () => {
    effectRows = [{ who: "hero", effect_group: "elixir", item: "Gone Brew", expires_at: Date.now() + 90_000 }];
    expect(await itemEffects.load(hero())).toBe(false);
    expect(bonus()).toEqual(plain);
  });

  test("it ends by itself, and the player is told", async () => {
    const player = hero(), told: string[] = [];
    playerCache.add(player.id, player);
    setOnItemEffectsChange((who) => { told.push(who.username); });
    effectRows = [
      { who: "hero", effect_group: "elixir", item: "Strong Brew", expires_at: Date.now() + 40 },
      { who: "hero", effect_group: "meal", item: "Big Dinner", expires_at: Date.now() + 90_000 },
    ];
    await itemEffects.load(player);
    await Bun.sleep(120);
    expect(told).toEqual(["hero"]);
    expect(bonus()).toEqual({ ...plain, total_max_health: 140, total_max_stamina: 70 });
    playerCache.remove(player.id);
  });

  test("a player ends one, or all of them end", async () => {
    await consumables.use(hero(), "Strong Brew");
    await consumables.use(hero(), "Big Dinner");
    expect(await itemEffects.end(hero(), "item:nothing")).toBe(false);
    expect(await itemEffects.end(hero(), "item:elixir:Strong Brew")).toBe(true);
    expect(effectRows.map((row) => row.item)).toEqual(["Big Dinner"]);
    expect(await itemEffects.end(hero())).toBe(true);
    expect(effectRows).toEqual([]);
    expect(bonus()).toEqual(plain);
  });
});

describe("the item editor", () => {
  const check = (over: Row) => validateItem(item("New Brew", over), new Set(), null);
  test("takes an effect with a stat, and asks for one that has none", () => {
    expect(check({ effect_seconds: 600, stat_damage: 3 })).toEqual([]);
    expect(check({ effect_seconds: 600 })).toEqual(["An effect needs at least one stat (the Stats tab)."]);
    expect(check({ effect_seconds: EFFECT_SECONDS_MAX + 1, stat_damage: 3 })).toEqual([`An effect lasts from 0 to ${EFFECT_SECONDS_MAX} seconds.`]);
    expect(check({ effect_seconds: 60, stat_damage: 3, effect_group: "x".repeat(65) })).toEqual(["An effect's group must be 64 characters or fewer."]);
    expect(check({})).toEqual(["A consumable must restore health or stamina, give an effect, or be the home item."]);
  });

  test("keeps an effect only on an item that can give one", () => {
    expect(normalizeItem(item("Brew", { effect_seconds: "600", effect_group: " Elixir ", stat_damage: 3 }))).toMatchObject({ effect_seconds: 600, effect_group: "Elixir" });
    expect(normalizeItem(item("Hat", { type: "equipment", effect_seconds: 600, effect_group: "Elixir" }))).toMatchObject({ effect_seconds: 0, effect_group: null });
    expect(normalizeItem(item("Page", { teaches_recipe: 2, effect_seconds: 600, effect_group: "Elixir" }))).toMatchObject({ effect_seconds: 0, effect_group: null });
  });
});
