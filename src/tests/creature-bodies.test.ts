import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { databaseModule } from "./setup";

// A dead creature in the world: how long it lies there, and what those who see it are told they can do on it.
let rows: Record<string, any[]> = {};
mock.module("../controllers/sqldatabase", () => databaseModule({ default: async (sql: string) => rows[/FROM (\w+)/.exec(sql)?.[1] ?? ""] ?? [] }));

const { default: creatures, tickCreatures } = await import("../systems/creatures");
const { corpseLoot, handleKill, setKnownTemplates, takeCorpseLoot } = await import("../systems/creatures/kill");
const { corpseEmptyMs, corpseWithLootMs, CreatureFlags } = await import("../systems/creatures/constants");
const { createCombatState } = await import("../systems/creatures/threat");
const { createAuras } = await import("../systems/creatures/auras");
const { AIState } = await import("../systems/creatures/types");
const { clearCaches } = await import("../services/datacache");
const bodies = await import("../systems/activities/bodies");
const { BODY, ORIGINALS } = await import("../systems/activities/model");
const { default: playerCache } = await import("../services/playermanager");
const { default: assetCache } = await import("../services/assetCache");
const { default: lootTable } = await import("../systems/lootTable");
const { default: inventory } = await import("../systems/inventory");
const { default: currency } = await import("../systems/currency");
const { default: bags } = await import("../systems/bags");
const { playing } = await import("./gathering-helpers");

const ID = 88001, START = 1_000_000;
const template: any = { id: 30, name: "Wolf", rank: "normal", creature_type: "beast", xp_mult: 1, flags: CreatureFlags.NO_XP, loot_table_id: 9, gold_min: 0, gold_max: 0, level_min: 5, level_max: 5 };
const skin: any = { ...ORIGINALS.gathering, id: 1, builtin: null, name: "Skin", verb: "skin", where: "creatures", body: { ...BODY, stays: 10 * 60_000 } };
const rule = { ...playing().rule, creatures: { types: [{ type: "beast", from: 1, to: 10 }], named: [] } };

const restores: Array<() => void> = [];
let now: number, told: any[], known: any;

const nameOfUse = (use: any): string => use.name + (use.barred ? ", barred" : "");

const ann: any = {
  id: "u1", username: "Ann", party: [], stats: { level: 5 }, location: { map: "wilds.json", position: { x: 500, y: 500 } },
  wt: {
    readyState: 1,
    send: (packet: Uint8Array) => {
      const { type, data } = JSON.parse(new TextDecoder().decode(packet));
      if (type === "CREATURE_USES") told.push([data.id, data.uses.map(nameOfUse)]);
      if (type === "CREATURE_SPAWN") told.push(["spawn", (Array.isArray(data) ? data : data.creatures).map((one: any) => [one.id, one.uses?.map(nameOfUse)])]);
    },
  },
};

/** A wolf that Ann killed. */
async function kill(tapper: any = { playerId: "u1", username: "ann" }) {
  const wolf: any = {
    id: ID, templateId: 30, spawnId: 0, poolId: null, map: "wilds", layerId: null, x: 510, y: 500, dir: "down", homeX: 510, homeY: 500, level: 5, health: 0, maxHealth: 50,
    state: AIState.DEAD, spawnedAt: 0, move: null, waitUntil: 0, patrolIndex: 0, patrolForward: true, sentX: 510, sentY: 500, sentDir: "down", sentMoving: false,
    combat: { ...createCombatState(), tapper, corpseUntil: now + corpseEmptyMs() }, auras: createAuras(), casting: null, abilityStates: new Map(),
  };
  creatures.registry.add(wolf);
  await handleKill(wolf, template);
  return wolf;
}
const lies = (at: number) => {
  now = at;
  tickCreatures(now);
  return !!creatures.registry.get(ID);
};
/** Ann sees the body, without the rest of what a viewer is sent. */
const spyViewers = () => {
  const spied = spyOn(creatures.sync, "viewersOf").mockImplementation((id) => new Set(id === ID ? ["u1"] : []));
  restores.push(() => spied.mockRestore());
};
const watch = () => creatures.sync.refreshPlayer({ id: "u1", wt: ann.wt, map: "wilds", layerId: null, x: 500, y: 500, radius: 1000 } as any);

beforeEach(() => {
  now = START, told = [];
  const spy = (target: any, key: string, answer: any) => {
    const spied = spyOn(target, key).mockImplementation(answer);
    restores.push(() => spied.mockRestore());
  };
  spy(Date, "now", () => now);
  spy(assetCache, "get", async () => []);
  spy(inventory, "get", async () => []);
  spy(inventory, "add", async () => true);
  spy(currency, "add", async () => ({ copper: 0, silver: 0, gold: 0 }));
  spy(bags, "capacity", async () => 20);
  spy(lootTable, "roll", async () => []);
  spy(creatures.sync as any, "observedIds", () => [ID]);
  known = setKnownTemplates(new Map([[30, template]]));
  playerCache.add("u1", ann);
  bodies.useActivities([skin], [rule]);
});
afterEach(() => {
  if (creatures.registry.get(ID)) creatures.spawner.despawn(ID, now);
  bodies.useActivities([], []);
  playerCache.remove("u1");
  setKnownTemplates(known);
  for (const restore of restores.splice(0).reverse()) restore();
});

test("a body stays for what can be done on it, and one nothing can be done on as long as ever", async () => {
  await kill();
  expect(lies(START + 10 * 60_000 - 1)).toBe(true);
  expect(lies(START + 10 * 60_000)).toBe(false);
  expect(bodies.bodyState(ID)).toBeNull();
  bodies.useActivities([], []);
  now = START;
  await kill();
  expect(lies(START + corpseEmptyMs() - 1)).toBe(true);
  expect(lies(START + corpseEmptyMs())).toBe(false);
});

test("one nobody earned anything for has no group, and can be used by anyone", async () => {
  await kill(null);
  expect(bodies.bodyState(ID)).toEqual({ used: [], group: [], looters: [], personal: false });
  expect(bodies.usesOfBody({ type: "beast", level: 5, template: 30 }, bodies.bodyState(ID)!, "ann").length).toBe(1);
});

test("those who watch a creature die that nobody earned anything for are told what they can do on it", async () => {
  spyViewers();
  await kill(null);
  expect(told).toEqual([[ID, ["Skin"]]]);
});

test("with loot on it, its time begins anew once that is taken", async () => {
  (lootTable.roll as any).mockImplementation(async () => [{ index: 0, itemName: "Bone", quantity: 1, quality: "common", iconUrl: "" }]);
  const wolf = await kill();
  expect(corpseLoot.canLoot(ID, "ann")).toBe(true);
  expect(wolf.combat.corpseUntil).toBe(START + Math.max(corpseWithLootMs(), 10 * 60_000));
  const taken = START + 9 * 60_000;
  now = taken;
  expect(await takeCorpseLoot(ann, wolf, null)).toMatchObject({ empty: true });
  expect(lies(taken + 10 * 60_000 - 1)).toBe(true);
  expect(lies(taken + 10 * 60_000)).toBe(false);
});

test("with loot of each their own, its time begins anew for one who has taken all of theirs", async () => {
  const wolf = await kill();
  const bone = { index: 0, itemName: "Bone", quantity: 1, quality: "common", iconUrl: "" };
  corpseLoot.createPersonal(ID, new Map([["ann", { items: [bone], copper: 0 }], ["bob", { items: [{ ...bone }], copper: 0 }]]));
  const taken = START + 9 * 60_000;
  now = taken;
  wolf.combat.corpseUntil = taken + 60_000;
  expect(await takeCorpseLoot(ann, wolf, null)).toMatchObject({ empty: false });
  expect(wolf.combat.corpseUntil).toBe(taken + 10 * 60_000);
});

test("those who see it are told what they can do on it, once for each change", async () => {
  (lootTable.roll as any).mockImplementation(async () => [{ index: 0, itemName: "Bone", quantity: 1, quality: "common", iconUrl: "" }]);
  const deps = (creatures.sync as any).deps, getTemplate = deps.getTemplate;
  deps.getTemplate = () => template;
  restores.push(() => { creatures.sync.forget("u1"); deps.getTemplate = getTemplate; });
  const wolf = await kill();
  watch();
  expect(told).toEqual([["spawn", [[ID, ["Skin, barred"]]]]]);
  told.length = 0;
  await takeCorpseLoot(ann, wolf, null);
  expect(told).toEqual([[ID, ["Skin"]]]);
  bodies.useUp(ID, 1);
  bodies.giveBack(ID, 1);
  expect(told.slice(1)).toEqual([[ID, []], [ID, ["Skin"]]]);
  // one who comes by then is sent it with the creature
  creatures.sync.forget("u1");
  told.length = 0;
  watch();
  expect(told).toEqual([["spawn", [[ID, ["Skin"]]]]]);
  // an activity that is deleted is taken back
  told.length = 0;
  bodies.useActivities([], []);
  bodies.lootTaken(ID);
  expect(told).toEqual([[ID, []]]);
});

test("a body used for something it goes after goes at the next tick, and one someone is at does not", async () => {
  await kill();
  bodies.hold(ID, "u1", 5000, now);
  bodies.useUp(ID, 1);
  bodies.done(ID);
  expect(lies(START + 100)).toBe(true);
  bodies.letGo(ID, "u1");
  expect(lies(START + 200)).toBe(false);
});

test("a save of an activity or a rule set sends what can be done on the bodies lying there again", async () => {
  bodies.useActivities([], []);
  spyViewers();
  await kill();
  expect(told).toEqual([]);
  rows = {
    activities: [{ id: 1, name: "Skin", definition: JSON.stringify(skin) }],
    activity_rules: [{ id: 1, name: "Hides", activity_id: 1, required_skill: 0, tools: "[]", gives: "[]", creatures: JSON.stringify(rule.creatures) }],
  };
  await clearCaches();
  await creatures.refreshBodyActivities();
  expect(told).toEqual([[ID, ["Skin"]]]);
  rows = {};
  await clearCaches();
});

test("a quest item rolled on a corpse is left off it for a looter whose quests do not ask for it", async () => {
  (assetCache.get as any).mockImplementation(async (key: string) => key === "items" ? [{ name: "Tally Slip", type: "quest" }, { name: "Bone", type: "material" }] : []);
  (lootTable.roll as any).mockImplementation(async () => [
    { index: 0, itemName: "Tally Slip", quantity: 1, quality: "common", iconUrl: "" },
    { index: 1, itemName: "Bone", quantity: 1, quality: "common", iconUrl: "" },
  ]);
  await kill();
  expect(corpseLoot.get(ID)?.items.map((item: any) => item.itemName)).toEqual(["Bone"]);
  creatures.spawner.despawn(ID, now);
  corpseLoot.remove(ID);
  ann.questlog = { active: [{ quest_id: 901, state: "active", accepted_at: 0, completed_at: 0, times_completed: 0, progress: {} }], completed: [] };
  const defs = await import("../systems/quests/definitions");
  const held = defs.getCachedQuestsSync();
  defs.setCachedQuestsSync([...held, { id: 901, objectives: [{ id: 9011, type: "collect", target: "Tally Slip", required_count: 2 }] } as any]);
  restores.push(() => { defs.setCachedQuestsSync(held); delete ann.questlog; });
  await kill();
  expect(corpseLoot.get(ID)?.items.map((item: any) => item.itemName)).toEqual(["Tally Slip", "Bone"]);
});
