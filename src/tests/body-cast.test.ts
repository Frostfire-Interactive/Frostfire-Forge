import { afterAll, afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";

// A player's try at a dead creature, from the press to what is written of it. In-memory SQLite, with the clock moved by hand.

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
const assets = new Map<string, any>([["items", [item("Knife"), item("Sword"), ore("Hide"), ore("Meat")]]]);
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
const { BLANK, ORIGINALS } = await import("../systems/activities/model");
const { ACTIVITY_TABLES } = await import("../systems/activities/tables");
const { DEFAULT_GAINS, DEFAULT_RANKS } = await import("../systems/skillrules");
const bodies = await import("../systems/activities/bodies");
const { activities, ruleSets } = await import("../systems/activities/store");
const { castBody } = await import("../socket/bodycast");
const { handClock, scene } = await import("./line-helpers");
const { LinkCalls, linkCalls } = await import("../cluster/linkcalls");
const { grantKey, grants } = await import("../cluster/grants");
const { MemoryStore } = await import("../cluster/memorystore");
const { answerBody } = await import("../systems/activities/bodyremote");
const { linkPair, settle: turns } = await import("./cluster-fakelink");

const SKIN = 1, BUTCHER = 2, WOLF = 7;
const { name: _name, ...gathering } = ORIGINALS.gathering, original = { ...gathering, texts: BLANK.texts };
const bar = (text: string, ms: number) => ({ kind: "cast", text, ms, still: true, animation: null, face: true });
const activity = (id: number, name: string, over = {}) =>
  db.run("INSERT OR REPLACE INTO activities (id, name, definition) VALUES (?, ?, ?)", [id, name, JSON.stringify({ ...original, where: "creatures", verb: name.toLowerCase(), tool: "hand", steps: [bar(name, 1000)], ...over })]);
const rule = (id: number, activity_id: number, item: string, over: Record<string, unknown> = {}) => {
  const row = {
    id, name: item, activity_id, profession_id: 1, required_skill: 1, tools: '["Knife"]', gives: JSON.stringify([{ item, chance: 100, min: 2, max: 2, skill: 0 }]), xp: 10,
    creatures: JSON.stringify({ types: [{ type: "beast", from: 1, to: 10 }], named: [] }), ...over,
  };
  db.run(`INSERT OR REPLACE INTO activity_rules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row) as any[]);
};
const body = (over: object) => ({ ...original.body, ...over });
const give = (username: string, item: string, quantity = 1, equipped = 0) => db.run("INSERT INTO inventory (username, item, quantity, equipped) VALUES (?, ?, ?, ?)", [username, item, quantity, equipped]);
const holds = (item: string, username = "hero") => Number((db.query("SELECT SUM(quantity) AS n FROM inventory WHERE item = ? AND username = ?").get(item, username) as any).n);

// the first item given loads this: loaded here, so that the clock need not wait for it
await import("../systems/quests/objectives");

const lootOf = bodies.setLootOf(() => []), told = bodies.onBodyChanged(() => {});
afterAll(() => {
  bodies.setLootOf(lootOf);
  bodies.onBodyChanged(told);
});

let clock: ReturnType<typeof handClock>, at: ReturnType<typeof scene>, rita: ReturnType<typeof scene>;
let written: any[], lies: boolean, loot: string[], owner: string | null;
const snapshotOf = (who: any) => ({ id: who.id, username: who.username, map: "town", layerId: null, x: who.location.position.x, y: who.location.position.y, dead: false, stunned: false, casting: false, moving: false, inCombat: false, hasRoom: true });
const hooksOf = ({ hooks, seen }: ReturnType<typeof scene>) => ({
  ...hooks, inCombat: (who: any) => !!who.combat, look: async (item: string) => ({ item }),
  ask: (_who: any, choices: any) => void seen.push(["ask", choices]),
  written: async (who: any, attempt: any, what: any, messages: string[]) => void written.push({ who: who.username, gives: attempt.gives.map((one: any) => `${one.quantity} ${one.item}`), skill: what.skill?.skill ?? null, messages }),
  body: (_who: any, id: number) => (lies && id === WOLF ? { id, x: 100, y: 100, of: { type: "beast", level: 5, template: 30 }, state: bodies.bodyState(id)!, owner } : null),
  snapshot: async (who: any) => snapshotOf(who),
});
const use = async (over: object = {}, who = at) => {
  await clearCaches();
  bodies.useActivities(await activities(), await ruleSets());
  castBody(hooksOf(who), who.player, { id: WOLF, ...over });
  await clock.settled();
};
const said = (who = at) => who.seen.filter(([what]) => what === "say").map(([, text]) => text);
const goes = (until = 1e15) => bodies.bodyGoes(WOLF, until);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("CREATE TABLE stats (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, health INTEGER, max_health INTEGER, stamina INTEGER, max_stamina INTEGER, xp INTEGER, max_xp INTEGER, level INTEGER)");
  await ensureInventoryBoundColumn();
  await ensureCraftingSchema();
  for (const sql of ACTIVITY_TABLES.sqlite) db.run(sql);
  db.run("INSERT INTO professions (id, name, ranks, gains) VALUES (1, 'Skinning', ?, ?)", [JSON.stringify(DEFAULT_RANKS), JSON.stringify(DEFAULT_GAINS)]);
  for (const name of ["hero", "rita"]) {
    db.run("INSERT INTO stats (username, health, max_health, stamina, max_stamina, xp, max_xp, level) VALUES (?, 50, 100, 50, 100, 0, 100, 5)", [name]);
    db.run("INSERT INTO equipment (username, weapon) VALUES (?, 'Knife')", [name]);
    db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES (?, 1, 1, 1)", [name]);
    give(name, "Knife", 1, 1);
  }
  activity(SKIN, "Skin", { success: { message: "You got {item}.", tool_chance: 0, wait: 0 } });
  rule(11, SKIN, "Hide");
  clock = handClock();
  at = scene(clock), rita = scene(clock);
  Object.assign(rita.player, { id: "2", username: "rita" });
  for (const { player } of [at, rita]) Object.assign(player, { location: { map: "town", position: { x: 100, y: 90, direction: "down" } }, equipment: { weapon: "Knife" } });
  written = [], lies = true, loot = [], owner = null;
  bodies.setLootOf(() => loot);
  bodies.died(WOLF, ["hero"], false);
  bodies.lootKnown(WOLF);
});
afterEach(() => {
  bodies.forgetBody(WOLF);
  bodies.useActivities([], []);
});

describe("skinning a wolf", () => {
  test("takes a cast, gives hides, skill and experience, and the body goes", async () => {
    await use();
    expect(at.seen).toEqual([["bar", "Skin", 1000]]);
    expect([holds("Hide"), goes()]).toEqual([0, false]);
    await clock.pass(1000);
    expect(holds("Hide")).toBe(2);
    expect((db.query("SELECT xp FROM stats WHERE username = 'hero'").get() as any).xp).toBe(10);
    expect(written).toEqual([{ who: "hero", gives: ["2 Hide"], skill: 2, messages: ["You got 2 Hide."] }]);
    expect(goes()).toBe(true);
  });

  test("that stays lies there for what else can be done on it, and not for the same again", async () => {
    activity(SKIN, "Skin", { body: body({ goes: false }) });
    activity(BUTCHER, "Butcher");
    rule(21, BUTCHER, "Meat");
    await use({ activity: SKIN });
    await clock.pass(1000);
    expect(goes()).toBe(false);
    await use({ activity: SKIN });
    expect(said()).toEqual(["There is nothing there to use."]);
    await use();
    await clock.pass(1000);
    expect([holds("Hide"), holds("Meat"), goes()]).toEqual([2, 2, true]);
  });

  test("with two that fit asks which, and says which body", async () => {
    activity(BUTCHER, "Butcher");
    rule(21, BUTCHER, "Meat");
    await use();
    expect(at.seen).toEqual([["ask", { creature: WOLF, options: [{ id: BUTCHER, name: "Butcher" }, { id: SKIN, name: "Skin" }] }]]);
  });
});

describe("two players at one body", () => {
  test("one gets it, and the other is told and loses nothing", async () => {
    activity(SKIN, "Skin", { uses: [{ item: "Meat", quantity: 1 }] });
    give("hero", "Meat"), give("rita", "Meat");
    await use();
    await use({}, rita);
    await clock.pass(1000);
    const won = written[0].who, lost = won === "hero" ? "rita" : "hero";
    expect(written.length).toBe(1);
    expect([holds("Hide", won), holds("Hide", lost), holds("Meat", won), holds("Meat", lost)]).toEqual([2, 0, 0, 1]);
    expect(said(lost === "hero" ? at : rita)).toEqual(["Someone else was faster."]);
    expect(goes()).toBe(true);
  });

  test("a write that fails gives the body back", async () => {
    await use();
    db.run("ALTER TABLE character_professions RENAME TO gone_for_now");
    await clock.pass(1000);
    db.run("ALTER TABLE gone_for_now RENAME TO character_professions");
    expect([bodies.bodyState(WOLF)!.used, goes(), written.length, said().length]).toEqual([[], false, 0, 1]);
  });

  test("a try that failed leaves it for another", async () => {
    rule(11, SKIN, "Hide", { fail_chance: 100, fail_until: 300 });
    await use();
    await clock.pass(1000);
    expect(written).toMatchObject([{ gives: [] }]);
    expect([bodies.bodyState(WOLF)!.used, goes()]).toEqual([[], false]);
  });
});

describe("while a player is at it", () => {
  test("a body whose time is over is there until their try ends", async () => {
    await use();
    expect(goes(0)).toBe(false);
    await clock.pass(1000);
    expect(holds("Hide")).toBe(2);
    expect(goes(0)).toBe(true);
  });

  test("walking away, or leaving the game, lets go of it", async () => {
    await use();
    at.player.location.position.x++;
    await clock.pass(1000);
    expect([holds("Hide"), goes(0)]).toEqual([0, true]);
    at.player.casting = false;
    await use();
    at.world.online = false;
    await clock.pass(1000);
    expect(goes(0)).toBe(true);
  });

  test("a second press while the first begins keeps the body held for it", async () => {
    await Promise.all([use(), use()]);
    expect(at.seen).toEqual([["bar", "Skin", 1000]]);
    expect(goes(0)).toBe(false);
    await clock.pass(1000);
    expect(holds("Hide")).toBe(2);
  });

  test("a body that is gone all the same gives nothing", async () => {
    await use();
    lies = false;
    await clock.pass(1000);
    expect([holds("Hide"), said()]).toEqual([0, ["Someone else was faster."]]);
  });
});

describe("what stands in the way", () => {
  const refused = async (text: string) => {
    at.seen.length = 0;
    await use();
    expect(at.seen).toEqual([["say", text]]);
    expect(bodies.isHeld(WOLF)).toBe(false);
  };

  test("its loot, having had no part in it, the distance, the tool, full bags, and a wait", async () => {
    loot = ["rita"];
    await refused("Its loot must be taken first.");
    activity(SKIN, "Skin", { body: body({ looted: false, who: "group" }) });
    bodies.forgetBody(WOLF);
    bodies.died(WOLF, ["rita"], false);
    await refused("You had no part in killing that.");
    activity(SKIN, "Skin", { body: body({ looted: false }), success: { message: "", tool_chance: 0, wait: 300 } });
    at.player.location.position.x = 400;
    await refused(original.texts.far.replace("{verb}", "skin"));
    at.player.location.position.x = 100;
    db.run("UPDATE equipment SET weapon = NULL WHERE username = 'hero'");
    await refused(original.texts.tool.replace("{tool}", "Knife").replace("{verb}", "skin"));
    db.run("UPDATE equipment SET weapon = 'Knife'");
    for (let i = 0; i < 200; i++) give("hero", "Sword");
    await refused("Your bags are full.");
    db.run("DELETE FROM inventory WHERE item = 'Sword'");
    at.seen.length = 0;
    await use();
    await clock.pass(1000);
    expect(holds("Hide")).toBe(2);
    bodies.forgetBody(WOLF);
    bodies.died(WOLF, [], false);
    loot = [];
    await refused("You can skin again in 1 second.");
    await Bun.sleep(300);
  });

  test("a creature nothing can be done on, one that is not there, and what is no id", async () => {
    rule(11, SKIN, "Hide", { creatures: JSON.stringify({ types: [], named: [] }) });
    await refused("There is nothing there to use.");
    lies = false;
    await refused("There is nothing there to use.");
    at.seen.length = 0;
    await use({ id: "wolf" });
    expect(at.seen).toEqual([]);
  });

  test("a body with one thing open and one not is used for the open one", async () => {
    activity(BUTCHER, "Butcher", { body: body({ looted: false, goes: false }) });
    rule(21, BUTCHER, "Meat");
    loot = ["rita"];
    await use();
    expect(at.seen).toEqual([["bar", "Butcher", 1000]]);
  });
});

const FAILED = BLANK.texts.failed.replace("{verb}", "skin");

describe("a body that lies on a neighboring server", () => {
  // "a" is the player's server and "b" the body's: one process here, so that both see the one body
  const other = new LinkCalls();
  let serve: (request: any, from: string) => any, asked: string[], link: ReturnType<typeof linkPair>, store: InstanceType<typeof MemoryStore>;
  const answer = (request: any, from: string) => {
    asked.push(request.phase);
    return answerBody(request, from, {
      bodyOn: (id) => (lies && id === WOLF ? { map: "town", layerId: null, x: 100, y: 100, of: { type: "beast", level: 5, template: 30 }, state: bodies.bodyState(id)! } : null),
      ownerOf: () => "a", mirrorOf: () => ({ username: "hero", location: at.player.location }), lag: () => 1000,
    });
  };
  beforeEach(() => {
    owner = "b", asked = [];
    link = linkPair();
    linkCalls.attach(link.a);
    other.attach(link.b);
    serve = answer;
    store = new MemoryStore();
    grants.attach(store, "a");
  });
  afterEach(() => {
    linkCalls.detach();
    other.detach();
    grants.detach();
  });
  other.handle("BODY_REQUEST", (request, from) => serve(request, from));
  const parked = async () => [...(store as any).values.keys()].filter((key) => key.startsWith(grantKey(""))).length;
  const begin = async () => { await use(); await turns(); await clock.settled(); };
  const end = async () => { await clock.pass(1000); await turns(); await clock.settled(); await turns(); };

  test("is held there, used up there and written here, and what was handed over is claimed", async () => {
    await begin();
    expect([asked, bodies.isHeld(WOLF)]).toEqual([["start"], true]);
    await end();
    expect(holds("Hide")).toBe(2);
    expect(written).toEqual([{ who: "hero", gives: ["2 Hide"], skill: 2, messages: ["You got 2 Hide."] }]);
    expect([asked.slice(0, 2), bodies.isHeld(WOLF), goes(), await parked()]).toEqual([["start", "finish"], false, true, 0]);
  });

  test("is refused there in the player's own words, before the steps and after them", async () => {
    serve = () => ({ ok: false, reason: "far" });
    await begin();
    expect(at.seen).toEqual([["say", BLANK.texts.far.replace("{verb}", "skin")]]);
    at.seen.length = 0;
    serve = answer;
    await begin();
    serve = () => ({ ok: false, reason: "lost" });
    await end();
    expect([said(), holds("Hide"), written]).toEqual([[BLANK.texts.lost], 0, []]);
  });

  test("is let go there by one who breaks off", async () => {
    await begin();
    at.player.location.position.x++;
    await end();
    expect([asked, bodies.isHeld(WOLF), holds("Hide")]).toEqual([["start", "leave"], false, 0]);
  });

  test("a second press while the first begins is not asked for there, and lets nothing go", async () => {
    await Promise.all([use(), use()]);
    await turns(); await clock.settled(); await turns();
    expect([asked, bodies.isHeld(WOLF)]).toEqual([["start"], true]);
    await end();
    expect(asked.slice(0, 2)).toEqual(["start", "finish"]);
  });

  test("a failed try is written here alone, and leaves it", async () => {
    rule(11, SKIN, "Hide", { fail_chance: 100, fail_until: 300 });
    await begin();
    await end();
    expect([asked, written.length, bodies.bodyState(WOLF)!.used]).toEqual([["start", "leave"], 1, []]);
  });

  test("what cannot be written here is parked again, for one who left too", async () => {
    await begin();
    serve = async (request, from) => {
      const answered = await answer(request, from);
      at.world.online = false;
      return answered;
    };
    await end();
    expect([holds("Hide"), written, await parked()]).toEqual([0, [], 1]);
  });

  test("an answer that gives something else than was settled gives nothing", async () => {
    await begin();
    serve = () => ({ ok: true, gives: [{ item: "Hide", quantity: 50 }] });
    await end();
    expect([holds("Hide"), said()]).toEqual([0, [FAILED]]);
  });

  test("a server that is down is a try that failed, and takes nothing", async () => {
    link.b.setUp(false);
    await begin();
    expect([said(), asked, holds("Hide")]).toEqual([[FAILED], [], 0]);
  });
});
