import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// Professions: training ranks, how many a player can have, skill going up and dropping one. Run against a real
// (in-memory) SQLite database.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const statement = db.query(sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO"));
  if (/^\s*(SELECT|PRAGMA)\b/i.test(sql)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const { atomically } = await import("../services/batch");
const { ensureCraftingSchema } = await import("../systems/crafting");
const professions = await import("../systems/professions");
const { DEFAULT_GAINS } = await import("../systems/skillrules");
const { listener } = await import("../modules/event_bus");
const { Events } = await import("../systems/events");

const RANKS = [
  { name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 10 },
  { name: "Journeyman", raise: 75, skill: 50, level: 10, cost: 500 },
];
function made(name: string, over: Record<string, any> = {}): number {
  const p = { kind: "primary", start_skill: 1, ranks: RANKS, gains: DEFAULT_GAINS, ...over };
  db.run("INSERT INTO professions (name, kind, start_skill, ranks, gains) VALUES (?, ?, ?, ?, ?)", [name, p.kind, p.start_skill, JSON.stringify(p.ranks), JSON.stringify(p.gains)]);
  return Number((db.query("SELECT MAX(id) AS id FROM professions").get() as any).id);
}
const rows = () => db.query("SELECT profession_id, skill, ranks_trained FROM character_professions WHERE username = 'hero' ORDER BY profession_id").all() as any[];
const train = async (id: number, level = 60) => {
  const profession = (await professions.professionById(id))!;
  return atomically(["hero"], (batch) => professions.trainRank(batch, "hero", level, profession)).then(() => null, (error) => error.message);
};
const raise = (id: number, required = 1, roll = 0) => atomically(["hero"], (batch) => professions.raise(batch, "hero", id, DEFAULT_GAINS, required, roll));
async function setSkill(id: number, skill: number) {
  db.run("UPDATE character_professions SET skill = ? WHERE username = 'hero' AND profession_id = ?", [skill, id]);
  await clearCaches();
}
async function heard<T>(event: string, work: () => Promise<T>): Promise<any[]> {
  const got: any[] = [];
  const hear = (e: any) => got.push(e);
  listener.on(event as any, hear);
  try { await work(); } finally { listener.off(event as any, hear); }
  return got;
}

beforeEach(async () => {
  db = new Database(":memory:");
  expect(await ensureCraftingSchema()).toBe(true);
  await clearCaches();
});

describe("training", () => {
  test("the first rank is learning the profession, at its starting skill", async () => {
    const id = made("Mining", { start_skill: 5 });
    expect(await professions.skillIn("hero", id)).toBeNull();
    const told = await heard(Events.PROFESSION_LEARNED, () => train(id));
    expect(rows()).toEqual([{ profession_id: id, skill: 5, ranks_trained: 1 }]);
    expect(await professions.skillIn("Hero", id)).toBe(5);
    expect(told).toEqual([{ username: "hero", profession: "Mining", rank: "Apprentice" }]);
  });

  test("the next rank needs its character level and its skill", async () => {
    const id = made("Mining");
    const mining = (await professions.professionById(id))!;
    await train(id);
    expect(await professions.cannotTrain("hero", 9, mining)).toBe("You need to be level 10 and have 50 Mining.");
    expect(await professions.cannotTrain("hero", 10, mining)).toBe("You need 50 Mining for that.");
    expect(await professions.trainNeeds("hero", 9, mining)).toEqual([{ text: "Level 10", met: false }, { text: "Mining (50)", met: false }]);
    expect(await professions.trainNeeds("hero", 10, mining)).toEqual([{ text: "Level 10", met: true }, { text: "Mining (50)", met: false }]);
    expect(await train(id, 10)).toBe("You need 50 Mining for that.");
    await setSkill(id, 50);
    expect(await professions.cannotTrain("hero", 9, mining)).toBe("You need to be level 10.");
    expect(await professions.cannotTrain("hero", 10, mining)).toBeNull();
    expect(await train(id, 10)).toBeNull();
    expect(rows()).toEqual([{ profession_id: id, skill: 50, ranks_trained: 2 }]);
    expect(await professions.cannotTrain("hero", 10, mining)).toBe("You already know every rank of Mining.");
  });

  test("only so many primary professions, and any number of secondary ones", async () => {
    const [mining, smithing, sewing] = ["Mining", "Blacksmithing", "Tailoring"].map((name) => made(name));
    const cooking = made("Cooking", { kind: "secondary" });
    expect(await train(mining!)).toBeNull();
    expect(await train(smithing!)).toBeNull();
    expect(await train(sewing!)).toBe("You can only have 2 primary professions.");
    expect(await train(cooking)).toBeNull();
    await setSkill(mining!, 50);
    expect(await train(mining!)).toBeNull();
  });

  test("two primary ones trained at once at the limit: one is learned", async () => {
    const ids = ["Mining", "Blacksmithing", "Tailoring"].map((name) => made(name));
    await train(ids[0]!);
    const answers = await Promise.all([train(ids[1]!), train(ids[2]!)]);
    expect(answers.filter((a) => a === null).length).toBe(1);
    expect(rows().length).toBe(2);
  });
});

describe("skill", () => {
  test("goes up by the color, up to what the ranks allow, and says so once written", async () => {
    const id = made("Mining");
    await train(id);
    const told = await heard(Events.PROFESSION_SKILL_UP, async () => {
      expect(await raise(id)).toEqual({ skill: 2, profession: "Mining" });
    });
    expect(told).toEqual([{ username: "hero", profession: "Mining", skill: 2 }]);
    expect(rows()[0].skill).toBe(2);
    expect(await professions.skillIn("hero", id)).toBe(2);
    await setSkill(id, 75);
    expect(await raise(id, 75)).toBeNull();
    expect(await professions.skillIn("hero", id)).toBe(75);
  });

  test("a batch undone gives no skill and tells nobody", async () => {
    const id = made("Mining");
    await train(id);
    const told = await heard(Events.PROFESSION_SKILL_UP, () =>
      atomically(["hero"], async (batch) => {
        await professions.raise(batch, "hero", id, DEFAULT_GAINS, 1, 0);
        throw new Error("no");
      }).catch(() => {}));
    expect(told).toEqual([]);
    expect(await professions.skillIn("hero", id)).toBe(1);
  });

  test("a player over the limit of ranks since cut keeps their skill, and does not gain", async () => {
    const id = made("Mining");
    await train(id);
    await setSkill(id, 50);
    await train(id);
    await setSkill(id, 140);
    db.run("UPDATE professions SET ranks = ? WHERE id = ?", [JSON.stringify(RANKS.slice(0, 1)), id]);
    await professions.forgetProfessions();
    expect(await raise(id, 140)).toBeNull();
    expect(await professions.skillIn("hero", id)).toBe(140);
    expect(await professions.cannotTrain("hero", 60, (await professions.professionById(id))!)).toBe("You already know every rank of Mining.");
  });

  test("a profession never learned does not go up", async () => {
    expect(await raise(made("Mining"))).toBeNull();
    expect(rows()).toEqual([]);
  });
});

describe("dropping a profession", () => {
  test("takes its skill, its ranks and the recipes learned for it, and no others", async () => {
    const mining = made("Mining"), cooking = made("Cooking", { kind: "secondary" });
    await train(mining);
    await train(cooking);
    db.run("INSERT INTO crafting_recipes (id, name, station, materials, result_item, profession_id) VALUES (1, 'Bar', 'forge', '[]', 'Bar', ?), (2, 'Stew', 'cooking_fire', '[]', 'Stew', ?)", [mining, cooking]);
    db.run("INSERT INTO crafting_known (username, recipe_id) VALUES ('hero', 1), ('hero', 2), ('other', 1)");
    const told = await heard(Events.PROFESSION_DROPPED, async () => {
      expect(await professions.drop("hero", mining)).toEqual({ ok: true, name: "Mining" });
    });
    expect(told).toEqual([{ username: "hero", profession: "Mining" }]);
    expect(rows().map((r) => r.profession_id)).toEqual([cooking]);
    expect(await professions.skillIn("hero", mining)).toBeNull();
    expect(db.query("SELECT username, recipe_id FROM crafting_known ORDER BY username, recipe_id").all()).toEqual([
      { username: "hero", recipe_id: 2 }, { username: "other", recipe_id: 1 },
    ]);
  });

  test("is refused for one the player does not have", async () => {
    const mining = made("Mining");
    expect(await professions.drop("hero", mining)).toEqual({ ok: false, message: "You do not have that profession." });
    expect(await professions.drop("hero", 99)).toEqual({ ok: false, message: "You do not have that profession." });
  });
});
