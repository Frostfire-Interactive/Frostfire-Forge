import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

// Subclasses: the store, choosing and changing one (systems/subclasschoice.ts), and their part of the class editor.

const engine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (engine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = engine;
});

let db = new Database(":memory:");
mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, values: any[] = []) => {
    // (as sqldatabase.worker.ts hands MySQL's form to SQLite)
    const statement = db.prepare(sql.replace(/INSERT IGNORE/i, "INSERT OR IGNORE").replace(/ON DUPLICATE KEY UPDATE/i, "ON CONFLICT DO UPDATE SET"));
    if (/^\s*select/i.test(sql)) return statement.all(...values);
    const done = statement.run(...values);
    return { affectedRows: done.changes, lastInsertRowid: Number(done.lastInsertRowid) };
  },
}));

const cache = new Map<string, any>();
mock.module("../services/assetCache", () => ({
  default: {
    onChange: () => () => {},
    get: async (key: string) => cache.get(key),
    set: async (key: string, value: any) => cache.set(key, value),
    add: async (key: string, value: any) => cache.set(key, value),
  },
}));

const { clearCaches } = await import("../services/datacache");
const { default: playerCache } = await import("../services/playermanager");
const { CLASSES_TABLE } = await import("../systems/classtable");
const { default: classes, ensureClassSchema } = await import("../systems/classes");
const { default: subclasses, ensureSubclassSchema } = await import("../systems/subclasses");
const { chooseSubclass, choiceRefusal, hotbarWithout, roleOfCharacter, rolesOf, sendsOldHotbar, sendSubclass, subclassFor, subclassView } = await import("../systems/subclasschoice");
const { decay, dropResource, gainResource, resourceValue, spendResource } = await import("../systems/resources");
const editor = await import("../systems/classeditor");
const { default: player } = await import("../systems/player");
const { Events, listener } = await import("../systems/events");
const { loadGameSettings, setting } = await import("../systems/gamesettings/store");

const spell = (id: number, name: string, over: object = {}) => ({ id, name, icon: null, description: `${name}.`, damage: 5, effects: [], ...over });
const ADMIN = { id: "a", username: "boss", isAdmin: true, isGuest: false, permissions: [] };
const subclass = (over: object = {}) => ({
  id: null, class_id: 1, name: "Ember", role: "Damage", description: "Burns.", passive_name: "Kindling", passive_text: "Crits burn.",
  passives: [{ type: "crit_resource", value: 1 }], resource: { name: "Cinders", max: 5, color: "#ff8800", decaySeconds: 10 },
  spells: [{ spell: "ember_bolt", level: 10 }, { spell: "ember_bolt_ii", level: 20 }], look: "glow", look_style: { name: "", color: "#ff8800", strength: 40, transparency: 0, edge: "", edge_strength: 0 }, ...over,
});

let hero: any;
let sent: { type: string; data: any }[];
const hooks = { cast: async (who: any) => who, changed: () => {} };
const learned = () => (db.prepare("SELECT spell FROM learned_spells ORDER BY spell").all() as any[]).map((r) => r.spell);
const saved = () => (db.prepare("SELECT subclass_id FROM characters WHERE id = 7").get() as any).subclass_id;

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE accounts (id INTEGER PRIMARY KEY, username TEXT, class_id INTEGER)");
  db.run("CREATE TABLE characters (id INTEGER PRIMARY KEY, account_id INTEGER, name TEXT, name_key TEXT, class_id INTEGER, deleted_at TEXT)");
  db.run("CREATE TABLE learned_spells (character_id INTEGER, spell TEXT, UNIQUE(character_id, spell))");
  db.run("CREATE TABLE currency (character_id INTEGER PRIMARY KEY, copper INTEGER, silver INTEGER, gold INTEGER)");
  db.run("CREATE TABLE clientconfig (character_id INTEGER PRIMARY KEY, hotbar_config TEXT, inventory_config TEXT)");
  db.run(CLASSES_TABLE.sqlite);
  db.run("INSERT INTO characters (id, account_id, name, name_key, class_id) VALUES (7, 1, 'hero', 'hero', 1)");
  db.run("INSERT INTO clientconfig (character_id, hotbar_config) VALUES (7, '{\"1\":\"bolt\",\"2\":null}')");
  db.run("INSERT INTO currency VALUES (7, 50, 2, 0)");
  cache.set("spells", [spell(1, "bolt"), spell(2, "ember_bolt"), spell(3, "ember_bolt_ii", { replaces: "ember_bolt" }), spell(4, "frost_bolt")]);
  cache.set("items", []);
  cache.set("particles", [{ name: "glow" }]);
  await clearCaches();
  await ensureClassSchema();
  expect(await ensureSubclassSchema()).toBe(true);
  await classes.save({
    name: "Mage", description: "", max_health: 1, max_stamina: 1, stat_damage: 0, stat_healing: 0, stat_armor: 0, stat_critical_chance: 0, stat_critical_damage: 0,
    stat_avoidance: 0, spells: [{ spell: "bolt", level: 1 }], items: [], look: "", look_style: { name: "", color: "", strength: 0, transparency: 0, edge: "", edge_strength: 0 },
  });
  await subclasses.save(subclass());
  await subclasses.save(subclass({ name: "Frost", passives: [], resource: null, spells: [{ spell: "frost_bolt", level: 10 }], look: "" }));
  sent = [];
  hero = {
    id: "s-7", characterId: 7, username: "hero", characterClass: 1, subclassId: null, stats: { level: 25 }, location: { map: "overworld" },
    wt: { readyState: 1, send: (p: any) => sent.push(JSON.parse(new TextDecoder().decode(p))) },
  };
  playerCache.add(hero.id, hero);
  dropResource(hero);
});

describe("choosing a subclass", () => {
  test("the window offers the subclasses with their first ranks, and asks by itself once", async () => {
    const view = (await subclassView(hero))!;
    expect(view).toMatchObject({ className: "Mage", unlockLevel: 10, unlocked: true, current: null, prompt: true });
    expect(view.options.map((o) => o.name)).toEqual(["Ember", "Frost"]);
    expect(view.options[0]!.spells.map((s) => s.name)).toEqual(["ember_bolt"]);
    expect((await subclassView({ ...hero, stats: { level: 9 } }))!).toMatchObject({ unlocked: false, prompt: false });
    expect(await subclassView({ ...hero, characterClass: 99 })).toBeNull();
  });

  test("the first one takes a cast too, is free, and teaches the spells of the levels passed", async () => {
    await chooseSubclass(hero, 1, { ...hooks, cast: async () => null });
    expect([hero.subclassId, saved()]).toEqual([null, null]);
    const casts: any[] = [];
    await chooseSubclass(hero, 1, { ...hooks, cast: async (who, name, ms) => { casts.push([name, ms]); return who; } });
    expect(casts).toEqual([["Activating Ember specialization...", 10_000]]);
    expect(hero.subclassId).toBe(1);
    expect(saved()).toBe(1);
    expect(learned()).toEqual(["bolt", "ember_bolt", "ember_bolt_ii"]);
    expect(sent.map((p) => p.type)).toEqual(expect.arrayContaining(["SPELLS", "HOTBAR", "SUBCLASS", "RESOURCE"]));
    // the character sheet and the window show it: no notice says it again
    expect(sent.map((p) => p.type)).not.toContain("NOTIFY");
    expect(sent.find((p) => p.type === "SUBCLASS")!.data).toMatchObject({ current: 1, prompt: false });
    expect(sent.find((p) => p.type === "RESOURCE")!.data).toEqual({ name: "Cinders", value: 0, max: 5, color: "#ff8800" });
  });

  test("a change takes a cast, drops the old spells and brings each subclass its own hotbar", async () => {
    await chooseSubclass(hero, 1, hooks);
    await player.saveHotBarConfig("hero", { 1: "bolt", 2: "ember_bolt" });
    const casts: number[] = [];
    await chooseSubclass(hero, 2, { ...hooks, cast: async (who, _name, ms) => { casts.push(ms); return who; } });
    expect(casts).toEqual([10_000]);
    expect(learned()).toEqual(["bolt", "frost_bolt"]);
    expect(sent.filter((p) => p.type === "HOTBAR").at(-1)!.data.hotbar).toEqual({ 1: "bolt", 2: null });
    await player.saveHotBarConfig("hero", { 1: "frost_bolt", 2: "bolt" });
    await chooseSubclass(hero, 1, hooks);
    expect(sent.filter((p) => p.type === "HOTBAR").at(-1)!.data.hotbar).toEqual({ 1: "bolt", 2: "ember_bolt" });
    await chooseSubclass(hero, 2, hooks);
    expect(sent.filter((p) => p.type === "HOTBAR").at(-1)!.data.hotbar).toEqual({ 1: "frost_bolt", 2: "bolt" });
  });

  test("in combat once the cast is over, it changes nothing", async () => {
    await chooseSubclass(hero, 1, { ...hooks, cast: async (who) => ({ ...who, combat: true }) });
    expect(saved()).toBeNull();
    expect(sent.filter((p) => p.type === "NOTIFY").at(-1)!.data.message).toBe("You cannot do that in combat.");
  });

  test("a broken cast changes nothing", async () => {
    await chooseSubclass(hero, 1, hooks);
    await chooseSubclass(hero, 2, { ...hooks, cast: async () => null });
    expect(hero.subclassId).toBe(1);
    expect(saved()).toBe(1);
  });

  test("is refused in combat, dead, in a dungeon copy, too low, walking, and for another class's subclass", async () => {
    const [ember] = await subclasses.list();
    expect(choiceRefusal(hero, ember!)).toBeNull();
    for (const over of [{ combat: true }, { isDead: true }, { isGhost: true }, { stats: { level: 9 } }, { casting: true }, { moving: true }, { stunnedUntil: Date.now() + 1000 }, { characterClass: 2 }, { subclassId: 1 }]) {
      expect(choiceRefusal({ ...hero, ...over }, ember!)).not.toBeNull();
    }
    expect(choiceRefusal(hero, null)).not.toBeNull();
    await chooseSubclass({ ...hero, combat: true }, 1, hooks);
    expect(saved()).toBeNull();
    expect(sent.map((p) => p.type)).toEqual(["NOTIFY"]);
  });

  test("a deleted subclass leaves its characters with none", async () => {
    await chooseSubclass(hero, 1, hooks);
    await subclasses.remove(1);
    expect(subclasses.held(hero)).toBeNull();
    expect(await subclassView(hero)).toMatchObject({ current: null, prompt: true });
    expect(await rolesOf(["hero"])).toEqual({ hero: { className: "Mage", subclass: null, role: null } });
  });

  test("the party sees class, subclass and role", async () => {
    await chooseSubclass(hero, 1, hooks);
    expect(await rolesOf(["hero", "nobody"])).toEqual({ hero: { className: "Mage", subclass: "Ember", role: "Damage" } });
    expect(await roleOfCharacter("hero")).toEqual({ className: "Mage", subclass: "Ember", role: "Damage" });
    expect(await roleOfCharacter("nobody")).toBeNull();
  });

  test("a hotbar loses the named spells only", () => {
    expect(hotbarWithout('{"1":"Bolt","2":"x"}', new Set(["bolt"]))).toEqual({ 1: null, 2: "x" });
    expect(hotbarWithout("nonsense", new Set())).toBeNull();
    expect(hotbarWithout(null, new Set())).toBeNull();
  });
});

describe("the default subclass of a class", () => {
  const byDefault = async (id: number | null) => {
    const [mage] = await classes.list();
    await classes.save({ ...mage!, default_subclass: id });
  };
  const costs = () => (db.prepare("SELECT copper + silver * 100 + gold * 10000 AS held FROM currency WHERE character_id = 7").get() as any).held;

  test("is given to a character that has none, and stays when the class names another", async () => {
    expect(await subclassFor("hero", 1)).toBeNull();
    await byDefault(1);
    expect(await subclassFor("hero", 1)).toBe(1);
    expect(saved()).toBe(1);
    expect(await rolesOf(["hero"])).toEqual({ hero: { className: "Mage", subclass: "Ember", role: "Damage" } });
    await byDefault(2);
    expect(await subclassFor("hero", 1)).toBe(1);
    // (read again from the database)
    await clearCaches();
    await subclasses.list();
    expect(await subclasses.choiceOf("hero")).toEqual({ classId: 1, subclassId: 1, given: true });
  });

  test("is not given to a character that activated one, nor to one of another class", async () => {
    await chooseSubclass(hero, 2, hooks);
    await byDefault(1);
    expect(await subclassFor("hero", 1)).toBe(2);
    expect(await subclassFor("hero", 99)).toBeNull();
    expect(await subclassFor("hero", null)).toBeNull();
  });

  test("leaves the first one activated free, and a change after it costs", async () => {
    await loadGameSettings({ read: async () => [{ setting_key: "subclassChangeCost", value: "150", updated_by: null, updated_at: 0 }] });
    expect(setting("subclassChangeCost")).toBe(150);
    db.run("UPDATE currency SET gold = 1000 WHERE character_id = 7");
    await byDefault(1);
    hero.subclassId = await subclassFor("hero", 1);
    expect(await subclassView(hero)).toMatchObject({ current: 1, prompt: false, changeCost: 0 });
    const held = costs();
    await chooseSubclass(hero, 2, hooks);
    expect([hero.subclassId, saved(), costs()]).toEqual([2, 2, held]);
    expect((await subclassView(hero))!.changeCost).toBe(setting("subclassChangeCost"));
    await chooseSubclass(hero, 1, hooks);
    expect(costs()).toBe(held - 150);
    await loadGameSettings({ read: async () => [] });
  });

  test("still opens the window at the level that unlocks it, once", async () => {
    await byDefault(1);
    hero.subclassId = await subclassFor("hero", 1);
    hero.stats.level = 9;
    await sendSubclass(hero);
    const reach = async (level: number) => {
      sent = [];
      hero.stats.level = level;
      listener.emit(Events.PLAYER_LEVEL_UP, { player: hero, level });
      await Bun.sleep(20);
      return sent.filter((p) => p.type === "SUBCLASS").map((p) => p.data.prompt);
    };
    expect(await reach(10)).toEqual([true]);
    expect(await reach(11)).toEqual([]);
  });

  test("is set in the class editor, from the subclasses of the class, and goes when it is deleted", async () => {
    const [mage] = await classes.list();
    // (the editor's own checks want more than a class of the test has)
    const sound = { ...mage!, max_health: 100, max_stamina: 100 };
    const save = (over: object) => editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_SAVE", { ...sound, ...over }) as Promise<any>;
    expect((await save({ default_subclass: 99 })).fields).toHaveProperty("default_subclass");
    expect((await save({ default_subclass: 2 })).data.classes[0].default_subclass).toBe(2);
    // an editor from before it sends none
    expect((await save({ default_subclass: undefined })).data.classes[0].default_subclass).toBe(2);
    const gone = await editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_DELETE_SUBCLASS", { id: 2 }) as any;
    expect(gone.data.classes[0].default_subclass).toBeNull();
    expect((await save({ default_subclass: "" })).data.classes[0].default_subclass).toBeNull();
  });
});

describe("a subclass's resource", () => {
  test("fills up to its most, is spent whole, and runs down only outside combat", async () => {
    gainResource(hero, 3);
    expect(resourceValue(hero)).toBe(0); // no subclass, no resource
    await chooseSubclass(hero, 1, hooks);
    gainResource(hero, 3);
    gainResource(hero, 9);
    expect(resourceValue(hero)).toBe(5);
    hero.combat = true;
    decay(Date.now() + 60_000);
    expect(resourceValue(hero)).toBe(5);
    hero.combat = false;
    decay(Date.now() + 71_000);
    expect(resourceValue(hero)).toBe(4);
    expect(spendResource(hero)).toBe(4);
    expect(resourceValue(hero)).toBe(0);
  });
});

describe("subclasses in the class editor", () => {
  const save = (over: object = {}) => editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_SAVE_SUBCLASS", subclass(over)) as Promise<any>;

  test("are listed, saved, changed and deleted, and go with their class", async () => {
    const made = await save({ name: "Shade" });
    expect(made).toMatchObject({ ok: true, name: "Shade", changed: true });
    const row = made.data.subclasses.find((s: any) => s.name === "Shade");
    expect(row).toMatchObject({ class_id: 1, role: "Damage", look: "glow", look_style: { color: "#ff8800", strength: 40 }, resource: { max: 5 }, passives: [{ type: "crit_resource", value: 1 }] });
    expect(made.data.roles).toEqual(["Damage"]);
    expect((await save({ ...row, role: "Tank" })).data.subclasses.find((s: any) => s.id === row.id).role).toBe("Tank");
    expect(await editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_DELETE_SUBCLASS", { id: row.id })).toMatchObject({ ok: true, name: "Shade" });
    await editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_DELETE", { id: 1 });
    expect(await subclasses.list()).toEqual([]);
  });

  test("refuse what is wrong by field", async () => {
    const bad = await save({
      name: "ember", role: "x".repeat(46), look: "nope", look_style: { name: "", color: "red", strength: 101, transparency: 95, edge: "blue", edge_strength: -1, eyes: "green", eyes_strength: 101 }, passives: [{ type: "heal_low", threshold: 0, value: 5 }, { type: "nope" }],
      resource: { name: "", max: 0, color: "red", decaySeconds: -1 }, spells: [{ spell: "gone", level: 1 }],
    });
    expect(bad.ok).toBe(false);
    expect(Object.keys(bad.fields).sort()).toEqual([
      "look", "look_style.color", "look_style.edge", "look_style.edge_strength", "look_style.eyes", "look_style.eyes_strength", "look_style.strength", "look_style.transparency", "name", "passives.0.threshold", "passives.1.type", "resource.color", "resource.decaySeconds", "resource.max", "resource.name", "role", "spells.0",
    ]);
    expect((await save({ class_id: 99 })).ok).toBe(false);
  });
});

test("a hotbar sent just after a change of subclass is the old one, and later ones are kept", async () => {
  expect(sendsOldHotbar("nobody")).toBe(false);
  const { becomeSubclass } = await import("../systems/subclasschoice");
  const [first] = await subclasses.of(hero.characterClass);
  await becomeSubclass(hero, first!);
  expect(sendsOldHotbar(hero.username)).toBe(true);
  expect(sendsOldHotbar(hero.username, Date.now() + 1000)).toBe(false);
});
