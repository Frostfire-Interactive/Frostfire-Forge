import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

// Talent trees: what a tree allows (systems/talenttree.ts), what a build does to a player and their spells
// (systems/talents.ts), applying one (systems/talentchoice.ts), and trees in the class editor.

const engine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (engine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = engine;
});

let db = new Database(":memory:");
mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, values: any[] = []) => {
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
const { chooseSubclass } = await import("../systems/subclasschoice");
const { applyTalents, talentRefusal, talentView } = await import("../systems/talentchoice");
const { asCastBy, bookOf, buildOf, pointsAt } = await import("../systems/talents");
const { allowedPicks, isOpen, parseTree, rulesOf, samePicks, takesBack } = await import("../systems/talenttree");
const { addModifiersTo, castSecondsOf, modifierFactor } = await import("../systems/modifiers");
const { letGo, passiveSum } = await import("../systems/spellpower");
const { loadGameSettings } = await import("../systems/gamesettings/store");
const { default: spells } = await import("../systems/spells");
const { Events, listener } = await import("../systems/events");
const editor = await import("../systems/classeditor");

const spell = (id: number, name: string, over: object = {}) => ({ id, name, icon: null, description: `${name}.`, damage: 50, mana: 10, cooldown: 20, cast_time: 2, range: 500, effects: [], ...over });
const talent = (name: string, over: object = {}) => ({ name, text: "", icon: null, rules: [], spells: [], ...over });
const node = (id: string, row: number, column: number, over: object = {}) => ({ id, row, column, ranks: 1, needs: [] as string[], options: [talent(id)], ...over });

const TREE = {
  gates: [{ row: 3, points: 4 }],
  nodes: [
    node("power", 1, 2, { ranks: 3, options: [talent("Power", { rules: [{ type: "spell_power", spell: "bolt", value: 10 }, { type: "stat", stat: "critical_chance", value: 2 }] })] }),
    node("health", 1, 4, { ranks: 2, options: [talent("Health", { rules: [{ type: "stat", stat: "health", value: 5 }] })] }),
    node("nova", 2, 2, { needs: ["power"], options: [talent("Nova", { spells: [{ spell: "nova", level: 10 }, { spell: "nova_ii", level: 20 }] })] }),
    node("either", 2, 4, { needs: ["health"], options: [
      talent("Quick", { rules: [{ type: "spell_cast", spell: "bolt", value: 50 }, { type: "spell_cooldown", spell: "bolt", value: 25 }] }),
      talent("Far", { rules: [{ type: "spell_range", spell: "bolt", value: 20 }, { type: "spell_duration", spell: "bolt", value: 50 }, { type: "spell_cost", spell: "bolt", value: 30 }] }),
    ] }),
    node("end", 3, 3, { needs: ["nova", "either"], options: [talent("End", { rules: [{ type: "dot_leech", value: 5 }] })] }),
  ],
};
const ADMIN = { id: "a", username: "boss", isAdmin: true, isGuest: false, permissions: [] };
const LOOK = { name: "", color: "", strength: 0, transparency: 0, edge: "", edge_strength: 0 };
const subclass = (over: object = {}) => ({
  id: null, class_id: 1, name: "Ember", role: "", description: "", passive_name: "", passive_text: "", passives: [{ type: "dot_leech", value: 10 }], resource: null,
  spells: [{ spell: "ember", level: 10 }], look: "", look_style: LOOK, talents: parseTree(TREE), ...over,
});

let hero: any, sent: { type: string; data: any }[], changed: number;
const hooks = { changed: () => { changed++; } };
const known = () => spells.listLearned("hero").then((list) => [...list].sort());
const said = () => sent.filter((p) => p.type === "NOTIFY").map((p) => p.data.message);
const apply = (picks: object, id = 1) => applyTalents(hero, { id, picks }, hooks);

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE accounts (id INTEGER PRIMARY KEY, username TEXT, class_id INTEGER)");
  db.run("CREATE TABLE characters (id INTEGER PRIMARY KEY, account_id INTEGER, name TEXT, name_key TEXT, class_id INTEGER, deleted_at TEXT)");
  db.run("CREATE TABLE learned_spells (character_id INTEGER, spell TEXT, UNIQUE(character_id, spell))");
  db.run("CREATE TABLE currency (character_id INTEGER PRIMARY KEY, copper INTEGER, silver INTEGER, gold INTEGER)");
  db.run("CREATE TABLE clientconfig (character_id INTEGER PRIMARY KEY, hotbar_config TEXT, inventory_config TEXT)");
  db.run(CLASSES_TABLE.sqlite);
  db.run("INSERT INTO characters (id, account_id, name, name_key, class_id) VALUES (7, 1, 'hero', 'hero', 1)");
  db.run("INSERT INTO clientconfig (character_id, hotbar_config) VALUES (7, '{\"1\":\"nova\",\"2\":\"bolt\"}')");
  db.run("INSERT INTO currency VALUES (7, 50, 2, 0)");
  cache.set("spells", [spell(1, "bolt", { effects: [{ type: "slow", value: 20, duration: 4 }, { type: "damage_over_time", value: 5, duration: 6 }] }), spell(2, "ember"), spell(3, "nova"), spell(4, "nova_ii", { replaces: "nova" }), spell(5, "frost")]);
  cache.set("items", []);
  cache.set("particles", []);
  await clearCaches();
  await loadGameSettings({ read: async () => [] });
  await ensureClassSchema();
  expect(await ensureSubclassSchema()).toBe(true);
  await classes.save({
    name: "Mage", description: "", max_health: 100, max_stamina: 100, stat_damage: 0, stat_healing: 0, stat_armor: 0, stat_critical_chance: 0, stat_critical_damage: 0,
    stat_avoidance: 0, spells: [{ spell: "bolt", level: 1 }], items: [], look: "", look_style: LOOK,
  });
  await subclasses.save(subclass());
  await subclasses.save(subclass({ name: "Frost", passives: [], spells: [{ spell: "frost", level: 10 }], talents: parseTree({ gates: [], nodes: [node("cold", 1, 1)] }) }));
  sent = [];
  changed = 0;
  hero = {
    id: "s-7", characterId: 7, username: "hero", characterClass: 1, subclassId: 1, stats: { level: 16 }, location: { map: "overworld" },
    wt: { readyState: 1, send: (p: any) => sent.push(JSON.parse(new TextDecoder().decode(p))) },
  };
  playerCache.add(hero.id, hero);
});

describe("a tree", () => {
  const tree = parseTree(TREE);

  test("opens a node under one that is at its last rank, and a gate with enough points above it", () => {
    const at = (id: string) => tree.nodes.find((n) => n.id === id)!;
    expect(isOpen(tree, {}, at("power"))).toBe(true);
    expect(isOpen(tree, { power: [2, 0] }, at("nova"))).toBe(false);
    expect(isOpen(tree, { power: [3, 0] }, at("nova"))).toBe(true);
    expect(isOpen(tree, { health: [2, 0], either: [1, 0] }, at("end"))).toBe(false);
    expect(isOpen(tree, { health: [2, 0], either: [1, 0], power: [1, 0] }, at("end"))).toBe(true);
  });

  test("allows a build as far as it holds together", () => {
    const full = { power: [3, 0], nova: [1, 0], end: [1, 0] } as any;
    expect(allowedPicks(tree, full, 5)).toEqual(full);
    expect(allowedPicks(tree, full, 4)).toEqual({ power: [3, 0], nova: [1, 0] });
    expect(allowedPicks(tree, { nova: [1, 0], end: [1, 0], gone: [1, 0] }, 9)).toEqual({});
    expect(allowedPicks(tree, { power: [9, 1] }, 9)).toEqual({ power: [3, 0] });
  });

  test("tells a build that only adds from one that takes points back", () => {
    expect(takesBack({ power: [1, 0] }, { power: [2, 0], health: [1, 0] })).toBe(false);
    expect(takesBack({ power: [2, 0] }, { power: [1, 0] })).toBe(true);
    expect(takesBack({ either: [1, 0] }, { either: [1, 1] })).toBe(true);
    expect(samePicks({ either: [1, 0] }, { either: [1, 1] })).toBe(false);
  });

  test("leaves out lines that do not lead down, and what cannot be read", () => {
    const odd = parseTree({ gates: [], nodes: [node("a", 1, 1, { needs: ["b", "a", "x"] }), node("b", 2, 1, { needs: ["a"] }), node("a", 3, 1), { id: "c" }] });
    expect(odd.nodes.map((n) => [n.id, n.needs])).toEqual([["a", []], ["b", ["a"]]]);
    expect(parseTree("not json")).toEqual({ gates: [], nodes: [] });
  });

  test("counts a rule once for each rank", () => {
    expect(rulesOf(tree, { power: [3, 0] })).toEqual([{ type: "spell_power", spell: "bolt", value: 30 }, { type: "stat", stat: "critical_chance", value: 6 }]);
  });
});

describe("what a build does", () => {
  test("points come with each level from the talent level", async () => {
    expect([9, 10, 16, 50].map(pointsAt)).toEqual([0, 1, 7, 41]);
    await loadGameSettings({ read: async () => [{ setting_key: "talentPointsPerLevel", value: "0.5", updated_by: null, updated_at: 0 }] });
    expect([10, 11, 13].map(pointsAt)).toEqual([0, 1, 2]);
  });

  test("changes stats and what the passive does", () => {
    hero.talents = { power: [3, 0], health: [2, 0], nova: [1, 0], end: [1, 0] };
    const stats: any = { total_max_health: 200, total_max_stamina: 100, stat_critical_chance: 10, stat_critical_damage: 5 };
    addModifiersTo(stats, hero);
    expect(stats).toMatchObject({ total_max_health: 220, total_max_stamina: 100, stat_critical_chance: 16, stat_critical_damage: 5 });
    expect(passiveSum(hero, "dot_leech")).toBe(15);
    expect(modifierFactor({ id: "x" }, "health")).toBe(1);
  });

  test("changes one spell and no other", () => {
    const [bolt, ember] = cache.get("spells");
    hero.talents = { power: [2, 0], health: [2, 0], either: [1, 1] };
    expect(asCastBy(hero, "bolt", bolt)).toMatchObject({ mana: 7, cooldown: 20, cast_time: 2, range: 600, effects: [{ duration: 6 }, { duration: 9 }] });
    expect(asCastBy(hero, "ember", ember)).toBe(ember);
    const cast = letGo(hero, bolt);
    expect([cast.damage, cast.heal]).toEqual([1.2, 1.2]);
    expect(cast.spell.effects!.map((e: any) => e.power)).toEqual([undefined, 1.2]);
    expect(letGo(hero, ember).damage).toBe(1);

    hero.talents = { health: [2, 0], either: [1, 0] };
    const quick = asCastBy(hero, "bolt", bolt);
    expect([quick.cooldown, castSecondsOf(hero, quick.cast_time), bolt.cooldown]).toEqual([15, 1, 20]);
  });

  test("shows in the spell book", () => {
    hero.talents = { power: [2, 0] };
    const book = bookOf(hero, { bolt: { damage: 50, mana: 10 }, ember: { damage: 50, mana: 10 } });
    expect([book.bolt.damage, book.ember.damage]).toEqual([60, 50]);
  });
});

describe("applying talents", () => {
  test("saves the build, teaches its spells and has the stats worked out", async () => {
    await apply({ power: [3, 0], nova: [1, 0] });
    expect(hero.talents).toEqual({ power: [3, 0], nova: [1, 0] });
    expect(await known()).toEqual(["bolt", "ember", "nova"]);
    expect(changed).toBe(1);
    await clearCaches();
    await subclasses.list();
    expect(await buildOf("hero", subclasses.held(hero), 16)).toEqual({ power: [3, 0], nova: [1, 0] });
    expect(sent.filter((p) => p.type === "TALENTS").at(-1)!.data).toMatchObject({ current: 1, points: 7, trees: [{ id: 1, picks: { power: [3, 0], nova: [1, 0] } }, { id: 2, picks: {} }] });
  });

  test("teaches the higher ranks at their levels, and takes back what is given up", async () => {
    await apply({ power: [3, 0], nova: [1, 0] });
    hero.stats.level = 20;
    await classes.learnUpTo("hero", 1, 20, 1);
    expect(await known()).toEqual(["bolt", "ember", "nova", "nova_ii"]);
    await apply({ health: [2, 0] });
    expect(await known()).toEqual(["bolt", "ember"]);
  });

  test("refuses a build the tree does not allow, one of another subclass, and one made in a fight", async () => {
    hero.stats.level = 17;
    await apply({ nova: [1, 0] });
    await apply({ power: [3, 0], health: [2, 0], nova: [1, 0], either: [1, 0], end: [1, 0] });
    expect(Object.keys(hero.talents)).toHaveLength(5);
    hero.stats.level = 10;
    await apply({ power: [3, 0] });
    await apply({ cold: [1, 0] }, 2);
    expect(said().filter((m) => m.startsWith("Those"))).toHaveLength(3);
    for (const over of [{ combat: true }, { isDead: true }, { isGhost: true }, { casting: true }, { stunnedUntil: Date.now() + 1000 }, { location: { map: "crypt~3" } }]) expect(talentRefusal({ ...hero, ...over })).toBeString();
    expect(talentRefusal(hero)).toBeNull();
  });

  test("costs what the realm asks only when points are taken back", async () => {
    await loadGameSettings({ read: async () => [{ setting_key: "talentChangeCost", value: "200", updated_by: null, updated_at: 0 }] });
    const held = () => (db.prepare("SELECT copper + silver * 100 AS held FROM currency").get() as any).held;
    await apply({ power: [1, 0] });
    await apply({ power: [2, 0] });
    expect(held()).toBe(250);
    await apply({ power: [1, 0] });
    expect([held(), hero.talents.power[0]]).toEqual([50, 1]);
    await apply({});
    expect([held(), hero.talents.power[0], said().at(-1)]).toEqual([50, 1, "You cannot afford that."]);
  });

  test("each subclass has its own, and changing leaves the other's spells and hotbar behind", async () => {
    await apply({ power: [3, 0], nova: [1, 0] });
    const choose = (id: number) => chooseSubclass(hero, id, { cast: async (who: any) => who, changed: () => {} });
    await choose(2);
    expect([hero.subclassId, hero.talents, await known()]).toEqual([2, {}, ["bolt", "frost"]]);
    expect(sent.filter((p) => p.type === "HOTBAR").at(-1)!.data.hotbar).toEqual({ "1": null, "2": "bolt" });
    await choose(1);
    expect([hero.talents, await known()]).toEqual([{ power: [3, 0], nova: [1, 0] }, ["bolt", "ember", "nova"]]);
  });

  test("a level that brings a point says so", async () => {
    const reach = async (level: number) => {
      sent = [];
      hero.stats.level = level;
      listener.emit(Events.PLAYER_LEVEL_UP, { player: hero, level });
      await Bun.sleep(20);
      return said().filter((m) => m.includes("talent"));
    };
    expect(await reach(9)).toEqual([]);
    expect(await reach(10)).toEqual(["You have a talent point to spend."]);
    expect(await reach(12)).toEqual(["You have 3 talent points to spend."]);
  });
});

describe("trees in the class editor", () => {
  const save = async (talents: unknown) => editor.handleEditorPacket(ADMIN, "CLASS_EDITOR_SAVE_SUBCLASS", { ...(await subclasses.get(1)), talents }) as Promise<any>;
  const stored = async () => (await subclasses.get(1))!.talents;

  test("saves a tree, and names the first rank in rules about a spell", async () => {
    const tree = { gates: [{ row: 2, points: 1 }], nodes: [node("a", 1, 1, { options: [talent("A", { rules: [{ type: "spell_power", spell: "nova_ii", value: 5, junk: 1 }] })] })] };
    expect((await save(tree)).errors).toEqual([]);
    expect((await stored()).nodes[0]!.options[0]!.rules).toEqual([{ type: "spell_power", spell: "nova", value: 5 }]);
    expect((await save(undefined)).ok).toBe(true);
    expect((await stored()).nodes).toHaveLength(1);
  });

  test("says what is wrong and where", async () => {
    const wrong = await save({
      gates: [{ row: 1, points: 0 }],
      nodes: [node("a", 1, 1, { needs: ["b"] }), node("b", 1, 1, { ranks: 99, options: [talent("", { rules: [{ type: "spell_power", spell: "nope", value: 5 }], spells: [{ spell: "nope", level: 1 }] })] })],
    });
    expect(Object.keys(wrong.fields).sort()).toEqual([
      "talents.gates.0.points", "talents.gates.0.row", "talents.nodes.0.needs", "talents.nodes.1.column", "talents.nodes.1.options.0.name",
      "talents.nodes.1.options.0.rules.0.spell", "talents.nodes.1.options.0.spells.0", "talents.nodes.1.ranks",
    ]);
    expect((await stored()).nodes).toHaveLength(5);
  });

  test("a deleted spell leaves the trees", async () => {
    const without = await subclasses.withoutSpell("bolt");
    for (const s of without.statements) db.prepare(s.sql).run(...(s.values as any[]));
    await without.keep();
    const tree = await stored();
    expect(tree.nodes.flatMap((n) => n.options.flatMap((o) => o.rules.map((r) => r.type)))).toEqual(["stat", "stat", "dot_leech"]);
  });

  test("the view shows the picture of the spell a talent is about, and none of what it does", async () => {
    const tree = (await talentView(hero)).trees[0]!;
    expect(tree.nodes.find((n) => n.id === "nova")!.options[0]).toMatchObject({ name: "Nova", spell: { name: "nova", level: 10 } });
    expect(JSON.stringify(tree)).not.toContain("spell_power");
  });
});
