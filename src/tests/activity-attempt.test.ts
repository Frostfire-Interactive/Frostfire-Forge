import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// A player's try at an activity: what it asks of them, and the one write that takes and gives. In-memory SQLite.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => {
  const base = characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) });
  return {
    ...base,
    transaction: async (statements: any[]) => {
      db.run("BEGIN");
      try {
        const results = await base.transaction(statements);
        db.run("COMMIT");
        return results;
      } catch (error) {
        db.run("ROLLBACK");
        throw error;
      }
    },
  };
});
const item = (name: string, over: Partial<Item> = {}) => ({ name, quality: "common", type: "miscellaneous", description: "", ...over }) as Item;
const assets = new Map<string, any>([["items", [
  item("Pickaxe", { type: "equipment", equipable: true, equipment_slot: "weapon" }),
  item("Iron Pick", { type: "equipment", equipable: true, equipment_slot: "weapon" }),
  item("Torch"), item("Copper Ore"), item("Malachite"),
]]]);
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
const { ensureInventoryBoundColumn, default: inventory } = await import("../systems/inventory");
const { default: equipment } = await import("../systems/equipment");
const { ensureCraftingSchema } = await import("../systems/crafting");
const { heldBy } = await import("../systems/professions");
const { ORIGINALS } = await import("../systems/activities/model");
const { plan, stillAllowed, write } = await import("../systems/activities/attempt");
const { DEFAULT_GAINS } = await import("../systems/skillrules");
const { levelLimit } = await import("../systems/xpshown");
type Activity = import("../systems/activities/model").Activity;
type RuleSet = import("../systems/activities/rulesets").RuleSet;

const { name: _name, ...gathering } = ORIGINALS.gathering;
const activity = (over: Partial<Activity> = {}): Activity => ({ ...structuredClone(gathering), id: 1, name: "Mine ore", builtin: null, verb: "mine", ...over });
const rule = (over: Partial<RuleSet> = {}): RuleSet => ({
  id: 1, name: "Copper", activity_id: 1, profession_id: 1, required_skill: 10, tools: [], pick: "one", fail_chance: 0, fail_until: 0, colors: null, xp: 0, xp_gray: true, creatures: { types: [], named: [] }, skill_per_level: 0,
  gives: [{ item: "Copper Ore", chance: 100, min: 2, max: 2, skill: 0 }], ...over,
});
const hero = (level = 5) => ({ id: "1", username: "hero", stats: { level } }) as any;

const give = (name: string, quantity = 1, equipped = 0) => db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES ('hero', ?, ?, ?)", [name, quantity, equipped]);
const wield = (name: string) => (give(name, 1, 1), db.run("UPDATE equipment SET weapon = ? WHERE username = 'hero'", [name]));
const holds = () => Object.fromEntries((db.query("SELECT item, SUM(quantity) AS quantity FROM inventory GROUP BY item ORDER BY item").all() as any[]).map((row) => [row.item, row.quantity]));
const skill = async (points: number) => {
  db.run("DELETE FROM character_professions");
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, ?, 2)", [points]);
  await clearCaches();
};
const statsRow = () => db.query("SELECT xp, level FROM stats").get() as any;

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL, equipped INTEGER NOT NULL DEFAULT 0, slot INTEGER NULL DEFAULT NULL, bag_slot INTEGER NULL DEFAULT NULL)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("CREATE TABLE stats (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, health INTEGER, max_health INTEGER, stamina INTEGER, max_stamina INTEGER, xp INTEGER, max_xp INTEGER, level INTEGER)");
  db.run("INSERT INTO stats (username, health, max_health, stamina, max_stamina, xp, max_xp, level) VALUES ('hero', 50, 100, 50, 100, 0, 100, 5)");
  db.run("INSERT INTO equipment (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  expect(await ensureCraftingSchema()).toBe(true);
  const ranks = [{ name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0 }, { name: "Journeyman", raise: 225, skill: 50, level: 1, cost: 0 }];
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Mining', ?, ?)", [JSON.stringify(ranks), JSON.stringify(DEFAULT_GAINS)]);
  await skill(10);
});

describe("what a try asks for", () => {
  const refused = async (a: Activity, r = rule(), who = hero()) => {
    await clearCaches();
    return (await plan(who, a, r)).refused;
  };

  test("in order: the profession, its skill, the level, the tool, what is used up", async () => {
    const all = activity({ level: 6, tool: "hand", uses: [{ item: "Torch", quantity: 1 }] });
    const pick = rule({ tools: ["Pickaxe", "Iron Pick"] });
    db.run("DELETE FROM character_professions");
    expect(await refused(all, pick)).toBe("You need Mining to mine that.");
    await skill(9);
    expect(await refused(all, pick)).toBe("Your Mining must be 10 to mine that.");
    await skill(10);
    expect(await refused(all, pick)).toBe("You must be level 6 to mine that.");
    expect(await refused(all, pick, hero(6))).toBe("You need Pickaxe or Iron Pick to mine that.");
    give("Pickaxe");
    expect(await refused(all, pick, hero(6))).toBe("You need Pickaxe or Iron Pick to mine that.");
    wield("Iron Pick");
    expect(await refused(all, pick, hero(6))).toBe("You need Torch to mine that.");
    give("Torch");
    expect(await refused(all, pick, hero(6))).toBeNull();
  });

  test("a tool in the bags will do where it is asked for there, and its amount is said", async () => {
    const a = activity({ tool: "bags", uses: [{ item: "Torch", quantity: 3 }] });
    expect(await refused(a, rule({ tools: ["Pickaxe"] }))).toBe("You need Pickaxe to mine that.");
    give("Pickaxe"), give("Torch", 2);
    expect(await refused(a, rule({ tools: ["Pickaxe"] }))).toBe("You need 3 Torch to mine that.");
  });

  test("a rule set that names no tool yet cannot be used where one is asked for", async () => {
    wield("Iron Pick");
    expect(await refused(activity({ tool: "hand" }), rule())).toBe("You need the right tool to mine that.");
    expect(await refused(activity({ tool: "bags" }), rule())).toBe("You need the right tool to mine that.");
    expect(await refused(activity({ tool: "none" }), rule())).toBeNull();
  });

  test("a rule set with no profession asks for no skill", async () => {
    db.run("DELETE FROM character_professions");
    expect(await refused(activity({ tool: "none" }), rule({ profession_id: null, required_skill: 0 }))).toBeNull();
  });

  test("a profession that is gone counts as none", async () => {
    expect(await refused(activity(), rule({ profession_id: 9 }))).toBeNull();
  });

  test("asked again later, it answers as things are then", async () => {
    wield("Pickaxe");
    await clearCaches();
    const { attempt } = await plan(hero(), activity({ tool: "hand" }), rule({ tools: ["Pickaxe"] }));
    expect(await stillAllowed(hero(), attempt)).toBeNull();
    await equipment.unEquipItem("hero", "weapon", "Pickaxe");
    expect(await stillAllowed(hero(), attempt)).toBe("You need Pickaxe to mine that.");
  });
});

describe("what comes of a try", () => {
  const go = async (a: Activity, r: RuleSet, rolls: () => number = () => 0.5, who = hero()) => {
    await clearCaches();
    const { attempt, refused } = await plan(who, a, r, rolls);
    expect(refused).toBeNull();
    return { attempt, ...(await write(who, attempt, attempt.gives, { r: rolls })) };
  };

  test("what it uses up is gone, what it gives is there, and the skill is raised", async () => {
    give("Torch", 3);
    const done = await go(activity({ uses: [{ item: "Torch", quantity: 2 }] }), rule());
    expect(holds()).toEqual({ "Copper Ore": 2, Torch: 1 });
    expect(done.skill).toEqual({ skill: 11, profession: "Mining" });
    expect((await heldBy("hero"))[0]!.skill).toBe(11);
  });

  test("when one part cannot be written, none is", async () => {
    give("Torch", 3);
    db.run("CREATE TRIGGER no_skill BEFORE UPDATE ON character_professions BEGIN SELECT RAISE(ABORT, 'no'); END");
    await expect(go(activity({ uses: [{ item: "Torch", quantity: 2 }] }), rule())).rejects.toThrow();
    expect(holds()).toEqual({ Torch: 3 });
    expect((await inventory.find("hero", { name: "Torch", quantity: 0 }))![0]!.quantity).toBe(3);
  });

  test("something used up that was sold meanwhile: refused, and nothing changes", async () => {
    give("Torch", 2);
    await clearCaches();
    const { attempt } = await plan(hero(), activity({ uses: [{ item: "Torch", quantity: 2 }] }), rule());
    await inventory.remove("hero", { name: "Torch", quantity: 1 });
    await expect(write(hero(), attempt, attempt.gives)).rejects.toThrow("You need 2 Torch to mine that.");
    expect(holds()).toEqual({ Torch: 1 });
  });

  test("a try that fails takes what it uses and gives nothing, not even skill or experience", async () => {
    give("Torch", 1);
    const done = await go(activity({ uses: [{ item: "Torch", quantity: 1 }] }), rule({ fail_chance: 60, fail_until: 50, xp: 10 }));
    expect(done.attempt).toMatchObject({ failed: true, gives: [] });
    expect(done).toMatchObject({ skill: null, xp: null });
    expect(holds()).toEqual({});
  });

  describe("a tool that breaks", () => {
    const breaking = activity({ tool: "hand", success: { message: "", tool_chance: 50, wait: 0 } });
    const pick = rule({ tools: ["Pickaxe"], gives: [] });

    test("the one in hand is taken off and gone", async () => {
      wield("Pickaxe");
      expect((await go(breaking, pick, () => 0.4)).broke).toEqual({ item: "Pickaxe", slot: "weapon" });
      expect(holds()).toEqual({});
      expect((await equipment.list("hero")).weapon).toBeNull();
      expect(db.query("SELECT weapon FROM equipment").get()).toEqual({ weapon: null });
    });

    test("a spare goes before the one in hand", async () => {
      wield("Pickaxe"), give("Pickaxe");
      expect((await go(breaking, pick, () => 0.4)).broke).toEqual({ item: "Pickaxe", slot: null });
      expect(holds()).toEqual({ Pickaxe: 1 });
      expect((await equipment.list("hero")).weapon).toBe("Pickaxe");
    });

    test("not when the roll is past its chance", async () => {
      wield("Pickaxe");
      expect((await go(breaking, pick, () => 0.5)).broke).toBeNull();
      expect(holds()).toEqual({ Pickaxe: 1 });
    });

    test("the only one is not taken twice when it is used up as well", async () => {
      give("Torch", 1);
      const a = activity({ tool: "bags", uses: [{ item: "Torch", quantity: 1 }], success: { message: "", tool_chance: 100, wait: 0 } });
      expect((await go(a, rule({ tools: ["Torch"], gives: [] }))).broke).toBeNull();
      expect(holds()).toEqual({});
    });
  });

  describe("experience", () => {
    test("is written with the rest", async () => {
      const done = await go(activity(), rule({ xp: 30 }));
      expect(done.xp).toMatchObject({ amount: 30, before: 5, result: { xp: 30, level: 5 } });
      expect(statsRow()).toEqual({ xp: 30, level: 5 });
    });

    test("stops at gray, unless the rule set says it does not", async () => {
      await skill(200);
      expect((await go(activity(), rule({ xp: 30 }))).xp).toBeNull();
      expect((await go(activity(), rule({ xp: 30, xp_gray: false }))).xp).toMatchObject({ amount: 30 });
    });

    test("with no profession there is no gray", async () => {
      expect((await go(activity(), rule({ profession_id: null, required_skill: 0, xp: 30 }))).xp).toMatchObject({ amount: 30 });
    });

    test("is none at the level limit", async () => {
      db.run("UPDATE stats SET level = ?", [levelLimit()]);
      expect((await go(activity(), rule({ xp: 30 }), undefined, hero(levelLimit()))).xp).toBeNull();
      expect(statsRow().xp).toBe(0);
    });
  });
});

describe("the wait before the next try", () => {
  const ending = (wait: number) => ({ message: "", tool_chance: 0, wait });
  const next = async (a: Activity, who = hero()) => (await plan(who, a, rule())).refused;

  test("begins once a try is written, and is said", async () => {
    const slow = activity({ id: 71, success: ending(60_000) });
    const { attempt } = await plan(hero(), slow, rule());
    expect(await next(slow)).toBeNull();
    await write(hero(), attempt, attempt.gives);
    expect(await next(slow)).toBe("You can mine again in 60 seconds.");
    expect(await stillAllowed(hero(), attempt)).toBe("You can mine again in 60 seconds.");
    expect(await next(activity({ id: 72, success: ending(60_000) }))).toBeNull();
  });

  test("of a try that failed is the one for failing", async () => {
    const slow = activity({ id: 73, failure: ending(120_000) });
    const { attempt } = await plan(hero(), slow, rule());
    await write(hero(), { ...attempt, failed: true, gives: [] }, []);
    expect(await next(slow)).toBe("You can mine again in 2 minutes.");
  });

  test("does not begin when nothing was written", async () => {
    const slow = activity({ id: 74, success: ending(60_000), uses: [{ item: "Torch", quantity: 1 }] });
    const { attempt } = await plan(hero(), slow, rule());
    await expect(write(hero(), attempt, attempt.gives)).rejects.toThrow();
    give("Torch");
    await clearCaches();
    expect(await next(slow)).toBeNull();
  });
});
