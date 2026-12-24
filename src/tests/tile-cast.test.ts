import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// A player's try at a marked tile, from the click to what is written of it. In-memory SQLite, with the clock moved by hand.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));
const item = (name: string) => ({ name, quality: "common", type: "equipment", equipable: true, equipment_slot: "weapon", description: "" }) as unknown as Item;
const ore = (name: string) => ({ name, quality: "rare", type: "miscellaneous", description: "" }) as unknown as Item;
const assets = new Map<string, any>([["items", [item("Pickaxe"), item("Wooden Fishing Rod"), item("Sword"), ore("Copper Ore"), ore("Trout"), ore("Boot"), ore("Bait")]]]);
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
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const { ensureCraftingSchema } = await import("../systems/crafting");
const { ORIGINALS } = await import("../systems/activities/model");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");
const tiles = await import("../systems/activities/tiles");
const { forgetLine, landLine, reelLine } = await import("../socket/linecast");
const { castTile } = await import("../socket/tilecast");
const { handClock, scene } = await import("./line-helpers");

const FISH = 1, MINE = 2;
const { name: _fishing, ...fishing } = ORIGINALS.fishing;
const line = { ...fishing.steps[0]!, bite_from: 3000, bite_to: 3000 };
const bars = [{ kind: "cast", text: "Mining", ms: 1000, still: true, animation: null, face: true }, { kind: "cast", text: "Breaking", ms: 500, still: true, animation: null, face: true }];
const activity = (id: number, name: string, over = {}) =>
  db.run("INSERT OR REPLACE INTO activities (id, name, definition) VALUES (?, ?, ?)", [id, name, JSON.stringify({ ...fishing, steps: [line], verb: name.toLowerCase(), ...over })]);
const rule = (id: number, activity_id: number, tools: string[], item: string, over: Record<string, unknown> = {}) => {
  const row = { id, name: item, activity_id, profession_id: 1, required_skill: 1, tools: JSON.stringify(tools), gives: JSON.stringify([{ item, chance: 100, min: 1, max: 1, skill: 0 }]), ...over };
  db.run(`INSERT OR REPLACE INTO activity_rules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as any[]);
};
const mark = (tile: number, activity_id: number, rule_id: number | null) => db.run("INSERT INTO activity_tiles VALUES ('rocks', ?, ?, ?, 1)", [tile, activity_id, rule_id]);
const give = (item: string, quantity = 1) => db.run("INSERT INTO inventory (username, item, quantity) VALUES ('hero', ?, ?)", [item, quantity]);
const fill = () => { for (let i = 0; i < 200; i++) give("Sword"); };
const holds = (item: string) => Number((db.query("SELECT SUM(quantity) AS n FROM inventory WHERE item = ?").get(item) as any).n);
const skill = () => (db.query("SELECT skill FROM character_professions").get() as any).skill;
const wield = (weapon: string | null) => {
  db.run("UPDATE equipment SET weapon = ?", [weapon]);
  at.player.equipment.weapon = weapon;
};

// the first item given loads this: loaded here, so that the clock need not wait for it
await import("../systems/quests/objectives");

let clock: ReturnType<typeof handClock>, at: ReturnType<typeof scene>;
let written: any[];
const click = async (over: object = {}) => {
  await clearCaches();
  await tiles.refreshTiles();
  const hooks = {
    ...at.hooks, inCombat: (who: any) => !!who.combat, look: async (item: string) => ({ item }),
    show: (_who: any, { state, item }: any) => void at.seen.push(item ? [state, item] : [state]),
    ask: (_who: any, choices: any) => void at.seen.push(["ask", choices]),
    written: async (_who: any, attempt: any, what: any, messages: string[]) => void written.push({ failed: attempt.failed, gives: attempt.gives.map((one: any) => one.item), skill: what.skill?.skill ?? null, xp: what.xp, broke: what.broke, messages }),
  };
  castTile(hooks, at.player, { x: 100, y: 100, ...over });
  await clock.settled();
};
const said = () => at.seen.filter(([what]) => what === "say").map(([, text]) => text);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("CREATE TABLE stats (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, health INTEGER, max_health INTEGER, stamina INTEGER, max_stamina INTEGER, xp INTEGER, max_xp INTEGER, level INTEGER)");
  db.run("INSERT INTO stats (username, health, max_health, stamina, max_stamina, xp, max_xp, level) VALUES ('hero', 50, 100, 50, 100, 0, 100, 5)");
  db.run("INSERT INTO equipment (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  await ensureCraftingSchema();
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Outdoors', ?, ?)", [JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, 1, 1)");
  activity(FISH, "Fish"), activity(MINE, "Mine", { steps: bars, success: { message: "You mined {item}.", tool_chance: 100 } });
  rule(11, FISH, ["Wooden Fishing Rod"], "Trout"), rule(21, MINE, ["Pickaxe"], "Copper Ore", { xp: 10 });
  mark(3, FISH, 11);
  assets.set("maps", [{
    name: "town.json",
    data: { width: 20, height: 20, tilewidth: 16, tileheight: 16, tilesets: [{ firstgid: 1, image: "rocks.png" }], layers: [{ type: "tilelayer", name: "Ground", width: 20, height: 20, data: Array(400).fill(4) }] },
  }]);
  clock = handClock();
  at = scene(clock);
  at.player.location.position.y = 90;
  written = [];
  wield("Wooden Fishing Rod");
});
afterEach(() => forgetLine("1"));

/** Waits for the bite, and lands what bit. */
const land = async () => {
  await clock.pass(3000);
  landLine("1");
  await clock.pass(1000);
};

describe("a line", () => {
  test("lands what the rule set gives, with the skill, and holds it up", async () => {
    await click();
    expect(holds("Trout")).toBe(0);
    await land();
    expect(holds("Trout")).toBe(1);
    expect(skill()).toBe(2);
    expect(written).toEqual([{ failed: false, gives: ["Trout"], skill: 2, xp: null, broke: null, messages: [] }]);
    expect(at.seen).toEqual([["cast"], ["bite"], ["reel"], ["catch", "Trout"]]);
    await clock.pass(950);
    expect(at.player.casting).toBe(false);
  });

  test("brings what it began with, though its rule set was saved anew or deleted meanwhile", async () => {
    for (const change of [() => rule(11, FISH, ["Wooden Fishing Rod"], "Boot"), () => db.run("DELETE FROM activity_rules WHERE id = 11")]) {
      await click();
      change();
      await clearCaches();
      await land();
      await clock.pass(950);
      rule(11, FISH, ["Wooden Fishing Rod"], "Trout");
    }
    expect([holds("Trout"), holds("Boot")]).toEqual([2, 0]);
  });

  test("with bags that filled meanwhile brings nothing and takes nothing", async () => {
    activity(FISH, "Fish", { uses: [{ item: "Bait", quantity: 1 }] });
    give("Bait", 2);
    await click();
    fill();
    await clearCaches();
    await land();
    expect(said()).toEqual(["Your bags are full. The fish got away."]);
    expect([holds("Trout"), holds("Bait")]).toEqual([0, 2]);
    expect(at.seen.at(-1)).toEqual(["end"]);
  });

  test("held too long fails, and takes what a try uses", async () => {
    activity(FISH, "Fish", { uses: [{ item: "Bait", quantity: 1 }] });
    give("Bait", 2);
    await click();
    await clock.pass(3000);
    reelLine("1");
    await clock.pass(60_000);
    expect([holds("Trout"), holds("Bait"), skill()]).toEqual([0, 1, 1]);
    expect(written).toEqual([{ failed: true, gives: [], skill: null, xp: null, broke: null, messages: ["The fish got away."] }]);
    expect(at.seen.at(-1)).toEqual(["end"]);
  });

  test("can be cast anew while it is out, and only the new one lands", async () => {
    await click();
    await clock.pass(1000);
    await click();
    expect(at.seen).toEqual([["cast"], ["end"], ["cast"]]);
    await clock.pass(2000);
    landLine("1");
    expect(at.seen.at(-1)).toEqual(["cast"]);
    await clock.pass(1000);
    landLine("1");
    await clock.pass(1000);
    expect(holds("Trout")).toBe(1);
  });
});

describe("cast bars", () => {
  beforeEach(() => {
    db.run("DELETE FROM activity_tiles");
    mark(3, MINE, 21);
    wield("Pickaxe");
    db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES ('hero', 'Pickaxe', 1, 1)");
  });

  test("play in order, and give once they are through: items, skill, experience, and the tool breaks", async () => {
    await click();
    await clock.pass(1499);
    expect(holds("Copper Ore")).toBe(0);
    await clock.pass(1);
    expect(at.seen).toEqual([["bar", "Mining", 1000], ["bar", "Breaking", 500]]);
    expect([holds("Copper Ore"), holds("Pickaxe"), skill()]).toEqual([1, 0, 2]);
    expect((db.query("SELECT xp FROM stats").get() as any).xp).toBe(10);
    expect(written).toMatchObject([{ failed: false, broke: { item: "Pickaxe", slot: "weapon" }, messages: ["You mined Copper Ore.", "Your Pickaxe broke."] }]);
    expect(at.player.casting).toBe(false);
  });

  test("give nothing when they were broken off, or when combat began", async () => {
    await click();
    at.player.location.position.x += 1;
    await clock.pass(2000);
    expect(at.seen.at(-1)).toEqual(["interrupt"]);
    await click();
    await clock.pass(1000);
    at.player.combat = true;
    await clock.pass(500);
    expect(said()).toEqual(["You can't mine while in combat."]);
    expect([holds("Copper Ore"), written.length]).toEqual([0, 0]);
  });

  test("a click during them changes nothing", async () => {
    await click();
    await click();
    await clock.pass(1500);
    expect(at.seen.length).toBe(2);
    expect(written.length).toBe(1);
  });

  test("a spot that gave something is bare after it, with what is near; one that gave nothing is not", async () => {
    const DIG = 3;
    activity(DIG, "Dig", { steps: bars, spots: { rests: 60_000, around: 16 } });
    rule(31, DIG, ["Pickaxe"], "Copper Ore", { fail_chance: 100, fail_until: 1000 });
    db.run("DELETE FROM activity_tiles");
    mark(3, DIG, 31);
    await click();
    await clock.pass(1500);
    expect(written).toMatchObject([{ failed: true }]);
    rule(31, DIG, ["Pickaxe"], "Copper Ore");
    await click();
    await clock.pass(1500);
    expect(holds("Copper Ore")).toBe(1);
    // the same tile, and the next: another corner of them is no other spot
    for (const x of [96, 111, 112, 127]) await click({ x });
    expect(said().slice(-4)).toEqual(Array(4).fill("There is nothing left to dig there for now."));
    await click({ x: 128 });
    await clock.pass(1500);
    expect(holds("Copper Ore")).toBe(2);
  });
});

describe("what stands in the way", () => {
  const refused = async (text: string, over: object = {}) => {
    at.seen.length = 0;
    await click(over);
    expect(at.seen).toEqual([["say", text]]);
    expect(at.player.casting).toBeFalsy();
  };

  test("a death, a stun, combat, the distance, and no rule set, in the activity's words", async () => {
    for (const [change, text] of [[{ isDead: true }, "You can't fish while dead."], [{ stunned: true }, "You can't fish while stunned."], [{ combat: true }, "You can't fish while in combat."]] as const) {
      Object.assign(at.player, change);
      await refused(text);
      Object.assign(at.player, { isDead: false, stunned: false, combat: false });
    }
    at.player.location.position.x = 357;
    await refused("That is too far away to cast.");
    at.player.location.position.x = 100;
    wield(null);
    await refused("Equip Wooden Fishing Rod to fish here.");
    rule(11, FISH, [], "Trout");
    await refused("You can't fish there yet.");
    db.run("UPDATE activity_tiles SET rule_id = NULL");
    await refused("You can't fish there yet.");
  });

  test("walking, only where the first step is one to stand still for", async () => {
    at.player.moving = true;
    db.run("UPDATE activity_tiles SET activity_id = ?, rule_id = 21", [MINE]);
    wield("Pickaxe");
    await refused("You must stand still to mine.");
    db.run("UPDATE activity_tiles SET activity_id = ?, rule_id = 11", [FISH]);
    wield("Wooden Fishing Rod");
    at.seen.length = 0;
    await click();
    expect(at.seen).toEqual([["cast"]]);
  });

  test("full bags", async () => {
    fill();
    await refused("Your bags are full.");
  });

  test("a tile of no activity, or one that is not done there", async () => {
    await refused("There is nothing there to use.", { activity: MINE });
    await refused("There is nothing there to use.", { activity: "1" });
    db.run("DELETE FROM activity_tiles");
    await refused("There is nothing there to use.");
    at.seen.length = 0;
    await click({ x: "here" });
    expect(at.seen).toEqual([]);
  });
});

test("two that could be meant are asked about, and the one picked is done", async () => {
  mark(3, MINE, 21);
  rule(21, MINE, ["Wooden Fishing Rod"], "Copper Ore");
  await click();
  expect(at.seen).toEqual([["ask", { x: 100, y: 100, options: [{ id: FISH, name: "Fish" }, { id: MINE, name: "Mine" }] }]]);
  await click({ activity: MINE });
  expect(at.seen.at(-1)).toEqual(["bar", "Mining", 1000]);
});
