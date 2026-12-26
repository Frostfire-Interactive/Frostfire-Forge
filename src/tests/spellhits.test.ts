import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

// A player's spell on creatures and on players, and who else it reaches (socket/spellhits.ts), and what creatures make of
// the new effects (systems/creatures).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));
mock.module("../config/settings.json", () => ({ default: { creatures: {} }, creatures: {} }));

const deaths: string[] = [];
const players = new Map<string, any>();
mock.module("../socket/receiver", () => ({
  handlePlayerDeath: async (p: any) => { p.isDead = true; deaths.push(p.id); },
  playersAndMirrorsNear: (x: number, y: number, _map: string, r: number) => [...players.values()].filter((p) => Math.hypot(p.location.position.x - x, p.location.position.y - y) <= r),
  routeSplashToMirror: () => false,
  loseTarget: (id: string, of: (p: any) => boolean) => { for (const p of players.values()) if (p.selectedPlayerId === id && of(p)) p.selectedPlayerId = null; },
}));
const steps: number[] = [];
const beside: any[] = [], swapped: any[] = [], thrown: any[] = [];
let throws = true;
mock.module("../socket/displace", () => ({ stepForward: async (_c: any, px: number) => { steps.push(px); return true; }, stepBeside: async (_c: any, at: any, px: number) => { beside.push([at.x, px]); return true; },
  stepAway: async (_c: any, px: number) => { steps.push(-px); return true; }, wayOf: () => ({ x: 1, y: 0 }),
  stepBehind: async () => true, stepBack: async () => true, stepSwap: async (_c: any, other: any) => { swapped.push(other); return true; },
  throwTo: async (foe: any, to: any) => { if (throws) { thrown.push([foe.creature.id, to.x]); Object.assign(foe.creature, to); } return throws; },
  goTo: async (p: any, to: any) => { Object.assign(p.location.position, to); return true; } }));

const { CreatureCombatSystem } = await import("../systems/creatures/engine");
const { CreatureRegistry } = await import("../systems/creatures/registry");
const { NavGrid } = await import("../systems/creatures/navgrid");
const { normalizeTemplate, normalizeSpawn } = await import("../systems/creatures/repository");
const { CreatureFlags } = await import("../systems/creatures/constants");
const { applySlow, applyStun, auraFactor, aurasState, createAuras, dotLeft, isRooted, slowMultiplier } = await import("../systems/creatures/auras");
const { createCombatState } = await import("../systems/creatures/threat");
const { default: playerCache } = await import("../services/playermanager");
const { default: subclasses } = await import("../systems/subclasses");
const { default: assetCache } = await import("../services/assetCache");

let registry: any, system: any, flags: number, creatureCasts: (c: any) => void;
const texts: any[] = [];
const leeched: any[] = [];
const spells = new Map<number, any>();
mock.module("../systems/creatures", () => ({
  get combat() { return system; },
  registry: { queryRadius: (...at: any[]) => registry.queryRadius(...at) },
  getCreature: (id: number) => registry.get(id),
  setOnCreatureCasts: (fn: any) => { creatureCasts = fn; }, setOnInterrupted: () => {}, isTargetableBy: () => true, hasLineOfSight: () => true,
  creaturesInRadius: (_p: any, x: number, y: number, r: number) => registry.queryRadius("main", x, y, r).filter((c: any) => c.state !== "dead" && !c.owner),
}));
const hits = await import("../socket/spellhits");
const { reachAlong } = await import("../systems/reach");
const talentTree = await import("../systems/talenttree");
const { asCastBy } = await import("../systems/talents");
const { castSecondsAt, withPowers } = await import("../systems/spellpower");
const { stateOfCreature } = await import("../systems/targetstate");
const { addReadied, modifierFactor, modifierFlag } = await import("../systems/modifiers");
const { dotsBy } = await import("../systems/dots");
const { spellHasHostileEffects } = await import("../systems/spelleffects");
const { takeHit } = await import("../systems/hits");
const aftermath = await import("../systems/aftermath");
const doors = aftermath.openDoors({});
const minions = await import("../systems/creatures/minions");
const wayback = await import("../socket/wayback");
const { effectOf } = await import("../systems/spellpower");

let sub: any = null;
subclasses.held = () => sub;
let next = 1;

const T = 32;
function world(walls: Array<[number, number]> = []) {
  registry = new CreatureRegistry(128);
  const cells = new Uint8Array(60 * 30);
  for (const [x, y] of walls) cells[y * 60 + x] = 1;
  const grid = new NavGrid(60, 30, T, T, cells);
  const template = () => normalizeTemplate({ id: 1, name: "Wolf", level_min: 1, level_max: 1, damage_min: 10, damage_max: 10, attack_speed_ms: 2000, armor: 0, flags });
  system = new CreatureCombatSystem(registry, {
    rng: () => 0.5, template, spawn: () => normalizeSpawn({ id: 1, template_id: 1, map: "main" }), patrol: () => undefined, grid: () => grid,
    getPlayer: (id: string) => {
      const p = players.get(id);
      return p ? { id, username: id, map: "main", layerId: null, ...p.location.position, dir: "up", level: 1, alive: true, gmHidden: false, stealthed: false, casting: false, dodgePct: 0, critPct: 0, critDamagePct: 0, statDamage: 0, armorPct: 0, health: 100 } : null;
    },
    playersNear: () => [], damagePlayer: () => {}, dazePlayer: () => {}, markPlayerInCombat: () => {}, onHealthChanged: () => {}, onStateChanged: () => {},
    onCombatText: (t: any) => texts.push(t), onDied: () => {}, onTapChanged: () => {}, linkedCreatures: () => [], spell: (id: number) => spells.get(id), abilities: () => [],
    applySpellEffectsToPlayer: () => {}, later: (_ms: number, fn: () => void) => fn(), onSpellLaunch: () => {}, onCastStart: () => {}, onCastEnd: () => {}, onAurasChanged: () => {},
    periodicFactor: () => 2, onPeriodic: (_c: any, who: string, dealt: number) => leeched.push([who, dealt]),
    onDottedDeath: (c: any, dots: any[]) => aftermath.dottedDied(`c:${c.id}`, c, dots, dotLeft), onCasts: (c: any) => creatureCasts(c),
  } as any);
}
const creature = (x: number, y = 300, over: any = {}) => {
  const c: any = {
    id: next++, templateId: 1, spawnId: 1, poolId: null, map: "main", layerId: null, x, y, dir: "down", homeX: x, homeY: y, level: 1, health: 1000, maxHealth: 1000,
    state: "combat", spawnedAt: 0, move: null, waitUntil: 0, patrolIndex: 0, patrolForward: true, sentX: x, sentY: y, sentDir: "down", sentMoving: false,
    combat: createCombatState(), auras: createAuras(), casting: null, abilityStates: new Map(), ...over,
  };
  registry.add(c);
  return c;
};
const make = (x: number, over: any = {}) => {
  const id = `h${next++}`;
  const p: any = {
    id, username: id, party: [], stats: { level: 1, health: 100, total_max_health: 100, stat_damage: 0, stat_healing: 0, stat_critical_chance: 0, stat_critical_damage: 0, stat_armor: 0, stat_avoidance: 0 },
    location: { map: "main", position: { x, y: 300, direction: "right" } }, ...over,
  };
  players.set(id, p);
  playerCache.add(id, p);
  return p;
};
const spell = (effects: any[], over: any = {}): any => ({ id: next++, name: `h${next++}`, damage: 100, cast_time: 0, range: 600, effects, ...over });
const cast = (caster: any, s: any) => hits.releaseCast(caster, s);
/** What the spell deals to `c`, never resisted, then all that follows. */
async function hit(caster: any, s: any, c: any) {
  const released = await cast(caster, s);
  const blow = hits.hitCreature(caster, released, c, { main: true, sure: true });
  if (blow) await hits.afterBlow(caster, released, { creature: c }, blow);
  return blow;
}
const lost = (c: any) => c.maxHealth - c.health;

const { random } = Math;
afterAll(() => { Math.random = random; });
beforeEach(() => {
  // no hit misses by chance
  Math.random = () => 0.5;
  sub = null;
  flags = 0;
  players.clear();
  playerCache.clear();
  for (const list of [deaths, steps, texts, leeched]) list.length = 0;
  world();
});

describe("on creatures", () => {
  test("double on a held target, and what it uses up is over", async () => {
    const me = make(300);
    const c = creature(400);
    applyStun(c.auras, 5000, Date.now(), "ice");
    const shatter = spell([{ type: "condition", state: "stunned", value: 100, consume: true }]);
    expect((await hit(me, shatter, c))!.dealt).toBe(200);
    expect((await hit(me, shatter, c))!.dealt).toBe(100);
  });

  test("a splash hits everyone near with its share, a slowed one not by the slow of the target", async () => {
    const me = make(300);
    const [c, near, far] = [creature(400), creature(450), creature(900)];
    applySlow(c.auras, "chill", 30, 5000, Date.now());
    await hit(me, spell([{ type: "splash", value: 50, radius: 100 }, { type: "condition", state: "slowed", value: 100 }]), c);
    expect([lost(c), lost(near), lost(far)]).toEqual([200, 50, 0]);
  });

  test("a chain jumps to the nearest in the fight, weaker each time, and leaves the idle alone", async () => {
    const me = make(300);
    const [c, second, third, idle] = [creature(400), creature(500), creature(620), creature(430, 300, { state: "idle" })];
    const bolt = spell([{ type: "chain", count: 3, value: 25, radius: 150 }]);
    await hit(me, bolt, c);
    expect([lost(c), lost(second), lost(third), lost(idle)]).toEqual([100, 75, 56, 0]);
    sub = { passives: [{ type: "chain_keep", value: 15 }] };
    await hit(me, bolt, c);
    expect(lost(second)).toBe(75 + 90);
  });

  test("curses spread to those near, and going off adds what they had left and ends them", async () => {
    const me = make(300);
    const [c, near] = [creature(400), creature(450)];
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 10, interval: 1 }], { damage: 0 }), c);
    await hit(me, spell([{ type: "spread_dots", radius: 100 }], { damage: 1 }), c);
    expect(near.auras.dots).toHaveLength(1);
    expect(near.auras.dots[0]).not.toBe(c.auras.dots[0]);
    c.health = 1000;
    expect((await hit(me, spell([{ type: "detonate", value: 100 }], { damage: 50 }), c))!.dealt).toBe(150);
    expect(c.auras.dots).toHaveLength(0);
    expect(near.auras.dots).toHaveLength(1);
  });

  test("a drain heals a share of all it dealt", async () => {
    const me = make(300);
    me.stats.health = 10;
    await hit(me, spell([{ type: "drain", value: 50 }]), creature(400));
    expect(me.stats.health).toBe(60);
  });

  test("strikes share the damage among the target and those near", async () => {
    const me = make(300);
    const [c, near] = [creature(400), creature(450)];
    const released = await cast(me, spell([{ type: "strikes", count: 4, radius: 100 }]));
    await hits.strikeInTurn(me, released, { creature: c });
    expect([lost(c), lost(near)]).toEqual([50, 50]);
  });

  test("strikes go on when one falls, and stop when nobody is left", async () => {
    const me = make(300);
    const c = creature(400, 300, { health: 30, maxHealth: 30 });
    await hits.strikeInTurn(me, await cast(me, spell([{ type: "strikes", count: 4, radius: 100 }])), { creature: c });
    expect(c.state).toBe("dead");
  });

  test("a push throws it back until something stands in the way, and one that cannot be moved stays", async () => {
    world([[14, 9], [14, 10]]);
    const me = make(300);
    const gale = spell([{ type: "push", value: 200 }], { damage: 0 });
    const c = creature(340);
    await hit(me, gale, c);
    expect(c.x).toBeGreaterThan(400);
    expect(c.x).toBeLessThan(14 * T);
    flags = CreatureFlags.IMMUNE_PUSH;
    const boss = creature(340, 200);
    await hit(me, gale, boss);
    expect(boss.x).toBe(340);
    expect(texts.at(-1)).toMatchObject({ kind: "immune" });
  });

  test("a pull ends beside who pulls", async () => {
    const me = make(300);
    const c = creature(600);
    await hit(me, spell([{ type: "push", value: -900 }], { damage: 0 }), c);
    expect(c.x).toBeCloseTo(340, 0);
  });

  test("an area leaves out whoever it does nothing to", async () => {
    const me = make(300);
    const [cursed, clean] = [creature(400), creature(450)];
    await hit(me, spell([{ type: "damage_over_time", value: 1, duration: 60, interval: 10 }], { damage: 0 }), cursed);
    const dread = spell([{ type: "condition", state: "my_dot", required: true }, { type: "stun", duration: 2 }], { damage: 0 });
    // (resisted now and then, as any area)
    for (let i = 0; i < 20 && !cursed.auras.stunUntil; i++) await hits.hitArea(me, await cast(me, dread), 300, 300, 600);
    expect(cursed.auras.stunUntil).toBeGreaterThan(0);
    expect(clean.auras.stunUntil).toBe(0);
  });

  test("a changed stat of a creature: less damage dealt, more taken, shown as one debuff", async () => {
    const me = make(300);
    const c = creature(400);
    await hit(me, spell([{ type: "modifier", stat: "damage_dealt", value: -15, duration: 10 }, { type: "modifier", stat: "damage_taken", value: 50, duration: 10 }, { type: "modifier", stat: "move_speed", value: -50, duration: 10 }], { damage: 0 }), c);
    const now = Date.now();
    expect(auraFactor(c.auras, "damage_dealt", now)).toBeCloseTo(0.85);
    expect(slowMultiplier(c.auras, now)).toBeCloseTo(0.5);
    expect((await hit(me, spell([]), c))!.dealt).toBe(150);
    expect(aurasState(c.auras, now).filter((a: any) => a.kind === "modifier")).toHaveLength(1);
    expect(auraFactor(c.auras, "damage_dealt", now + 11_000)).toBe(1);
  });

  test("damage over time with a jump goes to the nearest without it when its target dies, and its ticks heal its caster", async () => {
    const me = make(300);
    const [c, near] = [creature(400, 300, { health: 5, maxHealth: 5 }), creature(450)];
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 20, interval: 1 }, { type: "jump_on_death", radius: 200 }], { damage: 0 }), c);
    system.tick(c, Date.now() + 1100, 100);
    expect(c.state).toBe("dead");
    // (twice as much: what the caster's passive makes of it)
    expect(leeched).toEqual([[me.id, 5]]);
    expect(near.auras.dots).toHaveLength(1);
    expect(c.auras.dots).toHaveLength(0);
  });
});

describe("on players", () => {
  test("a splash from a player harms the others near, never the caster or their party", async () => {
    const me = make(300);
    const [foe, friend, near] = [make(400), make(420), make(440)];
    me.party = [me.username, friend.username];
    const released = await cast(me, spell([{ type: "splash", value: 50, radius: 200 }], { damage: 20 }));
    const blow = await hits.hitPlayer(me, released, foe, []);
    await hits.afterBlow(me, released, { player: foe }, blow!);
    expect([foe, near, friend, me].map((p) => p.stats.health)).toEqual([80, 90, 100, 100]);
  });

  test("an area that heals reaches the caster and the party only", async () => {
    const me = make(300);
    const [friend, other] = [make(400), make(420)];
    me.party = [me.username, friend.username];
    for (const p of [me, friend, other]) p.stats.health = 10;
    await hits.hitArea(me, await cast(me, spell([], { damage: -20 })), 300, 300, 500);
    expect(me.stats.health).toBeGreaterThanOrEqual(30);
    expect(friend.stats.health).toBeGreaterThanOrEqual(30);
    expect(other.stats.health).toBe(10);
  });

  test("armor and avoidance count before what runs on them", () => {
    const p = make(300);
    p.stats.stat_armor = 50;
    expect(hits.pastDefenses(p, 100)).toBe(50);
    p.stats.stat_avoidance = 100;
    expect(hits.pastDefenses(p, 100)).toBe(0);
    expect(hits.pastDefenses(p, 0)).toBe(0);
  });
});

test("a ground spell that answers another hits all in it at each cast of any of its ranks", async () => {
  await assetCache.set("spells", [{ id: 1, name: "bolt" }, { id: 2, name: "bolt_ii", replaces: "bolt" }, { id: 3, name: "other" }] as any);
  const { spawnZone } = await import("../systems/groundaoe");
  const me = make(300);
  const [inside, outside] = [creature(400), creature(900)];
  const rod = spell([{ type: "echo", spell: "bolt", value: 50 }], { damage: 0 });
  spawnZone({ spellName: rod.name, casterId: me.id, caster: me, map: "main", mapName: "main", position: { x: 400, y: 300 }, radius: 100, damagePerTick: 0, damageType: "damage", duration: 10, interval: 1, effects: rod.effects, spell: rod } as any);
  for (let i = 0; i < 20 && !lost(inside); i++) await hits.echoCast(me, await cast(me, spell([], { name: "bolt_ii" })));
  expect(lost(inside)).toBe(50);
  expect(lost(outside)).toBe(0);
  await hits.echoCast(me, await cast(me, spell([], { name: "other" })));
  expect(lost(inside)).toBe(50);
});

test("a step is made when the spell is let go, and stops at the first thing in the way", async () => {
  await cast(make(300), spell([{ type: "step", value: 300 }], { damage: 0 }));
  expect(steps).toEqual([300]);
  const open = () => true;
  expect(reachAlong({ x: 0, y: 0 }, { x: 1, y: 0 }, 300, open)).toEqual({ x: 300, y: 0 });
  expect(reachAlong({ x: 0, y: 0 }, { x: 1, y: 0 }, 300, (x) => x < 100)).toEqual({ x: 96, y: 0 });
  expect(reachAlong({ x: 5, y: 5 }, { x: 1, y: 0 }, 300, () => false)).toEqual({ x: 5, y: 5 });
});

describe("what talents and spells add", () => {
  const { parseTree } = talentTree;
  /** A caster whose talents are these rules. */
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: [], talents: parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  test("time taken off a spell's effects leaves what is over sooner than that as it is", () => {
    const me = withRules(300, [{ type: "spell_number", spell: "crack", number: "duration", value: -1 }]);
    const crack = asCastBy(me, "crack", spell([{ type: "stun", duration: 3 }, { type: "visual", duration: 0.4 }], { name: "crack" }));
    expect(crack.effects.map((e: any) => e.duration)).toEqual([2, 0.4]);
  });

  test("an effect a talent adds happens only to a target in its state, seen before the spell changes it", async () => {
    const me = withRules(300, [{ type: "adds_drain", spell: "crack", value: 50, when: "stunned" }]);
    const crack = asCastBy(me, "crack", spell([{ type: "condition", state: "stunned", value: 0, consume: true }], { name: "crack" }));
    expect(crack.effects.at(-1)).toMatchObject({ type: "drain", added: true });
    me.stats.health = 10;
    await hit(me, crack, creature(400));
    expect(me.stats.health).toBe(10);
    const held = creature(400);
    applyStun(held.auras, 5000, Date.now(), "ice");
    await hit(me, crack, held);
    expect(me.stats.health).toBe(60);
  });

  test("a spell is stronger and faster at the right moment", async () => {
    const me = withRules(300, [
      { type: "spell_when", spell: "bolt", gives: "power", when: "each_dot", value: 10 }, { type: "spell_when", spell: "slowbolt", gives: "cast_time", when: "slowed", value: 25 },
    ]);
    const c = creature(400);
    const curse = spell([{ type: "damage_over_time", value: 1, duration: 60, interval: 30, stackable: true, max_stacks: 3 }], { damage: 0 });
    await hit(me, curse, c);
    await hit(me, curse, c);
    expect((await hit(me, spell([], { name: "bolt" }), c))!.dealt).toBe(120);
    const state = stateOfCreature(c, me.id);
    const slowbolt = spell([], { name: "slowbolt", cast_time: 2 });
    expect(castSecondsAt(me, slowbolt, state)).toBe(2);
    expect(castSecondsAt(me, slowbolt, { ...state, slowed: true })).toBe(1.5);
  });

  test("a splash can take the nearest only, carry what the spell leaves, and come back when nobody is near", async () => {
    const me = make(300);
    const [c, near, next] = [creature(400), creature(450), creature(470)];
    const curse = spell([{ type: "damage_over_time", value: 20, duration: 10, interval: 1 }, { type: "slow", value: 30, duration: 5 }, { type: "splash", value: 50, radius: 100, count: 1, carries: true }], { damage: 0 });
    await hit(me, curse, c);
    expect([c, near, next].map((x) => x.auras.dots[0]?.amountPerTick)).toEqual([20, 10, undefined]);
    expect(near.auras.slows[0].pct).toBe(30);
    const alone = creature(1200);
    await hit(me, spell([{ type: "splash", value: 60, radius: 100, alone: 30 }]), alone);
    expect(lost(alone)).toBe(130);
  });

  test("everyone near is pulled to the target, which stays", async () => {
    const me = make(300);
    const [c, near] = [creature(600), creature(760)];
    await hit(me, spell([{ type: "splash", value: 100, radius: 300, carries: true }, { type: "push", value: -300, from: "target" }]), c);
    expect(c.x).toBe(600);
    expect(near.x).toBeCloseTo(640, 0);
  });

  test("a second hit comes a moment later, and not in company when it is for one alone", async () => {
    const me = make(300);
    const c = creature(400);
    const again = (over: any = {}) => spell([{ type: "again", value: 50, delay: 0.02, ...over }]);
    await hit(me, again(), c);
    expect(lost(c)).toBe(100);
    await pause(60);
    expect(lost(c)).toBe(150);
    creature(450);
    await hit(me, again({ only_alone: true, radius: 200 }), c);
    await pause(60);
    expect(lost(c)).toBe(250);
  });

  test("a share of another spell that is known: its hit and its damage over time, and no more", async () => {
    await assetCache.set("spells", [
      { id: 100, name: "chill", damage: 100, cast_time: 0, effects: [{ type: "slow", value: 25, duration: 2 }, { type: "damage_over_time", value: 10, duration: 5, interval: 1 }] },
      { id: 101, name: "chill_ii", replaces: "chill", damage: 200, cast_time: 0, effects: [{ type: "damage_over_time", value: 20, duration: 5, interval: 1 }] },
    ] as any);
    const lance = spell([{ type: "also_cast", cast: "chill", value: 50 }], { name: "lance" });
    const c = creature(400);
    await hit(make(300), lance, c);
    expect(lost(c)).toBe(100);
    await hit(make(300, { learnedSpells: { chill: { id: 101 } } }), lance, c);
    expect(lost(c)).toBe(300);
    expect(c.auras.dots).toMatchObject([{ id: "lance", amountPerTick: 10 }]);
    expect(c.auras.slows).toHaveLength(0);
  });

  test("a readied spell is stronger for as many casts as it says, at its own target only", async () => {
    const me = make(300);
    const [c, other] = [creature(400), creature(480)];
    await cast(me, spell([{ type: "ready_spell", cast: "bolt", gives: "power", value: 50, count: 1, duration: 10 }], { damage: 0 }));
    const bolt = spell([], { name: "bolt" });
    expect((await hit(me, bolt, c))!.dealt).toBe(150);
    expect((await hit(me, bolt, c))!.dealt).toBe(100);
    await hits.releaseCast(me, spell([{ type: "ready_spell", cast: "bolt", gives: "splash", value: 40, radius: 200, same_target: true, count: 0, duration: 10 }], { damage: 0 }), { creature: c });
    const at = async (x: any) => {
      const released = await hits.releaseCast(me, bolt, { creature: x });
      await hits.afterBlow(me, released, { creature: x }, hits.hitCreature(me, released, x, { main: true, sure: true })!);
    };
    await at(c);
    expect(lost(other)).toBe(40);
    await at(other);
    expect(lost(c)).toBe(350);
  });

  test("faster casts are kept through a cast already begun and by a spell with no cast time", async () => {
    const me = make(300);
    const slow = spell([], { cast_time: 2 });
    me.lastCastTime = performance.now() - 1000;
    addReadied(me, "ward", { spell: "", gives: "cast_time", value: 30, radius: 0, alone: 0, targetId: null, left: 1, seconds: 10 }, { icon: null, particles: null });
    await cast(me, slow);
    await cast(me, spell([]));
    expect(castSecondsAt(me, slow, null)).toBeCloseTo(1.4);
    me.lastCastTime = performance.now() + 5;
    await cast(me, slow);
    expect(castSecondsAt(me, slow, null)).toBe(2);
  });

  test("damage over time that brings something: gone with it, and never twice", async () => {
    const me = withRules(300, [{ type: "dot_brings", stat: "damage_dealt", value: -10 }]);
    const c = creature(400);
    const burn = () => spell([{ type: "damage_over_time", value: 5, duration: 10, interval: 1 }], { damage: 0 });
    await hit(me, burn(), c);
    await hit(me, burn(), c);
    expect(auraFactor(c.auras, "damage_dealt", Date.now())).toBeCloseTo(0.9);
    c.auras.dots.length = 0;
    expect(auraFactor(c.auras, "damage_dealt", Date.now())).toBe(1);
    const foe = make(400);
    await hits.hitPlayer(me, await cast(me, burn()), foe, []);
    await pause(5);
    expect(modifierFactor(foe, "damage_dealt")).toBeCloseTo(0.9);
  });

  test("side effects a talent makes stronger, and a stat only while one spell is cast", () => {
    const me = withRules(300, [{ type: "spell_effect", spell: "frailty", value: 40 }, { type: "while_casting", spell: "mend", stat: "damage_taken", value: -20 }]);
    expect(asCastBy(me, "frailty", spell([{ type: "modifier", stat: "damage_dealt", value: -15, duration: 10 }])).effects[0]!.value).toBe(-21);
    expect(modifierFactor(me, "damage_taken")).toBe(1);
    Object.assign(me, { casting: true, castingSpell: "mend" });
    expect(modifierFactor(me, "damage_taken")).toBeCloseTo(0.8);
  });

  test("damage over time that lasts longer does that much more, also when the time is no whole tick", () => {
    const longer = (value: number) => asCastBy(withRules(300, [{ type: "spell_duration", spell: "ache", value }]), "ache", spell([{ type: "damage_over_time", value: 100, duration: 12, interval: 2 }])).effects[0]!;
    expect(longer(10)).toMatchObject({ value: 110, duration: 13.2 });
    expect(longer(50)).toMatchObject({ value: 100, duration: 18 });
    expect(longer(25)).toMatchObject({ value: 107.14, duration: 15 });
  });

  test("a spell with a strength against players deals that much of its damage to them, over time too", async () => {
    const me = make(300);
    const foe = make(400);
    foe.stats.total_max_health = foe.stats.health = 1000;
    const s = spell([{ type: "damage_over_time", value: 10, duration: 10, interval: 1 }], { player_strength: 60 });
    await hits.hitPlayer(me, await cast(me, s), foe, []);
    await pause(5);
    expect(foe.stats.health).toBe(940);
    expect(dotsBy(foe, me.id)[0]!.damagePerTick).toBe(6);
    expect((await hit(me, s, creature(400)))!.dealt).toBe(100);
  });

  test("a heal reaches the party member nearest its target, and heals who cast it by a share", async () => {
    const me = make(300);
    const [friend, near, far] = [make(500), make(540), make(580)];
    me.party = [me, friend, near, far].map((p) => p.username);
    for (const p of [me, friend, near, far]) p.stats.health = 10;
    const heal = spell([{ type: "splash", value: 50, radius: 100, count: 1 }, { type: "drain", value: 50 }], { damage: -40 });
    const released = await hits.releaseCast(me, heal, { player: friend });
    const blow = await hits.hitPlayer(me, released, friend, []);
    await hits.afterBlow(me, released, { player: friend }, blow!);
    expect(friend.stats.health).toBeGreaterThanOrEqual(50);
    expect(near.stats.health).toBeGreaterThanOrEqual(30);
    expect(far.stats.health).toBe(10);
    expect(me.stats.health).toBeGreaterThanOrEqual(40);
  });

  test("healing over full health becomes a shield, up to its share of health", async () => {
    const me = make(300);
    me.stats.health = 90;
    const sip = spell([{ type: "drain", value: 100 }, { type: "overheal", value: 25, duration: 10 }], { damage: 20 });
    await hit(me, sip, creature(400));
    expect([me.stats.health, me.stats.absorbtion]).toEqual([100, 10]);
    await hit(me, sip, creature(400));
    expect(me.stats.absorbtion).toBe(25);
  });

  test("a shield that breaks slows those near, or makes the next cast faster; one that runs out does nothing", async () => {
    const me = make(300);
    const c = creature(350);
    const ward = spell([{ type: "absorbtion", value: 20, duration: 10 }, { type: "on_break", does: "slow", value: 40, duration: 3, radius: 200 }, { type: "on_break", does: "cast_time", value: 30, duration: 6 }], { damage: 0 });
    for (let i = 0; i < 20 && !c.auras.slows.length; i++) {
      await hits.hitPlayer(me, await cast(me, ward), me, []);
      takeHit(me, 5);
      await pause(3);
      expect(c.auras.slows).toHaveLength(0);
      takeHit(me, 30);
      await pause(10);
    }
    expect(c.auras.slows[0].pct).toBe(40);
    expect(castSecondsAt(me, spell([], { cast_time: 2 }), null)).toBeCloseTo(1.4);
  });

  test("a step goes beside the target", async () => {
    beside.length = 0;
    const me = make(300);
    await hits.releaseCast(me, spell([{ type: "step", value: 500, to: "target" }], { damage: -10 }), { player: make(700) });
    expect(beside).toEqual([[700, 500]]);
  });

  test("only what is meant for an enemy makes a spell a harmful one", () => {
    expect(spellHasHostileEffects(spell([{ type: "strikes", count: 3, radius: 100 }]))).toBe(true);
    expect(spellHasHostileEffects(spell([{ type: "strikes", count: 3, radius: 100 }], { damage: -50 }))).toBe(false);
    expect(spellHasHostileEffects(spell([{ type: "step", value: 300, to: "behind" }], { damage: 0 }))).toBe(true);
    expect(spellHasHostileEffects(spell([{ type: "step", value: 300, to: "target" }], { damage: 0 }))).toBe(false);
  });

  test("damage over time that counts as another spell's: its target is under that spell", async () => {
    const me = make(300);
    const [c, other] = [creature(400), creature(400, 420)];
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 5, interval: 1, as: "haunt" }], { damage: 0 }), c);
    const bolt = spell([{ type: "condition", state: "my_spell", of: "Haunt", value: 100 }]);
    expect([(await hit(me, bolt, c))!.dealt, (await hit(me, bolt, other))!.dealt]).toEqual([200, 100]);
    expect((await hit(make(320), bolt, c))!.dealt).toBe(100);
  });

  test("an effect that needs an enemy near under the caster's damage over time", async () => {
    const everyone = (await import("../systems/creatures/registry")).default;
    const me = make(300);
    const run = spell([{ type: "modifier", stat: "no_slow", value: 0, duration: 5, when: "near_my_dot", near: 200 }], { damage: 0 });
    const free = async () => { await hits.hitPlayer(me, await cast(me, run), me, []); return modifierFlag(me, "no_slow"); };
    expect(await free()).toBe(false);
    const c = creature(700);
    everyone.add(c);
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 5, interval: 1 }], { damage: 0 }), c);
    expect(await free()).toBe(false);
    me.location.position.x = 600;
    expect(await free()).toBe(true);
    everyone.remove(c.id);
  });

  test("what another node says a talent added is taken only when a talent could have", () => {
    const own = spell([{ type: "damage_over_time", value: 5, duration: 5, interval: 1 }]);
    const sent = { effects: [{ ...own.effects[0], power: 99, brings: [{ stat: "damage_dealt", value: -10 }, { stat: "health", value: -90 }] },
      { type: "slow", value: 30, duration: 3, added: true }, { type: "slow", value: 900, duration: 3, added: true }, { type: "vanish", duration: 5, added: true }, { type: "stun", duration: 2 }] };
    expect(withPowers(own, sent).effects).toEqual([{ ...own.effects[0], power: 10, brings: [{ stat: "damage_dealt", value: -10 }] }, { type: "slow", value: 30, duration: 3, added: true }]);
  });
});

describe("an area that stays", () => {
  test("where its caster stood: it hurts, heals them by a share, and covers them while they stand in it", async () => {
    const { processZoneTicks, setCreatureZoneHandler, getZonesOnMap } = await import("../systems/groundaoe");
    const me = make(300);
    me.stats.health = 10;
    setCreatureZoneHandler(() => 40);
    const ring = spell([{ type: "drain", value: 50 }, { type: "modifier", stat: "damage_taken", value: -20, duration: 1.5, who: "inside" }, { type: "slow", value: 40, duration: 1.5 }], { damage: 20 });
    hits.leaveArea(me, await cast(me, ring), 300, 300, 150, 8);
    const zone = getZonesOnMap("main").find((z) => z.spellName === ring.name)!;
    expect(zone).toMatchObject({ damageType: "damage", damagePerTick: 20 });
    zone.nextTickAt = 0;
    await processZoneTicks();
    expect(me.stats.health).toBe(30);
    expect(modifierFactor(me, "damage_taken")).toBeCloseTo(0.8);
  });
});

describe("what follows damage, and minions", () => {
  const soon = (ms = 15) => new Promise((resolve) => setTimeout(resolve, ms));
  /** Lets `seconds` of the clock behind ties and owed damage go by. */
  const pass = (seconds: number) => { for (let i = 1; i <= seconds; i++) aftermath.passTime(Date.now() + i * 1000); };
  const strong = (x: number, over: any = {}) => {
    const p = make(x, over);
    p.stats.health = p.stats.total_max_health = 1000;
    return p;
  };
  /** Gives a player what a spell of `from` does. */
  const give = async (from: any, to: any, effects: any[], over: any = {}) => {
    const s = spell(effects, { damage: 0, ...over });
    await hits.hitPlayer(from, await cast(from, s), to, []);
    await soon();
    return s;
  };

  test("damage put off comes in even parts, all of it in the end", async () => {
    const me = strong(300);
    await give(me, me, [{ type: "delay_damage", value: 50, over: 5, duration: 10 }]);
    const taken = takeHit(me, 100, { id: "creature:1" });
    expect(taken).toMatchObject({ damage: 50, toHealth: 50 });
    pass(1);
    expect(me.stats.health).toBe(990);
    pass(9);
    expect(me.stats.health).toBe(950);
  });

  test("a debt adds up what its caster deals and is paid when it is over", async () => {
    const me = make(300);
    const c = creature(400);
    const debt = spell([{ type: "debt", value: 25, duration: 8 }], { damage: 0 });
    await hit(me, debt, c);
    c.health = 1000;
    // (the creature system reports what was dealt: index.ts)
    aftermath.dealt(me.id, `c:${c.id}`, 200);
    aftermath.dealt("somebody", `c:${c.id}`, 200);
    pass(9);
    expect(lost(c)).toBe(50);
  });

  test("a link passes a share of what its caster takes to the chained one, and never on from there", async () => {
    const me = strong(300);
    const [a, b] = [creature(400), creature(450)];
    const chains = spell([{ type: "link", value: 15, duration: 10 }], { damage: 0 });
    await hit(me, chains, a);
    await hit(me, chains, b);
    takeHit(me, 100, { id: `creature:${a.id}` });
    await soon();
    expect([lost(a), lost(b)]).toEqual([15, 15]);
    // more of it, and less for the caster
    await give(me, me, [{ type: "share_damage", value: 40, with: "linked", duration: 6 }]);
    expect(takeHit(me, 100, { id: `creature:${a.id}` }).damage).toBe(60);
    await soon();
    expect([lost(a), lost(b)]).toEqual([55, 55]);
  });

  test("a heal in need waits for its moment, and is gone after it", async () => {
    const me = make(300);
    await give(me, me, [{ type: "heal_below", value: 30, below: 40, duration: 60 }]);
    expect(me.stats.health).toBe(100);
    me.stats.health = 20;
    aftermath.helpInNeed(me);
    expect(me.stats.health).toBeGreaterThanOrEqual(50);
    me.stats.health = 20;
    aftermath.helpInNeed(me);
    expect(me.stats.health).toBe(20);
  });

  test("a stronger crowd: each more, the first more than the others, and the one hurt most", async () => {
    const { crowdFactor } = await import("../systems/spellpower");
    const of = (how: string, value: number) => ({ effects: [{ type: "crowd", how, value }] });
    expect(crowdFactor(of("each", 10), 4, false, false)).toBeCloseTo(1.3);
    expect(crowdFactor(of("others", -50), 4, false, false)).toBeCloseTo(0.5);
    expect(crowdFactor(of("others", -50), 4, true, false)).toBe(1);
    expect(crowdFactor(of("few", 30), 2, true, false)).toBeCloseTo(1.3);
    expect(crowdFactor(of("few", 30), 3, true, false)).toBe(1);
    expect(crowdFactor(of("hurt", 50), 3, false, true)).toBeCloseTo(1.5);
  });

  test("a spell that costs health never kills its caster, and is refused when there is too little", async () => {
    const me = make(300);
    const price = spell([{ type: "health_cost", value: 10 }]);
    await cast(me, price);
    expect(me.stats.health).toBe(90);
    me.stats.health = 9;
    expect(hits.worldRefusal(me, price)).toBe("You do not have enough health.");
  });

  test("a corpse makes a spell stronger, or a spell needs one", async () => {
    const me = make(300);
    const c = creature(350);
    const feast = spell([{ type: "corpse", value: 50, radius: 200, required: true }]);
    expect(hits.worldRefusal(me, feast)).toBe("There is no corpse near.");
    creature(320, 300, { state: "dead" });
    expect(hits.worldRefusal(me, feast)).toBeNull();
    expect((await hit(me, feast, c))!.dealt).toBe(150);
  });

  test("the damage taken a moment ago heals", async () => {
    const me = strong(300);
    takeHit(me, 200, { id: "creature:1" });
    me.stats.health = 500;
    await give(me, me, [{ type: "heal_from_damage", value: 30, duration: 5 }]);
    expect(me.stats.health).toBe(560);
  });

  test("a line hits only what stands in it", async () => {
    const me = make(300);
    const [ahead, aside, behind] = [creature(500), creature(500, 420), creature(150)];
    const s = spell([{ type: "line", value: 100 }]);
    await hits.hitArea(me, await cast(me, s), 300, 300, 400, { sure: true, toward: { x: 600, y: 300 } });
    expect([lost(ahead), lost(aside), lost(behind)]).toEqual([100, 0, 0]);
  });

  test("a trap waits for an enemy, then lands once on all in it", async () => {
    const { getZonesOnMap, processZoneTicks } = await import("../systems/groundaoe");
    const me = make(300);
    const keg = spell([{ type: "trap", cast: "spark" }]);
    const ours = () => getZonesOnMap("main").filter((z) => z.spellName === keg.name);
    hits.leaveArea(me, await cast(me, keg), 700, 300, 120, 10);
    ours()[0]!.nextTickAt = 0;
    await processZoneTicks();
    expect(ours()).toHaveLength(1);
    const c = creature(720);
    ours()[0]!.nextTickAt = 0;
    await processZoneTicks();
    expect(ours()).toHaveLength(0);
    expect(lost(c)).toBe(100);
    // or for the spell that sets it off
    hits.leaveArea(me, await cast(me, keg), 700, 300, 120, 10);
    await hits.setOffTraps(me, spell([], { name: "other" }), { x: 700, y: 300 }, 0);
    expect(ours()).toHaveLength(1);
    await hits.setOffTraps(me, spell([], { name: "Spark" }), { x: 700, y: 300 }, 0);
    expect(ours()).toHaveLength(0);
    expect(lost(c)).toBe(200);
  });

  test("a mark brings its caster back once, on the same map only", async () => {
    const me = make(300);
    const s = spell([{ type: "way_back", duration: 10 }], { damage: 0 });
    expect(wayback.hasWayBack(me, s)).toBe(false);
    await cast(me, s);
    me.location.position.x = 700;
    expect(wayback.hasWayBack(me, s)).toBe(true);
    expect(wayback.takeWayBack(me, s, 1)).toEqual({ x: 300, y: 300 });
    expect(wayback.hasWayBack(me, s)).toBe(false);
    await cast(me, s);
    me.location.map = "elsewhere";
    expect(wayback.takeWayBack(me, s, 1)).toBeNull();
  });

  test("a death near gives what the rules say, each once", () => {
    const [me, other] = [make(300, { combat: true }), make(350, { combat: true })];
    for (const p of [me, other]) p.stats.health = 10;
    aftermath.setPlayersNear(() => [me, other]);
    sub = { passives: [{ type: "enemy_dies", does: "heal", value: 20 }] };
    aftermath.creatureDied({ x: 320, y: 300, map: "main", layerId: null }, me.id);
    expect([me.stats.health, other.stats.health]).toEqual([30, 10]);
    sub = { passives: [{ type: "enemy_dies", does: "heal", value: 20, radius: 100 }] };
    aftermath.creatureDied({ x: 320, y: 300, map: "main", layerId: null }, me.id);
    expect([me.stats.health, other.stats.health]).toEqual([50, 30]);
  });

  describe("minions", () => {
    /** Where they look for creatures. */
    let everyone: any;
    const gone: number[] = [];
    const struck: any[] = [];
    let own: any;
    afterAll(() => { minions.setMinionStrike(own); });
    const calls = { type: "minion", creature: "Bones", cast: "fling", value: 17, health: 30, count: 1, most: 2, duration: 60 };
    beforeEach(async () => {
      everyone = (await import("../systems/creatures/registry")).default;
      gone.length = struck.length = 0;
      minions.setMinionWorld({
        combat: system, sync: { onSpawn: () => {}, onDespawn: () => {} } as any, grid: () => undefined,
        templateNamed: (name) => (name === "Bones" ? normalizeTemplate({ id: 1, name, attack_speed_ms: 2000, move_speed_run: 7 }) : undefined),
        template: () => normalizeTemplate({ id: 1, name: "Bones", attack_speed_ms: 2000, move_speed_run: 7 }),
        despawn: (id) => { gone.push(id); },
      });
      const was = minions.setMinionStrike(async (_owner, _c, target, share) => { struck.push([target, share]); return 40; });
      own ??= was;
    });
    /** Ticks a minion for some seconds from now. */
    const live = (c: any, seconds: number, from = Date.now()) => { for (let t = 0; t <= seconds * 1000; t += 100) if (c.state !== "dead") minions.tickMinion(c, from + t, 100); };

    test("they have a share of the caster's health, and the oldest makes room for one too many", async () => {
      const me = strong(300);
      const s = spell([calls], { damage: 0 });
      for (let i = 0; i < 3; i++) await cast(me, s);
      expect(minions.standing(me.id)).toHaveLength(2);
      expect(gone).toHaveLength(1);
      expect(minions.standing(me.id)[0]!.maxHealth).toBe(300);
      minions.dismissAll(me.id);
      expect(minions.standing(me.id)).toHaveLength(0);
    });

    test("they attack what the caster attacks, harder on command, and are gone in time or with the caster", async () => {
      const me = strong(300);
      const [c] = await minions.raise(me, spell([calls]), calls);
      live(c, 2);
      expect(struck).toEqual([]);
      const foe = creature(420);
      everyone.add(foe);
      minions.noteTarget(me.id, `c:${foe.id}`, true);
      live(c, 5);
      expect(struck.length).toBeGreaterThan(1);
      expect(struck[0]).toEqual([`c:${foe.id}`, 0.17]);
      struck.length = 0;
      minions.command(me, `c:${foe.id}`, 100, 60);
      live(c, 5, Date.now() + 6000);
      expect(struck[0]![1]).toBeCloseTo(0.34);
      minions.tickMinion(c!, Date.now() + 61_000, 100);
      expect(gone).toEqual([c!.id]);
      const [second] = await minions.raise(me, spell([calls]), calls);
      me.isDead = true;
      minions.tickMinion(second!, Date.now(), 100);
      expect(minions.standing(me.id)).toHaveLength(0);
    });

    test("one that lures is attacked instead of the caster, and does not fight", async () => {
      const me = strong(300), foe = creature(360), other = creature(380);
      for (const c of [foe, other]) {
        everyone.add(c);
        c.combat.threat.add(c === foe ? me.id : "someone", 50);
        c.combat.threat.victimId = c === foe ? me.id : "someone";
      }
      minions.noteTarget(me.id, `c:${foe.id}`, true);
      const skin = { ...calls, stays: true, lures: 400, own: true, copy: false, duration: 5, most: 1 };
      const [c] = await minions.raise(me, spell([skin]), skin);
      expect([foe.combat.threat.victimId, other.combat.threat.victimId]).toEqual([`creature:${c!.id}`, "someone"]);
      live(c, 4);
      expect(struck).toEqual([]);
      minions.dismissAll(me.id);
    });

    test("a share of the caster's damage goes to them, and one of them can be burst", async () => {
      const me = strong(300);
      await give(me, me, [{ type: "share_damage", value: 50, with: "minions", duration: 6 }]);
      expect(takeHit(me, 100, { id: "creature:1" }).damage).toBe(100);
      const made = await minions.raise(me, spell([{ ...calls, count: 2 }]), { ...calls, count: 2 });
      expect(takeHit(me, 100, { id: "creature:1" }).damage).toBe(50);
      await soon();
      expect(made.map(lost)).toEqual([25, 25]);
      const blast = spell([{ type: "burst_minion" }]);
      expect(hits.worldRefusal(me, blast)).toBeNull();
      const released = await cast(me, blast);
      expect(released.at).toBeDefined();
      expect(minions.standing(me.id)).toHaveLength(1);
      minions.dismissAll(me.id);
      expect(hits.worldRefusal(me, blast)).toBe("You have no minion.");
      expect(effectOf(blast, "burst_minion")).toBeDefined();
    });
  });
});

describe("what the talents of a class can be made of", () => {
  const { parseTree } = talentTree;
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: [], talents: parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const curse = (over: any = {}, name = "ache") => spell([{ type: "damage_over_time", value: 10, duration: 10, interval: 1, ...over }], { damage: 0, name });
  const ground = (effects: any[], over: any = {}) => spell(effects, { ground_duration: 8, aoe_radius: 100, ...over });
  const zonesNow = async () => (await import("../systems/groundaoe")).getZonesOnMap("main");
  beforeEach(async () => (await import("../systems/groundaoe")).clearZonesForMap("main"));

  test("damage over time and slows of the caster last longer, or start over", async () => {
    const me = make(300), c = creature(400);
    await hit(me, curse(), c);
    await hit(me, spell([{ type: "slow", value: 30, duration: 4 }], { damage: 0 }), c);
    const now = Date.now(), [dot, slow] = [c.auras.dots[0].expiresAt, c.auras.slows[0].expiresAt];
    await hit(me, spell([{ type: "extend", what: "all", value: 3 }], { damage: 0 }), c);
    expect(c.auras.dots[0].expiresAt - dot).toBe(3000);
    expect(c.auras.slows[0].expiresAt - slow).toBe(3000);
    expect(now).toBeLessThan(dot);
  });

  test("a detonation that keeps the damage over time deals a share of what is left", async () => {
    const me = make(300), c = creature(400);
    await hit(me, curse(), c);
    expect((await hit(me, spell([{ type: "detonate", value: 30, keeps: 1 }]), c))!.dealt).toBe(130);
    expect(c.auras.dots).toHaveLength(1);
  });

  test("so many hits of the caster are critical, and no more", async () => {
    const me = make(300), c = creature(400);
    await hit(me, spell([{ type: "sure_crits", count: 2, duration: 10 }], { damage: 0 }), c);
    expect([(await hit(me, spell([]), c))!.isCrit, (await hit(me, spell([]), c))!.isCrit, (await hit(me, spell([]), c))!.isCrit]).toEqual([true, true, false]);
  });

  test("a doll takes a share of what its caster deals to others, and none of its own", async () => {
    const me = make(300), [doll, other] = [creature(400), creature(500)];
    await hit(me, spell([{ type: "doll", value: 25, duration: 8 }], { damage: 0 }), doll);
    aftermath.dealt(me.id, `c:${other.id}`, 100);
    expect(lost(doll)).toBe(25);
    aftermath.dealt(me.id, `c:${doll.id}`, 100);
    expect(lost(doll)).toBe(25);
  });

  test("damage over time on one who dies bursts on all near, or goes to the nearest", async () => {
    const dying = async (rule: any) => {
      sub = { passives: [rule] };
      const me = make(300), [c, near] = [creature(400, 300, { health: 50, maxHealth: 50 }), creature(450)];
      await hit(me, curse(), c);
      await hit(me, spell([]), c);
      await pause(5);
      expect(c.state).toBe("dead");
      return near;
    };
    expect(lost(await dying({ type: "dotted_dies", does: "burst", value: 50, radius: 200 }))).toBe(50);
    world();
    expect((await dying({ type: "dotted_dies", does: "move", value: 0, radius: 200 })).auras.dots).toHaveLength(1);
  });

  test("what follows a spell: a shorter cooldown at most so much for each cast, a resource, a stronger next cast", async () => {
    await assetCache.set("spells", [{ id: 71, name: "crash" }, { id: 72, name: "shard" }] as any);
    const me = withRules(300, [
      { type: "spell_then", spell: "shard", on: "hit", does: "cooldown", cast: "crash", value: 1, most: 2, chance: 100 },
      { type: "spell_then", spell: "shard", on: "crit", does: "power", cast: "crash", value: 10, most: 2, chance: 100, duration: 10 },
    ]);
    me.spellCooldowns = { 71: performance.now() + 10_000 };
    for (const x of [400, 410, 420]) creature(x);
    await hits.hitArea(me, await cast(me, spell([], { name: "shard" })), 400, 300, 100, { sure: true });
    await pause(5);
    const left = (me.spellCooldowns[71] - performance.now()) / 1000;
    expect(left).toBeGreaterThan(7.5);
    expect(left).toBeLessThan(8.1);
    const c = creature(1200);
    for (let i = 0; i < 3; i++) {
      await hit(me, spell([{ type: "sure_crits", count: 1, duration: 5 }], { damage: 0 }), c);
      await hit(me, spell([], { name: "shard" }), c);
    }
    expect((await cast(me, spell([], { name: "crash" }))).damage).toBeCloseTo(1.2);
  });

  test("a spell joined to another is cast with it on those near, one of them each", async () => {
    await assetCache.set("spells", [{ id: 73, ...curse({}, "kindling") }] as any);
    const me = make(300, { learnedSpells: { kindling: { id: 73 } } }), [c, near] = [creature(400), creature(430)];
    await cast(me, spell([{ type: "joins", spell: "ember", cast: "kindling", value: 50, radius: 100, duration: 10 }], { damage: 0 }));
    await hit(me, spell([], { name: "ember" }), c);
    expect(near.auras.dots).toHaveLength(1);
    expect(near.auras.dots[0].amountPerTick).toBe(5);
  });

  test("strikes gather with each cast and fall on the last target when their time is over", async () => {
    await assetCache.set("spells", [{ id: 74, name: "icicle", damage: 50 }] as any);
    const me = make(300, { learnedSpells: { icicle: { id: 74 } } }), c = creature(400);
    await cast(me, spell([{ type: "gather", spell: "icicle", cast: "icicle", value: 40, most: 2, duration: 0.05 }], { damage: 0 }));
    for (let i = 0; i < 3; i++) await hits.releaseCast(me, spell([], { name: "icicle" }), { creature: c });
    expect(aftermath.gatheredBy(me)).toBe(2);
    await pause(60);
    aftermath.passTime();
    modifierFactor(me, "damage_dealt");
    await pause(500);
    expect(lost(c)).toBe(40);
  });

  test("the caster is rid of something harmful, and changes places with the target", async () => {
    const me = make(300), c = creature(400);
    const { addModifier } = await import("../systems/modifiers");
    addModifier(me, "chill", { stat: "damage_dealt", value: -20, seconds: 10 }, { icon: null, particles: null });
    await hits.releaseCast(me, spell([{ type: "cleanse", count: 1, who: "caster" }, { type: "step", to: "swap", value: 0 }], { damage: 0 }), { creature: c });
    expect(modifierFactor(me, "damage_dealt")).toBe(1);
    expect(swapped.at(-1)).toEqual({ creature: c });
  });

  test("a shield gives a share of what it takes back to who struck", async () => {
    const me = make(300), c = creature(400);
    const { applySpellEffects } = await import("../systems/spelleffects");
    await applySpellEffects(spell([{ type: "absorbtion", value: 50, duration: 10 }, { type: "returns", value: 20 }], { damage: 0 }), me, me, () => {}, () => {});
    takeHit(me, 40, { id: `creature:${c.id}`, at: c });
    await pause(5);
    expect(lost(c)).toBe(8);
  });

  test("an area that bursts at its end does nothing before, and sooner and stronger when its spell is cast", async () => {
    const { spawnZone: _spawn, tickZones } = await import("../systems/groundaoe") as any;
    const me = make(300), c = creature(400);
    hits.leaveArea(me, await cast(me, ground([{ type: "bursts", cast: "crash", value: 100 }])), 400, 300, 100, 8);
    expect(lost(c)).toBe(0);
    await hits.setOffTraps(me, spell([], { name: "crash" }), { x: 400, y: 300 }, 0);
    expect([0, 200]).toContain(lost(c));
    expect(await zonesNow()).toHaveLength(0);
    void tickZones;
  });

  test("an area is burst by another spell for all it still had to deal", async () => {
    const me = make(300), c = creature(400);
    const fire = ground([], { name: "wild", damage: 80 });
    hits.leaveArea(me, await cast(me, fire), 400, 300, 100, 8);
    const [zone] = await zonesNow();
    const whole = zone!.damagePerTick * Math.ceil((zone!.expiresAt - zone!.nextTickAt) / zone!.tickInterval);
    await hits.setOffTraps(me, spell([{ type: "burst_area", cast: "wild", value: 100 }]), { x: 400, y: 300 }, 0);
    expect(lost(c)).toBe(Math.round(whole));
    expect(await zonesNow()).toHaveLength(0);
  });

  test("a trail follows the way of a step, and a wall stands across the aim and hits who crosses it once", async () => {
    const { inZone } = await import("../systems/groundaoe");
    const me = make(300);
    const released = await cast(me, ground([{ type: "trail" }], { aoe_radius: 40 }));
    hits.leaveArea(me, { ...released, path: { from: { x: 100, y: 300 }, to: { x: 400, y: 300 } } }, 400, 300, 40, 5);
    const [trail] = await zonesNow();
    expect([inZone(trail!, { x: 110, y: 300 }), inZone(trail!, { x: 250, y: 320 }), inZone(trail!, { x: 250, y: 380 })]).toEqual([true, true, false]);
    (await import("../systems/groundaoe")).clearZonesForMap("main");
    hits.leaveArea(me, await cast(me, ground([{ type: "wall", value: 400, every: 2 }], { aoe_radius: 30 })), 600, 300, 30, 8);
    const [wall] = await zonesNow();
    expect([inZone(wall!, { x: 600, y: 470 }), inZone(wall!, { x: 600, y: 130 }), inZone(wall!, { x: 700, y: 300 })]).toEqual([true, true, false]);
    const c = creature(600);
    await hits.passZone(wall!);
    const once = lost(c);
    await hits.passZone(wall!);
    expect([0, 100]).toContain(once);
    expect(lost(c)).toBe(once);
  });

  test("an area that waits answers a creature's cast once", async () => {
    const me = make(300), c = creature(400), away = creature(900);
    hits.leaveArea(me, await cast(me, ground([{ type: "on_cast" }, { type: "modifier", stat: "no_move", value: 1, duration: 1 }], { damage: 20 })), 400, 300, 100, 8);
    creatureCasts(c);
    creatureCasts(c);
    creatureCasts(away);
    await pause(5);
    expect([lost(c), lost(away)]).toEqual([20, 0]);
    expect(isRooted(c.auras, Date.now())).toBe(true);
  });

  test("a passage takes the caster to its other end, and back only after they left it", async () => {
    const me = make(300);
    hits.leaveArea(me, await cast(me, ground([{ type: "rift" }], { damage: 0, aoe_radius: 40 })), 700, 300, 40, 12);
    const [far, near] = await zonesNow();
    await hits.passZone(near!);
    expect(me.location.position.x).toBe(300);
    me.location.position.x = 500;
    await hits.passZone(near!);
    me.location.position.x = 300;
    await hits.passZone(near!);
    expect(me.location.position.x).toBe(700);
    await hits.passZone(far!);
    expect(me.location.position.x).toBe(700);
  });

  test("who stands in a closed area cannot be made to reach out of it", async () => {
    const { closedIn } = await import("../systems/groundaoe");
    const me = make(300);
    hits.leaveArea(me, await cast(me, ground([{ type: "closed_in" }])), 400, 300, 100, 5);
    expect(closedIn("main", null, { x: 400, y: 300 }, { x: 700, y: 300 }, () => true)).toBe(true);
    expect(closedIn("main", null, { x: 400, y: 300 }, { x: 450, y: 300 }, () => true)).toBe(false);
    expect(closedIn("main", null, { x: 700, y: 300 }, { x: 400, y: 300 }, () => true)).toBe(false);
  });

  test("less health for a creature leaves it as hurt as it was, and is given back", async () => {
    const me = make(300), c = creature(400, 300, { state: "idle" });
    c.health = 500;
    await hit(me, spell([{ type: "modifier", stat: "health", value: -10, duration: 5 }], { damage: 0 }), c);
    system.tick(c, Date.now(), 100);
    expect([c.health, c.maxHealth]).toEqual([450, 900]);
    c.state = "idle";
    system.tick(c, Date.now() + 6000, 100);
    expect(c.maxHealth).toBe(1000);
  });

  test("uses before the cooldown, and a range for a spell that had none", async () => {
    await assetCache.set("spells", [{ id: 75, name: "hop" }] as any);
    const me = withRules(300, [{ type: "spell_charges", spell: "hop", value: 1 }, { type: "spell_reach", spell: "hop", value: 500 }]);
    const hop = spell([], { damage: 0, name: "hop", cooldown: 20, range: null });
    expect(asCastBy(me, "hop", hop).range).toBe(500);
    me.spellCooldowns = { 75: performance.now() + 20_000 };
    await cast(me, hop);
    expect(me.spellCooldowns[75] ?? 0).toBeLessThan(performance.now());
    me.spellCooldowns = { 75: performance.now() + 20_000 };
    await cast(me, hop);
    expect(me.spellCooldowns[75]).toBeGreaterThan(performance.now());
  });

  test("how often a spell lands that keeps coming", async () => {
    const { landings } = await import("../socket/channel");
    expect(landings({ duration: 4, interval: 0.5 })).toEqual({ times: 8, every: 500 });
    expect(landings({ duration: 3, interval: 0.3 })).toEqual({ times: 10, every: 300 });
  });
});

describe("conditions, timers and resources of talents", () => {
  const { parseTree } = talentTree;
  const withRules = (rules: any[], passives: any[] = []) => {
    sub = { passives, resource: { name: "Embers", max: 5, ooc_decay: 0, start: 0 }, talents: parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(300, { talents: { n: [1, 0] } });
  };
  const at = (me: any, name: string, c: any) => spellpower.stateFactor(me, spell([], { name }), stateOfCreature(c, String(me.id)));
  let spellpower: any, memory: any, mods: any;
  beforeEach(async () => {
    spellpower = await import("../systems/spellpower");
    memory = await import("../systems/castmemory");
    mods = await import("../systems/modifiers");
  });

  test("the same target again and again, and the way walked since the last cast", async () => {
    const me = withRules([{ type: "spell_when", spell: "lance", gives: "power", when: "streak", value: 4, most: 5 }, { type: "spell_when", spell: "walk", gives: "power", when: "walked", value: 5, most: 4 }]);
    const c = creature(400);
    const strengths: number[] = [];
    for (let i = 0; i < 7; i++) strengths.push((await hits.releaseCast(me, spell([], { name: "lance" }), { creature: c })).damage);
    expect(strengths[0]).toBeCloseTo(1);
    expect(strengths[1]!).toBeCloseTo(1.04);
    expect(strengths[6]!).toBeCloseTo(1.2);
    memory.noteWalk([String(me.id)], 9000);
    expect((await cast(me, spell([], { name: "walk" }))).damage).toBeCloseTo(1.2);
    expect((await cast(me, spell([], { name: "walk" }))).damage).toBeCloseTo(1);
  });

  test("more for each of the caster's spells on the target, and for a target far away", async () => {
    const me = withRules([{ type: "spell_when", spell: "vein", gives: "power", when: "each_spell", value: 3 }, { type: "spell_when", spell: "throw", gives: "power", when: "distant", value: 20, near: 300 }]);
    const c = creature(400), away = creature(700);
    await hit(me, spell([{ type: "damage_over_time", value: 1, duration: 60, interval: 30 }], { damage: 0, name: "a" }), c);
    await hit(me, spell([{ type: "modifier", stat: "damage_dealt", value: -5, duration: 60 }], { damage: 0, name: "b" }), c);
    expect(at(me, "vein", c)).toBeCloseTo(1.03 + 0.03);
    expect([at(me, "throw", c), at(me, "throw", away)]).toEqual([1, 1.2]);
  });

  test("a resource that is not used up for a time still counts whole", async () => {
    const resources = await import("../systems/resources");
    const me = withRules([]);
    resources.gainResource(me, 5);
    mods.addModifier(me, "over", { stat: "keep_resource", value: 1, seconds: 6 }, { icon: null, particles: null });
    const spender = spell([{ type: "spend_resource", value: 10 }]);
    expect((await cast(me, spender)).damage).toBeCloseTo((await cast(me, spender)).damage);
    expect(resources.resourceValue(me)).toBe(5);
  });

  test("an effect lasts longer up to a limit, which a new cast starts over; a bonus stacks up to its own", () => {
    const me = withRules([]), look = { icon: null, particles: null };
    mods.addModifier(me, "void", { stat: "damage_dealt", value: 20, seconds: 10 }, look, 0);
    expect([mods.extendModifier(me, "void", 3000, 5000, 1000), mods.extendModifier(me, "void", 3000, 5000, 1000), mods.extendModifier(me, "void", 3000, 5000, 1000)]).toEqual([3000, 2000, 0]);
    expect(mods.modifierPercent(me, "damage_dealt", 14_900)).toBe(20);
    expect(mods.modifierPercent(me, "damage_dealt", 15_100)).toBe(0);
    mods.addModifier(me, "void", { stat: "damage_dealt", value: 20, seconds: 10 }, look, 20_000);
    expect(mods.extendModifier(me, "void", 3000, 5000, 20_000)).toBe(3000);
    for (let i = 0; i < 5; i++) mods.addStacked(me, "hot", { spell: "bolt", gives: "power", value: 10, radius: 0, alone: 0, targetId: null, left: 1, seconds: 10 }, 3, look, 0);
    expect(mods.modifiersOf(me, 1).find((m: any) => m.spell === "hot").ready).toMatchObject([{ value: 30 }]);
  });

  test("whoever stuns gets a spell back, once for each stop", async () => {
    const answers: any[] = [];
    aftermath.openDoors({ answer: (...a: any[]) => { answers.push(a.slice(0, 4)); } } as any);
    const me = withRules([{ type: "when_stopped", cast: "ache", value: 100 }].map((r) => r) as any, [{ type: "when_stopped", cast: "ache", value: 100 }]);
    aftermath.stopped(me, "creature:7");
    aftermath.stopped(me, "creature:7");
    aftermath.stopped(me, me.id);
    expect(answers).toEqual([[me.id, "c:7", "ache", 1]]);
  });

  test("damage over time that holds does not run out on someone hurt", async () => {
    const me = make(300), c = creature(400, 300, { health: 300 });
    await hit(me, spell([{ type: "damage_over_time", value: 1, duration: 2, interval: 1 }, { type: "dot_holds", threshold: 35 }], { damage: 0 }), c);
    const start = Date.now();
    // (in no fight: one it cannot reach would end it)
    const pass = (from: number, to: number) => { for (let i = from; i <= to; i++) { c.state = "idle"; system.tick(c, start + i * 1000, 100); } };
    pass(1, 6);
    expect(c.auras.dots).toHaveLength(1);
    c.health = 900;
    pass(7, 12);
    expect(c.auras.dots).toHaveLength(0);
  });

  test("a second cast ends the gathering early, for who has the talent", async () => {
    const crown = spell([{ type: "gather", spell: "icicle", cast: "icicle", value: 40, most: 5, duration: 10 }], { damage: 0, name: "crown" });
    const plain = withRules([]);
    await cast(plain, crown);
    expect(wayback.endsEarly(plain, crown)).toBe(false);
    const me = withRules([{ type: "spell_again", spell: "crown" }]);
    await cast(me, crown);
    expect(wayback.endsEarly(me, crown)).toBe(true);
    wayback.endGather(me, crown, 1);
    expect(wayback.endsEarly(me, crown)).toBe(false);
  });
});

describe("saves, shelters and lines", () => {
  const { parseTree } = talentTree;
  const withRules = (x: number, rules: any[], over: any = {}, passives: any[] = []) => {
    sub = { passives, resource: { name: "Storm", max: 3, ooc_decay: 0, start: 0 }, talents: parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
  const ground = (effects: any[], over: any = {}) => spell(effects, { ground_duration: 8, aoe_radius: 100, ...over });
  const on = async (from: any, s: any, to: any) => hits.hitPlayer(from, await cast(from, s), to, []);
  const party = (...all: any[]) => { for (const p of all) p.party = all.map((o) => o.username); };
  let areas: any, mods: any, solids: any;
  beforeEach(async () => {
    areas = await import("../systems/groundaoe");
    mods = await import("../systems/modifiers");
    solids = await import("../systems/solids");
    areas.clearZonesForMap("main");
  });

  test("the next harmful spell comes to nothing, once, and heals still land", async () => {
    const me = make(300), foe = make(400);
    await on(foe, spell([{ type: "refuse_spell", duration: 8 }], { damage: 0 }), foe);
    foe.stats.health = 50;
    await on(foe, spell([], { damage: -10 }), foe);
    expect(foe.stats.health).toBe(60);
    expect(await on(me, spell([{ type: "stun", duration: 3 }], { damage: 20 }), foe)).toBeNull();
    expect(foe.stats.health).toBe(60);
    expect(foe.isStunned ?? false).toBe(false);
    await on(me, spell([], { damage: 20 }), foe);
    expect(foe.stats.health).toBe(40);
  });

  test("who would die is healed to a share of their health instead, the first time", async () => {
    const me = make(300), foe = make(400);
    await on(foe, spell([{ type: "saves", value: 30, duration: 12 }], { damage: 0 }), foe);
    await on(me, spell([], { damage: 500 }), foe);
    await pause(5);
    expect(deaths).toEqual([]);
    expect(foe.stats.health).toBe(30);
    await on(me, spell([], { damage: 500 }), foe);
    await pause(5);
    expect(deaths).toEqual([foe.id]);
  });

  test("a reduced chance to hit makes spells miss", async () => {
    const me = make(300), foe = make(400);
    mods.addModifier(me, "blind", { stat: "hit_chance", value: -60, seconds: 5 }, { icon: null, particles: null });
    expect(await on(me, spell([], { damage: 20 }), foe)).toBeNull();
    mods.addModifier(me, "blind", { stat: "hit_chance", value: -40, seconds: 5 }, { icon: null, particles: null });
    expect(await on(me, spell([], { damage: 20 }), foe)).not.toBeNull();
  });

  test("a creature that hits less often misses more", async () => {
    const { missesMore } = await import("../systems/creatures/engine");
    const me = make(300), c = creature(400);
    await hit(me, spell([{ type: "modifier", stat: "hit_chance", value: -30, duration: 4 }], { damage: 0 }), c);
    expect(missesMore(c, Date.now())).toBeCloseTo(30);
  });

  test("no root holds who cannot be rooted, and the ground does nothing to them", async () => {
    const me = make(300), foe = make(400);
    await on(me, spell([{ type: "modifier", stat: "no_move", value: 1, duration: 5 }], { damage: 0 }), foe);
    expect(modifierFlag(foe, "no_move")).toBe(true);
    await on(foe, spell([{ type: "modifier", stat: "no_root", value: 1, duration: 6 }, { type: "modifier", stat: "no_ground", value: 1, duration: 6 }], { damage: 0 }), foe);
    expect([modifierFlag(foe, "no_move"), modifierFlag(foe, "no_ground")]).toEqual([false, true]);
  });

  test("damage shared by a party is taken in equal parts", async () => {
    const [me, one, two] = [make(300), make(400), make(420)];
    party(one, two);
    const burden = spell([{ type: "share_damage", with: "party", value: 100, duration: 6 }], { damage: 0, name: "burden" });
    const released = await cast(one, burden);
    for (const p of [one, two]) await hits.hitPlayer(one, released, p, []);
    await on(me, spell([], { damage: 40 }), one);
    await pause(5);
    expect([one.stats.health, two.stats.health]).toEqual([80, 80]);
  });

  test("healing on the one it is shared from also reaches the party near them", async () => {
    const [me, one, two, far] = [make(300), make(400), make(450), make(1500)];
    party(me, one, two, far);
    for (const p of [me, one, two, far]) p.stats.health = 10;
    await on(me, spell([{ type: "shares_healing", value: 40, radius: 300, duration: 10 }], { damage: 0 }), one);
    await on(me, spell([], { damage: -50 }), one);
    await pause(5);
    expect([one, two, me, far].map((p) => p.stats.health)).toEqual([60, 30, 30, 10]);
  });

  test("an area shelters the party in it from enemies outside, not from those inside", async () => {
    const [me, friend, foe] = [make(300), make(420), make(900)];
    party(me, friend);
    hits.leaveArea(me, await cast(me, ground([{ type: "shelters", value: 20 }], { damage: 0 })), 400, 300, 150, 8);
    const taken = (from: any) => takeHit(friend, 50, { id: from.id, at: from.location.position } as any).damage;
    expect(taken(foe)).toBe(40);
    foe.location.position.x = 380;
    expect(taken(foe)).toBe(50);
    foe.location.position.x = 900;
    friend.location.position.x = 700;
    expect(taken(foe)).toBe(50);
  });

  test("a cloud strikes when its caster deals damage to who is under it, at most so often", async () => {
    const answers: any[] = [];
    aftermath.openDoors({ answer: (...a: any[]) => { answers.push(a.slice(0, 4)); } } as any);
    const me = make(300), foe = make(400);
    await on(me, spell([{ type: "strikes_with", cast: "bolt", value: 50, every: 1, duration: 8 }], { damage: 0 }), foe);
    await pause(5);
    aftermath.dealt(me.id, foe.id, 10, null, Date.now());
    aftermath.dealt(me.id, foe.id, 10, null, Date.now());
    aftermath.dealt(foe.id, me.id, 10, null, Date.now());
    aftermath.dealt(me.id, foe.id, 10, null, Date.now() + 1100);
    expect(answers).toEqual([[me.id, foe.id, "bolt", 0.5], [me.id, foe.id, "bolt", 0.5]]);
  });

  test("while only one spell can be cast the others are refused", async () => {
    const me = make(300);
    await cast(me, spell([{ type: "only_casts", spell: "bolt", duration: 6 }], { damage: 0 }));
    expect(hits.onlyCasts(me, "Bolt")).toBeNull();
    expect(hits.onlyCasts(me, "quake")).toContain("Bolt");
  });

  test("a line to an area hits who touches it again and again, and needs the area", async () => {
    const me = make(300), near = creature(450), off = creature(450, 500);
    const wire = ground([{ type: "tether", cast: "rod", width: 60, every: 1, duration: 6 }], { damage: 30, name: "wire" });
    expect(hits.worldRefusal(me, wire)).toContain("Rod");
    hits.leaveArea(me, await cast(me, ground([], { damage: 0, name: "rod" })), 600, 300, 100, 10);
    expect(hits.worldRefusal(me, wire)).toBeNull();
    hits.leaveArea(me, await cast(me, wire), 300, 300, 0, 0);
    const line = areas.getZonesOnMap("main").find((z: any) => z.tether);
    await hits.passZone(line);
    await hits.passZone(line);
    expect([lost(near), lost(off)]).toEqual([30, 0]);
    // (the line follows its caster)
    me.location.position.y = 700;
    await hits.passZone(line);
    expect(lost(off)).toBe(30);
    for (const [id, at] of line.wall.hit) line.wall.hit.set(id, at - 2000);
    await hits.passZone(line);
    expect(lost(off)).toBe(60);
  });

  test("an area blows up with all it echoed, and is gone", async () => {
    const me = make(300), c = creature(600);
    hits.leaveArea(me, await cast(me, ground([], { damage: 0, name: "rod" })), 600, 300, 100, 10);
    areas.getZonesOnMap("main")[0].echoed = 3;
    const boom = spell([{ type: "blows_up", cast: "rod", delay: 0, value: 10, most: 2 }], { aoe_radius: 150 });
    await hits.hitArea(me, await cast(me, boom), 300, 300, 150);
    await pause(20);
    expect(lost(c)).toBe(120);
    expect(areas.getZonesOnMap("main")).toHaveLength(0);
  });

  test("a spell hits those on its way to the target", async () => {
    const me = make(300), c = creature(600), between = creature(450, 320), behind = creature(700), beside = creature(450, 450);
    await hit(me, spell([{ type: "pierces", value: 50, width: 80 }]), c);
    expect([c, between, behind, beside].map(lost)).toEqual([100, 50, 0, 0]);
  });

  test("a spell of a talent lands in the caster's area of another spell too", async () => {
    const me = withRules(300, [{ type: "spell_at_area", spell: "tempest", at: "rod", value: 50 }]);
    const far = creature(900);
    hits.leaveArea(me, await cast(me, ground([], { damage: 0, name: "rod" })), 900, 300, 100, 10);
    await hits.echoCast(me, await cast(me, spell([], { name: "tempest" })));
    expect(lost(far)).toBe(50);
  });

  test("an area is moved while its cooldown runs, for who has the talent", async () => {
    const rod = ground([], { damage: 0, name: "rod" });
    const lay = async (me: any) => hits.leaveArea(me, await cast(me, rod), 600, 300, 100, 10);
    const plain = make(300, { spellCooldowns: { 5: performance.now() + 9000 } });
    await lay(plain);
    expect(wayback.canMoveArea(plain, rod, 5)).toBe(false);
    areas.clearZonesForMap("main");
    const me = withRules(300, [{ type: "spell_moves", spell: "rod" }], { spellCooldowns: { 5: performance.now() + 9000 } });
    expect(wayback.canMoveArea(me, rod, 5)).toBe(false);
    await lay(me);
    expect(wayback.canMoveArea(me, rod, 5)).toBe(true);
    wayback.moveArea(me, rod, { x: 800, y: 350 });
    expect(areas.getZonesOnMap("main").map((z: any) => z.position)).toEqual([{ x: 800, y: 350 }]);
  });

  test("a slow that adds up grows with each strike, up to its most", async () => {
    const me = make(300), c = creature(400), foe = make(420);
    const s = spell([{ type: "slow", value: 10, duration: 3, most: 25 }], { damage: 0 });
    for (let i = 0; i < 4; i++) await hit(me, s, c);
    expect(slowMultiplier(c.auras, Date.now())).toBeCloseTo(0.75);
    const { getSlowMultiplier } = await import("../systems/spelleffects") as any;
    for (let i = 0; i < 4; i++) await on(me, s, foe);
    if (getSlowMultiplier) expect(getSlowMultiplier(foe)).toBeCloseTo(0.75);
  });

  test("what the damage stored comes back to all near when its time is over", async () => {
    const bursts: any[] = [];
    aftermath.openDoors({ burst: (...a: any[]) => { bursts.push([a[0], a[2], a[3]]); } } as any);
    const me = make(300), foe = make(400);
    me.stats.health = me.stats.total_max_health = 1000;
    await on(me, spell([{ type: "stores_damage", value: 100, radius: 200, most: 10, duration: 0.2 }], { damage: 0 }), me);
    takeHit(me, 70, { id: foe.id } as any);
    takeHit(me, 60, { id: foe.id } as any);
    for (let i = 0; i < 40 && !bursts.length; i++) await pause(50);
    expect(bursts).toEqual([[me.id, 100, 200]]);
  });

  test("a solid stops a step and a sight line, and is gone with its area", async () => {
    const { stoneBlocksStep } = await import("../systems/stoneblock");
    const me = make(300);
    hits.leaveArea(me, await cast(me, ground([{ type: "solid", width: 96 }], { damage: 0 })), 500, 300, 48, 8);
    const across = [{ x: 400, y: 284 }, { x: 600, y: 284 }] as const;
    expect(solids.solidBetween("main", null, ...across)).toBe(true);
    expect(solids.solidBetween("main", null, { x: 400, y: 400 }, { x: 600, y: 400 })).toBe(false);
    expect(stoneBlocksStep(solids.solidsFor("main.json", null), { x: 420, y: 284 }, { x: 470, y: 284 })).toBe(true);
    areas.clearZonesForMap("main");
    expect(solids.solidsFor("main", null)).toEqual([]);
  });

  test("creatures walk around a solid, but one standing in it is not held", () => {
    const grid = new NavGrid(20, 20, T, T, new Uint8Array(400));
    const tiles = grid.raise({ x: 320, y: 320 }, 96, 48);
    expect(tiles.length).toBeGreaterThan(0);
    expect(grid.isWalkable(320, 300)).toBe(false);
    expect(grid.canTraverse({ x: 200, y: 300 }, { x: 440, y: 300 })).toBe(false);
    grid.lower(tiles);
    expect(grid.canTraverse({ x: 200, y: 300 }, { x: 440, y: 300 })).toBe(true);
    grid.raise({ x: 320, y: 320 }, 96, 48, [{ x: 320, y: 300 }]);
    expect(grid.isWalkable(320, 300)).toBe(true);
  });

  test("a full resource changes a stat until it is spent", async () => {
    const { gainResource, spendResource } = await import("../systems/resources");
    await import("../systems/spellextras");
    const me = withRules(300, [{ type: "full_resource", stat: "move_speed", value: 10 }]);
    gainResource(me, 2);
    expect(modifierFactor(me, "move_speed")).toBe(1);
    gainResource(me, 1);
    expect(modifierFactor(me, "move_speed")).toBeCloseTo(1.1);
    spendResource(me);
    expect(modifierFactor(me, "move_speed")).toBe(1);
  });

  test("the next heal can be cast while walking after a spell that makes it so, and the client is told what to wait for", async () => {
    const then = await import("../socket/spellthen");
    const me = withRules(300, [{ type: "spell_then", spell: "leap", on: "cast", chance: 100, does: "walk", duration: 10 }]);
    const mend = spell([], { name: "mend", damage: -20, cast_time: 2, can_move: 0 }), smite = spell([], { name: "smite", cast_time: 2, can_move: 0 });
    expect(asCastBy(me, "mend", mend)).toMatchObject({ can_move: 0, walk_during: ["leap"] });
    then.followed(me, "leap", "cast");
    expect(asCastBy(me, "mend", mend).can_move).toBe(1);
    expect(asCastBy(me, "smite", smite).can_move).toBe(0);
  });

  test("a spell costs less while another one makes it cheaper", async () => {
    const me = make(300), bolt = spell([], { name: "bolt", mana: 8 });
    addReadied(me, "surge", { spell: "bolt", gives: "cost", value: 50, radius: 0, alone: 0, targetId: null, left: null, seconds: 6 }, { icon: null, particles: null });
    expect([asCastBy(me, "bolt", bolt).mana, asCastBy(me, "quake", spell([], { mana: 8 })).mana]).toEqual([4, 8]);
  });

  test("something follows only when a spell hit enough at once", async () => {
    const { resourceValue } = await import("../systems/resources");
    const me = withRules(300, [{ type: "spell_then", spell: "arc", on: "several", least: 3, chance: 100, does: "resource", value: 1 }]);
    const arc = spell([{ type: "chain", count: 4, radius: 200, value: 10 }], { name: "arc" });
    const [a, b] = [creature(400), creature(450)];
    await hit(me, arc, a);
    expect(resourceValue(me)).toBe(0);
    creature(500);
    await hit(me, arc, b);
    expect(resourceValue(me)).toBe(1);
  });

  test("the target of a spell gets another one, and a heal over time that ran out goes to who is hurt most", async () => {
    const then = await import("../socket/spellthen");
    const answers: any[] = [];
    const doors = aftermath.openDoors({ land: (who: string, rule: any, share: number, about: any) => { answers.push([who, about.target, rule.cast, share]); } } as any);
    const me = withRules(300, [
      { type: "spell_then", spell: "hush", on: "interrupts", chance: 100, does: "strikes", cast: "smite", value: 100 },
      { type: "spell_then", spell: "renew", on: "expires", chance: 100, does: "passes", value: 100, radius: 400 },
    ]);
    then.followed(me, "hush", "interrupts", undefined, undefined, { target: "c:9" });
    expect(answers).toEqual([[me.id, "c:9", "smite", 1]]);
    aftermath.openDoors(doors);
    const [one, two, three] = [make(350), make(400), make(420)];
    party(me, one, two, three);
    const { default: spatialGrid } = await import("../services/spatialgrid");
    for (const p of [me, one, two, three]) spatialGrid.addPlayer(p.id, p.location.position.x, 300, "main");
    one.stats.health = 50; two.stats.health = 30; three.stats.health = 60;
    const over: any = { id: "renew", spell: "renew", casterId: me.id, damagePerTick: -5, interval: 2, duration: 12, stacks: 1, maxStacks: 1, nextTickAt: 0, expiresAt: 0 };
    then.followed(me, "renew", "expires", undefined, undefined, { target: one.id, over });
    const { getPlayerDots } = await import("../systems/dots");
    const renews = (p: any) => (getPlayerDots(p.id) ?? []).filter((d) => d.id === "renew");
    expect([one, two, three].map((p) => renews(p).length)).toEqual([0, 1, 0]);
    then.followed(me, "renew", "expires", undefined, undefined, { target: two.id, over: renews(two)[0]! });
    expect(renews(three)).toHaveLength(0);
  });

  test("bonuses while the caster is hurt, for a target in their area, and by enemies close", async () => {
    const { stateFactor, whenPercent } = await import("../systems/spellpower");
    const { stateOfPlayer, forgetCount } = await import("../systems/targetstate");
    const me = withRules(300, [
      { type: "spell_when", spell: "light", gives: "power", when: "own_low", threshold: 50, value: 15 }, { type: "spell_when", spell: "light", gives: "power", when: "my_area", of: "floor", value: 8 },
      { type: "stat_each", stat: "damage_taken", each: "close", near: 150, value: -5, most: 2 },
    ]);
    const friend = make(400), light = spell([], { name: "light", damage: -20 });
    const factor = () => stateFactor(me, light, stateOfPlayer(friend, me.id));
    expect(factor()).toBeCloseTo(1);
    hits.leaveArea(me, await cast(me, ground([], { damage: 0, name: "floor" })), 400, 300, 100, 8);
    expect(factor()).toBeCloseTo(1.08);
    // (the count reads the world's own registry)
    const { default: real } = await import("../systems/creatures/registry");
    for (const c of real.queryRadius("main", 300, 300, 400)) real.remove(c.id);
    const all = [320, 340, 360, 900].map((x) => creature(x));
    forgetCount(me.id);
    expect(whenPercent(me, "damage_taken")).toBeCloseTo(0);
    for (const c of all) real.add(c);
    forgetCount(me.id);
    expect(whenPercent(me, "damage_taken")).toBe(-10);
    for (const c of all) real.remove(c.id);
  });
});

describe("rules several classes share", () => {
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: [], resource: { name: "Flesh", max: 5, ooc_decay: 0, start: 0 }, talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const settled = () => Bun.sleep(5);

  test("a helper spell has the rank that fits what the caster knows, and one they could learn stays unknown", async () => {
    const { helperRank, heldSpell } = await import("../systems/helperspells");
    const ranks = (name: string, from: number) => [0, 1, 2].map((i) => ({ id: from + i, name: name + "_".repeat(i), replaces: i ? name + "_".repeat(i - 1) : null, damage: i + 1, effects: [] }));
    const list = [...ranks("claw", 901), ...ranks("rot", 911), { id: 921, name: "leap", effects: [] }] as any[];
    expect(helperRank(list, list[3], { claw: { id: 901 } }).damage).toBe(1);
    expect(helperRank(list, list[3], { claw: { id: 902 }, leap: { id: 921 } }).damage).toBe(2);
    expect(helperRank(list, list[3], { claw: { id: 903 } }).damage).toBe(3);
    expect(helperRank(list, list[4], { claw: { id: 903 } }).damage).toBe(2);
    await assetCache.set("spells", list as any);
    const was = subclasses.list;
    subclasses.list = async () => [{ spells: [{ spell: "claw", level: 1 }], talents: { nodes: [{ options: [{ spells: [{ spell: "leap", level: 1 }] }] }] } }] as any;
    const me = make(300, { learnedSpells: { claw: { id: 903 } } });
    expect((await heldSpell(me, "rot"))).toMatchObject({ name: "rot", damage: 3 });
    expect(await heldSpell(me, "leap")).toBeNull();
    subclasses.list = was;
  });

  test("another spell lands on those near the target, on the party or on the caster", async () => {
    const strikes = (cast: string, to: string, more: any = {}) => ({ type: "spell_then", spell: "gnaw", on: "hit", chance: 100, does: "strikes", cast, to, radius: 100, value: 100, ...more });
    await assetCache.set("spells", [{ id: 71, name: "rot", damage: 40, effects: [] }, { id: 72, name: "mend", damage: -30, effects: [] }] as any);
    const [c, near, other, far] = [creature(400), creature(450), creature(480), creature(700)];
    await hit(withRules(300, [strikes("rot", "around", { count: 1 })]), spell([], { name: "gnaw" }), c);
    await settled();
    expect([lost(c), lost(near), lost(other), lost(far)]).toEqual([100, 40, 0, 0]);
    const me = withRules(300, [strikes("mend", "party", { radius: 200 })]), friend = make(350);
    me.party = friend.party = [me.username, friend.username];
    me.stats.health = friend.stats.health = 50;
    await hit(me, spell([], { name: "gnaw" }), c);
    await settled();
    expect([me.stats.health, friend.stats.health]).toEqual([80, 80]);
  });

  test("something follows a kill, a spell that is over, and a cast that used enough of the resource", async () => {
    const { followed } = await import("../socket/spellthen");
    const { endModifier, modifiersOf } = await import("../systems/modifiers");
    const { giveModifier } = await import("../systems/modifiereffects");
    const { gainResource, resourceValue } = await import("../systems/resources");
    const stat = (on: string, value: number, more: any = {}) => ({ type: "spell_then", spell: "gnaw", on, chance: 100, does: "stat", stat: "damage_dealt", value, duration: 5, ...more });
    let me = withRules(300, [stat("kill", 10, { most: 2 })]);
    for (let i = 0; i < 3; i++) await hit(me, spell([], { name: "gnaw" }), creature(400, 300, { health: 50 }));
    await settled();
    expect(modifierFactor(me, "damage_dealt")).toBeCloseTo(1.2);
    me = withRules(300, [stat("ends", 10)]);
    await giveModifier(me, spell([], { name: "gnaw" }), { stat: "armor", value: 5, duration: 5 });
    endModifier(me, modifiersOf(me)[0]!.id);
    await settled();
    expect(modifierFactor(me, "damage_dealt")).toBeCloseTo(1.1);
    me = withRules(300, [stat("cast", 10, { used: 5 })]);
    gainResource(me, 4);
    await cast(me, spell([{ type: "spend_resource", value: 1 }], { name: "gnaw" }));
    expect(resourceValue(me)).toBe(0);
    expect(modifierFactor(me, "damage_dealt")).toBeCloseTo(1);
    gainResource(me, 5);
    await cast(me, spell([{ type: "spend_resource", value: 1 }], { name: "gnaw" }));
    await settled();
    expect(modifierFactor(me, "damage_dealt")).toBeCloseTo(1.1);
    followed(me, "gnaw", "ends");
  });

  test("a talent adds to a stat the spell changes, fills the resource only when it should, and a split hit is shared", async () => {
    const { resourceValue } = await import("../systems/resources");
    const { crowdFactor } = await import("../systems/spellpower");
    const me = withRules(300, [{ type: "adds_modifier", spell: "leave", stat: "damage_taken", value: -12, duration: 8, who: "caster" }, { type: "adds_gain_resource", spell: "gnaw", value: 1, when: "low_health", threshold: 35 }]);
    const leave = asCastBy(me, "leave", spell([{ type: "modifier", stat: "damage_taken", value: -40, duration: 8, who: "caster" }], { name: "leave", damage: 0 }));
    expect(leave.effects!.filter((e: any) => e.type === "modifier")).toEqual([{ type: "modifier", stat: "damage_taken", value: -52, duration: 8, who: "caster" }]);
    const gnaw = () => asCastBy(me, "gnaw", spell([], { name: "gnaw" }));
    await hits.releaseCast(me, gnaw(), { creature: creature(400) });
    expect(resourceValue(me)).toBe(0);
    await hits.releaseCast(me, gnaw(), { creature: creature(400, 300, { health: 300 }) });
    expect(resourceValue(me)).toBe(1);
    expect(crowdFactor(spell([{ type: "crowd", how: "split" }]), 4, true, false)).toBe(0.25);
  });

  test("who cannot be attacked is hit by nothing, and critical hits can hurt less", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const me = make(300), other = make(400);
    await giveModifier(other, spell([]), { stat: "no_target", value: 0, duration: 5 });
    expect((await hits.playersReached(me, 400, 300, 50, false)).length).toBe(0);
    const tough = make(500);
    await giveModifier(tough, spell([]), { stat: "crit_taken", value: -50, duration: 5 });
    expect(takeHit(tough, 100, { id: "x", crit: true }).damage).toBe(50);
    expect(takeHit(tough, 100, { id: "x" }).damage).toBe(100);
  });
});

describe("reaper effects", () => {
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: [], resource: { name: "Souls", max: 5, ooc_decay: 0, start: 0 }, talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const settled = () => Bun.sleep(5);
  const pass = (seconds: number) => { for (let i = 1; i <= seconds; i++) aftermath.passTime(Date.now() + i * 1000); };
  const ground = (effects: any[], over: any = {}) => spell(effects, { ground_duration: 8, aoe_radius: 100, ...over });
  const known = (...list: any[]) => assetCache.set("spells", list.map((s, i) => ({ id: 80 + i, damage: 100, effects: [], ...s })) as any);

  test("a spell strikes later, wherever its target is then", async () => {
    await known({ name: "visit", damage: 50, effects: [{ type: "condition", state: "low_health", threshold: 35, value: 100 }] });
    const me = make(300), c = creature(400), weak = creature(420, 300, { health: 300 });
    const marks = spell([{ type: "later", cast: "visit", value: 200, duration: 6, behind: true }], { damage: 0 });
    await hit(me, marks, c);
    await hit(me, marks, weak);
    pass(5);
    await settled();
    expect(lost(c)).toBe(0);
    pass(7);
    await settled();
    expect([lost(c), lost(weak) - 700]).toEqual([100, 200]);
  });

  test("creatures run from the caster for a time, whatever their health, and those that cannot be stunned do not", async () => {
    const me = make(300), c = creature(400);
    const scares = spell([{ type: "flee", duration: 2, value: 100 }], { damage: 0 });
    await hit(me, scares, c);
    expect(c.state).toBe("fleeing");
    expect(c.move?.path.at(-1).x).toBeGreaterThan(400);
    flags = CreatureFlags.IMMUNE_STUN;
    const boss = creature(420);
    await hit(me, scares, boss);
    expect(boss.state).toBe("combat");
    expect(spellHasHostileEffects(spell([{ type: "flee" }], { damage: 0 }))).toBe(true);
  });

  test("a cast reduces the cooldown of other spells, and a readied spell reaches farther", async () => {
    await known({ name: "blink" });
    const me = make(300, { spellCooldowns: { 80: performance.now() + 20_000 } });
    await cast(me, spell([{ type: "sooner", cast: "blink", value: 8 }]));
    expect((me.spellCooldowns[80] - performance.now()) / 1000).toBeCloseTo(12, 0);
    await cast(me, spell([{ type: "ready_spell", cast: "swing", gives: "range", value: 50, count: 0, duration: 10 }]));
    expect(asCastBy(me, "swing", spell([], { name: "swing", range: 160, aoe_radius: 160 }))).toMatchObject({ range: 240, aoe_radius: 240 });
    expect(asCastBy(me, "other", spell([], { name: "other", range: 160 }))).toMatchObject({ range: 160 });
  });

  test("damage grows with the harmful effects on the target, up to a number of them", async () => {
    const me = make(300), c = creature(400);
    const audit = spell([{ type: "condition", state: "each_harm", value: 15, most: 2 }]);
    await hit(me, audit, c);
    expect(lost(c)).toBe(100);
    for (const name of ["one", "two", "three"]) await hit(me, spell([{ type: "slow", value: 10, duration: 9 }], { name, damage: 0 }), c);
    await hit(me, audit, c);
    expect(lost(c)).toBe(230);
    const { stateOfPlayer } = await import("../systems/targetstate");
    const { giveModifier } = await import("../systems/modifiereffects");
    const other = make(400);
    await giveModifier(other, spell([], { name: "frail" }), { stat: "damage_taken", value: 10, duration: 9 });
    await giveModifier(other, spell([], { name: "quick" }), { stat: "move_speed", value: 10, duration: 9 });
    expect(stateOfPlayer(other, me.id).harms!()).toBe(1);
  });

  test("a part of the damage put off never comes, and a stat waits for the rest of it", async () => {
    const { whenPercent } = await import("../systems/spellpower");
    const { applySpellEffects } = await import("../systems/spelleffects");
    const me = withRules(300, [{ type: "spell_number", spell: "loan", number: "gone", value: 20 }, { type: "stat_when", stat: "damage_dealt", when: "delayed", value: 8 }]);
    me.stats.health = me.stats.total_max_health = 1000;
    const loan = asCastBy(me, "loan", spell([{ type: "delay_damage", value: 50, over: 10, duration: 5 }], { name: "loan", damage: 0 }));
    expect(effectOf(loan, "delay_damage")).toMatchObject({ gone: 20 });
    await applySpellEffects(loan, me, me, () => {}, () => {});
    expect(whenPercent(me, "damage_dealt")).toBe(0);
    expect(takeHit(me, 200, { id: "c:1" }).toHealth).toBe(100);
    expect(whenPercent(me, "damage_dealt")).toBe(8);
  });

  test("critical chance against a target under another spell, and answers only to attackers under one", async () => {
    const { critChanceOn } = await import("../systems/spellpower");
    const me = withRules(300, [
      { type: "spell_when", spell: "bolt", gives: "crit", when: "my_spell", of: "haunt", value: 12 },
      { type: "when_struck", under: "haunt", does: "cast", cast: "thin", value: 100, every: 0 },
    ]);
    const c = creature(400), bolt = spell([], { name: "bolt" });
    const now = () => critChanceOn(me, bolt, stateOfCreature(c, me.id));
    const answers: any[] = [];
    const doors = aftermath.openDoors({ answer: (...a: any[]) => { answers.push(a[1]); } } as any);
    expect(now()).toBe(0);
    takeHit(me, 1, { id: `c:${c.id}` });
    await settled();
    expect(answers).toEqual([]);
    aftermath.openDoors(doors);
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 14, interval: 2 }], { name: "haunt", damage: 0 }), c);
    expect(now()).toBe(12);
    const again = aftermath.openDoors({ answer: (...a: any[]) => { answers.push(a[1]); } } as any);
    takeHit(me, 1, { id: `c:${c.id}` });
    await settled();
    expect(answers).toEqual([`c:${c.id}`]);
    aftermath.openDoors(again);
  });

  test("the resource is given for each used, up to a limit for a cast, and is gone when a spell is over", async () => {
    const { followed } = await import("../socket/spellthen");
    const { gainResource, resourceValue } = await import("../systems/resources");
    const me = withRules(300, [
      { type: "spell_then", spell: "dash", on: "hit", chance: 100, does: "resource", value: 1, most: 3 },
      { type: "spell_then", spell: "swarm", on: "cast", chance: 100, does: "cooldown", cast: "leave", value: 2, each: true },
      { type: "spell_then", spell: "paid", on: "ends", chance: 100, does: "empties" },
    ]);
    const gave = new Map();
    for (let i = 0; i < 5; i++) followed(me, "dash", "hit", undefined, gave);
    expect(resourceValue(me)).toBe(3);
    await known({ name: "leave" });
    me.spellCooldowns = { 80: performance.now() + 20_000 };
    await cast(me, spell([{ type: "spend_resource", value: 1 }], { name: "swarm" }));
    await settled();
    expect((me.spellCooldowns[80] - performance.now()) / 1000).toBeCloseTo(14, 0);
    gainResource(me, 5);
    followed(me, "paid", "ends");
    expect(resourceValue(me)).toBe(0);
  });

  test("a death makes a spell on the character last longer", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { modifiersOf } = await import("../systems/modifiers");
    const me = withRules(300, []);
    await giveModifier(me, spell([], { name: "moon" }), { stat: "armor", value: 5, duration: 5 });
    const before = modifiersOf(me)[0]!.expiresAt;
    aftermath.lastLonger(me, "moon", 2);
    expect(modifiersOf(me)[0]!.expiresAt - before).toBe(2000);
  });

  test("a step hits those it passes, from where the caster stood", async () => {
    const me = make(300);
    const released = await cast(me, spell([{ type: "step", value: 300, passes: true }, { type: "line", value: 120 }]));
    expect(released.at).toEqual({ x: 300, y: 300 });
  });

  test("an area holds the resource its caster gathers in it, until they touch it", async () => {
    const { processZoneTicks, getZonesOnMap } = await import("../systems/groundaoe");
    const { resourceValue } = await import("../systems/resources");
    const me = withRules(300, []), c = creature(700), far = creature(1000);
    hits.leaveArea(me, await cast(me, ground([{ type: "collects", value: 3, near: 48 }], { damage: 0, name: "lantern" })), 700, 300, 150, 12);
    for (let i = 0; i < 5; i++) aftermath.dealt(me.id, `c:${c.id}`, 10);
    aftermath.dealt(me.id, `c:${far.id}`, 10);
    const zone = () => getZonesOnMap("main").find((z) => z.spellName === "lantern");
    expect(zone()?.collects?.held).toBe(3);
    await processZoneTicks();
    expect(resourceValue(me)).toBe(0);
    me.location.position.x = 690;
    await processZoneTicks();
    expect(resourceValue(me)).toBe(3);
    expect(zone()).toBeUndefined();
  });

  test("a river lies away from its caster and carries along it", async () => {
    const { getZonesOnMap, inZone } = await import("../systems/groundaoe");
    const me = make(300);
    hits.leaveArea(me, await cast(me, ground([{ type: "river", value: 500, pushes: 60 }], { name: "river" })), 700, 300, 60, 8);
    const zone = getZonesOnMap("main").find((z) => z.spellName === "river")!;
    expect([460, 700, 940].map((x) => inZone(zone, { x, y: 300 }))).toEqual([true, true, true]);
    expect(inZone(zone, { x: 700, y: 400 })).toBe(false);
    const push = zone.effects!.find((e) => e.type === "push");
    expect(push).toMatchObject({ value: 60, from: "target" });
    expect(push.at.x).toBeLessThan(-90_000);
  });

  test("a spell also lands around the minions another called, and a stat changes near a hurt enemy", async () => {
    minions.setMinionWorld({
      combat: system, sync: { onSpawn: () => {}, onDespawn: () => {} } as any, grid: () => undefined, despawn: () => {},
      templateNamed: () => normalizeTemplate({ id: 1, name: "Bones" }), template: () => normalizeTemplate({ id: 1, name: "Bones" }),
    });
    const me = withRules(300, [{ type: "spell_at_area", spell: "choir", at: "twin", value: 40 }, { type: "hurt_near", stat: "move_speed", value: 12, threshold: 35, radius: 300 }]);
    const calls = { type: "minion", creature: "Bones", cast: "choir", value: 10, health: 40, count: 1, most: 1, duration: 10, stays: true };
    await minions.raise(me, spell([calls], { name: "twin" }), calls);
    const c = creature(350), choir = spell([], { name: "choir", aoe_radius: 120 });
    await hits.echoCast(me, await cast(me, choir));
    await settled();
    expect(lost(c)).toBe(40);
    const { lookNear } = await import("../socket/hurtnear");
    await lookNear(me);
    expect(modifierFactor(me, "move_speed")).toBeCloseTo(1);
    c.health = 300;
    await lookNear(me);
    expect(modifierFactor(me, "move_speed")).toBeCloseTo(1.12);
    minions.dismissAll(me.id);
  });

  test("creatures near attack one that lures, and a body left behind takes its owner's damage and gets them back", async () => {
    const everyone = (await import("../systems/creatures/registry")).default;
    const { giveModifier } = await import("../systems/modifiereffects");
    minions.setMinionWorld({
      combat: system, sync: { onSpawn: () => {}, onDespawn: () => {} } as any, grid: () => undefined, despawn: () => {},
      templateNamed: () => normalizeTemplate({ id: 1, name: "Bones" }), template: () => normalizeTemplate({ id: 1, name: "Bones" }),
    });
    const me = make(300), foe = creature(350), idle = creature(360, 300, { state: "idle" });
    everyone.add(foe); everyone.add(idle);
    const leaves = { type: "minion", creature: "Bones", cast: "", value: 1, health: 100, count: 1, most: 1, duration: 8, lures: 200, body: true };
    const out = spell([leaves], { name: "out" });
    await giveModifier(me, out, { stat: "no_damage", value: 0, duration: 8 });
    const [body] = await minions.raise(me, out, leaves);
    expect(foe.combat.threat.victimId).toBe(`c:${body!.id}`.replace("c:", foe.combat.threat.victimId!.slice(0, foe.combat.threat.victimId!.lastIndexOf(":") + 1)));
    expect(idle.combat.threat.size).toBe(0);
    expect(takeHit(me, 30, { id: "x" }).damage).toBe(0);
    minions.bodyHurt(body!, `c:${foe.id}`, 30);
    await settled();
    expect(me.stats.health).toBe(70);
    me.location.position.x = 900;
    minions.dismiss(body!);
    await settled();
    expect(me.location.position.x).toBe(300);
    expect(modifierFlag(me, "no_damage")).toBe(false);
    everyone.remove(foe.id); everyone.remove(idle.id);
  });
});

describe("demon effects", () => {
  beforeEach(() => { aftermath.openDoors(doors); });
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: rules, resource: { name: "Rage", max: 5, decaySeconds: 0 }, spells: [], talents: talentTree.parseTree({ gates: [], nodes: [] }) };
    return make(x, over);
  };
  const settled = () => Bun.sleep(5);
  const on = async (from: any, s: any, to: any) => hits.hitPlayer(from, await cast(from, s), to, []);
  const struck = async (who: any, amount: number, by: any, more: any = {}) => {
    const taken = takeHit(who, amount, { id: typeof by === "object" && by.templateId ? `creature:${by.id}` : String(by.id ?? by), ...more });
    who.stats.health -= taken.toHealth;
    await settled();
    return taken;
  };
  const chains = (over: any = {}) => spell([{ type: "link", value: 15, duration: 10 }], { name: "chains", damage: 0, ...over });

  test("linked enemies are bound: a share of the damage to one goes to the others", async () => {
    const me = make(300), [a, b, free] = [creature(400), creature(420), creature(440)];
    for (const c of [a, b]) await hit(me, chains(), c);
    aftermath.dealt(me.id, `c:${a.id}`, 100);
    expect(lost(b)).toBe(0);
    await on(me, spell([{ type: "binds", value: 20, duration: 6 }], { damage: 0 }), me);
    aftermath.dealt(me.id, `c:${a.id}`, 100);
    expect([lost(a), lost(b), lost(free)]).toEqual([0, 20, 0]);
  });

  test("whoever strikes takes as much, a player less of it", async () => {
    const me = make(300, { stats: { ...make(0).stats, health: 900, total_max_health: 1000 } }), foe = make(400), c = creature(420);
    await on(me, spell([{ type: "mirrors", value: 100, players: 30, duration: 6 }], { damage: 0 }), me);
    await struck(me, 50, c);
    await struck(me, 50, foe);
    expect(lost(c)).toBe(50);
    expect(foe.stats.health).toBe(85);
  });

  test("harmful effects go to the caster, who is healed for each", async () => {
    const { modifiersOf } = await import("../systems/modifiers");
    const me = make(300, { stats: { ...make(0).stats, health: 50 } }), friend = make(320), foe = make(500);
    await on(foe, spell([{ type: "modifier", stat: "armor", value: -20, duration: 8 }, { type: "damage_over_time", value: 10, duration: 8, interval: 2 }], { name: "curse", damage: 0 }), friend);
    await on(me, spell([{ type: "takes_over", value: 5 }], { damage: 0 }), friend);
    expect([modifiersOf(friend).length, dotsBy(friend, foe.id).length]).toEqual([0, 0]);
    expect([modifiersOf(me).length, dotsBy(me, foe.id).length]).toEqual([1, 1]);
    expect(me.stats.health).toBe(60);
  });

  test("damage over time does not run out while its caster stays near", async () => {
    const me = make(300), c = creature(400), now = Date.now();
    aftermath.passTime(now - 5000);
    await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 1, interval: 1 }], { name: "cuts", damage: 0 }), c);
    await hit(me, spell([{ type: "keeps_dots", radius: 300, duration: 12 }], { damage: 0 }), c);
    aftermath.passTime(now + 900);
    expect(c.auras.dots[0].expiresAt).toBeGreaterThan(now + 2000);
    c.auras.dots[0].expiresAt = now + 1500;
    me.location.position.x = 2000;
    aftermath.passTime(now + 2000);
    expect(c.auras.dots[0].expiresAt).toBe(now + 1500);
  });

  test("a spell is kept going while its caster deals damage, who takes more each second", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { carriedBy, leftOf } = await import("../systems/modifiers");
    const me = make(300);
    await giveModifier(me, spell([], { name: "unleash" }), { stat: "damage_dealt", value: 20, duration: 1 });
    await on(me, spell([{ type: "keeps_going", spell: "unleash", value: 2, duration: 12 }], { damage: 0 }), me);
    aftermath.dealt(me.id, "c:1", 10);
    expect(leftOf(me, "unleash")).toBeGreaterThan(2000);
    expect(modifierFactor(me, "damage_dealt", Date.now() + 2000)).toBeCloseTo(1.2);
    carriedBy(me, "keeps_going")[0]!.carried.more.since -= 5000;
    expect(takeHit(me, 50, { id: "c:1" }).damage).toBe(55);
  });

  test("an enemy is thrown to the spot, one that cannot be moved is hit where it stands", async () => {
    const me = make(300), c = creature(360), far = creature(600);
    const hurl = (over: any = {}) => spell([{ type: "hurls", radius: 150 }], { aoe_radius: 60, ...over });
    thrown.length = 0;
    expect(hits.worldRefusal(me, hurl())).toBeNull();
    await hits.releaseCast(me, hurl(), undefined, { x: 500, y: 300 });
    expect(thrown).toEqual([[c.id, 500]]);
    expect(lost(c)).toBe(0);
    throws = false;
    me.location.position.x = 400;
    await hits.releaseCast(me, hurl(), undefined, { x: 600, y: 300 });
    throws = true;
    expect([lost(c), lost(far)]).toEqual([100, 0]);
    me.location.position.x = 1200;
    expect(hits.worldRefusal(me, hurl())).toContain("no enemy");
  });

  test("less damage the lower the health, and what is given back counts as the spell it is of", async () => {
    const me = make(300), c = creature(400);
    await on(me, spell([{ type: "modifier", stat: "hurt_low", value: 50, duration: 10 }], { damage: 0 }), me);
    expect(takeHit(me, 40, { id: "x" }).damage).toBe(40);
    me.stats.health = 50;
    expect(takeHit(me, 40, { id: "x" }).damage).toBe(30);
    await assetCache.set("spells", [chains({ id: 81 })]);
    await on(me, spell([{ type: "struck", cast: "chains", value: 100, every: 0, duration: 10 }], { damage: 0 }), me);
    await struck(me, 5, c);
    expect(stateOfCreature(c, me.id).under?.("chains")).toBe(true);
  });

  test("only what own damage heals is shared, with the nearest one", async () => {
    const { healPlayer } = await import("../systems/hits");
    const me = make(300, { stats: { ...make(0).stats, health: 10 } }), near = make(340), hurt = make(500);
    me.party = near.party = hurt.party = [me.username, near.username, hurt.username];
    near.stats.health = 60;
    hurt.stats.health = 10;
    await on(me, spell([{ type: "shares_healing", value: 50, radius: 600, count: 1, drained: true, duration: 8 }], { damage: 0 }), me);
    healPlayer(me, 20, me, "feast");
    await settled();
    expect(near.stats.health).toBe(60);
    healPlayer(me, 20, me, "damage_leech");
    await settled();
    expect([near.stats.health, hurt.stats.health]).toEqual([70, 10]);
  });

  test("a link moves when its enemy dies, passes on more when it is the only one, and weakens blows on others", async () => {
    const me = withRules(300, [{ type: "link_moves", radius: 300 }, { type: "link_alone", value: 100 }, { type: "link_weakens", value: 10 }], { stats: { ...make(0).stats, health: 900, total_max_health: 1000 } });
    const [a, b] = [creature(400), creature(420)], friend = make(340);
    await hit(me, chains(), a);
    await struck(me, 100, "x");
    expect(lost(a)).toBe(30);
    expect(takeHit(friend, 50, { id: `creature:${a.id}` }).damage).toBe(45);
    expect(takeHit(me, 50, { id: `creature:${a.id}` }).damage).toBe(50);
    await settled();
    aftermath.linksMove(`c:${a.id}`, a);
    aftermath.letGoOf(`c:${a.id}`);
    await settled();
    expect(takeHit(friend, 50, { id: `creature:${b.id}` }).damage).toBe(45);
  });

  test("a bad hit gives a stat for a time, and low health a heal once in a while", async () => {
    const me = withRules(300, [
      { type: "when_hurt", when: "big", threshold: 20, does: "stat", stat: "damage_taken", value: -10, duration: 4 }, { type: "when_hurt", when: "falls", threshold: 50, does: "heal", value: 5, every: 20 },
    ]);
    await struck(me, 20, "x");
    expect(modifierFactor(me, "damage_taken")).toBe(1);
    await struck(me, 25, "x");
    expect(modifierFactor(me, "damage_taken")).toBeCloseTo(0.9);
    expect(me.stats.health).toBe(55);
    await struck(me, 20, "x");
    expect(me.stats.health).toBe(42);
    me.stats.health = 55;
    await struck(me, 10, "x");
    expect(me.stats.health).toBe(46);
  });

  test("blows add to the next cast, give more back under a spell, and a heal harms those near", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { healPlayer } = await import("../systems/hits");
    await assetCache.set("spells", [{ id: 91, name: "claw", damage: 100, effects: [] }] as any);
    const me = withRules(300, [
      { type: "when_struck", does: "power", cast: "lash", value: 5, most: 2, every: 0 }, { type: "when_struck", does: "cast", cast: "claw", value: 10, every: 0 },
      { type: "answers_more", cast: "claw", value: 100, during: "agony" }, { type: "heal_harms", spell: "feed", value: 50, radius: 160 },
    ], { stats: { ...make(0).stats, health: 500, total_max_health: 1000 } });
    const c = creature(400);
    for (let i = 0; i < 3; i++) await struck(me, 10, c);
    expect(lost(c)).toBe(30);
    expect((await hit(me, spell([], { name: "lash" }), creature(700)))!.dealt).toBe(110);
    await giveModifier(me, spell([], { name: "agony" }), { stat: "armor", value: 1, duration: 5 });
    await struck(me, 10, c);
    expect(lost(c)).toBe(50);
    healPlayer(me, 40, me, "feed");
    await settled();
    expect(lost(c)).toBe(70);
  });

  test("a hit extends one spell's damage over time, and a stat ends with the spell it is under", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { leftOf } = await import("../systems/modifiers");
    const rules = [
      { type: "spell_then", spell: "blow", on: "hit", chance: 100, does: "extends", cast: "cuts", value: 1, during: "unleash" },
      { type: "spell_then", spell: "blow", on: "hit", chance: 100, does: "stat", stat: "damage_dealt", value: 2, most: 5, duration: 30, during: "unleash", ends_with: true },
    ];
    sub = { passives: [], spells: [], talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: "", spells: [], rules }] }] }) };
    const me = make(300, { talents: { n: [1, 0] } }), c = creature(400);
    for (const name of ["cuts", "rain"]) await hit(me, spell([{ type: "damage_over_time", value: 10, duration: 8, interval: 2 }], { name, damage: 0 }), c);
    const was = c.auras.dots.map((d: any) => d.expiresAt);
    await hit(me, spell([], { name: "blow" }), c);
    expect(c.auras.dots.map((d: any, i: number) => d.expiresAt - was[i])).toEqual([0, 0]);
    await giveModifier(me, spell([], { name: "unleash" }), { stat: "armor", value: 1, duration: 3 });
    await hit(me, spell([], { name: "blow" }), c);
    await settled();
    expect(c.auras.dots.map((d: any, i: number) => d.expiresAt - was[i])).toEqual([1000, 0]);
    expect(leftOf(me, "blow")).toBeLessThanOrEqual(3000);
  });

  test("a talent adds an effect that names a spell of its own, and a stat lasts while the spell it is under is kept going", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { leftOf } = await import("../systems/modifiers");
    const rules = [
      { type: "adds_joins", spell: "scent", which: "blow", cast: "cuts", value: 100, count: 1, duration: 10 },
      { type: "spell_then", spell: "blow", on: "hit", chance: 100, does: "stat", stat: "damage_dealt", value: 2, most: 5, duration: 30, during: "unleash", ends_with: true },
    ];
    sub = { passives: [], spells: [], talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: "", spells: [], rules }] }] }) };
    const me = make(300, { talents: { n: [1, 0] } });
    const joins = [asCastBy(me, "scent", spell([], { name: "scent" })).effects].flat().find((e: any) => e.type === "joins") as any;
    expect([joins.spell, joins.cast, joins.which]).toEqual(["blow", "cuts", undefined]);
    await giveModifier(me, spell([], { name: "unleash" }), { stat: "armor", value: 1, duration: 1 });
    await on(me, spell([{ type: "keeps_going", spell: "unleash", value: 2, duration: 12 }], { name: "angry", damage: 0 }), me);
    await hit(me, spell([], { name: "blow" }), creature(400));
    await settled();
    expect(leftOf(me, "blow")).toBeLessThanOrEqual(1000);
    aftermath.dealt(me.id, "c:1", 10);
    expect(leftOf(me, "unleash")).toBeGreaterThan(2000);
    expect(leftOf(me, "blow")).toBeGreaterThan(2000);
  });

  test("a joined spell is used up, a link starts over, and damage over time is spread before it is ended", async () => {
    const { carriedBy } = await import("../systems/modifiers");
    const ties = await import("../systems/ties");
    await assetCache.set("spells", [{ id: 95, name: "cuts", damage: 0, effects: [{ type: "damage_over_time", value: 10, duration: 8, interval: 2 }] }] as any);
    const me = make(300, { learnedSpells: { cuts: { id: 95 } } }), c = creature(400), near = creature(430);
    await cast(me, spell([{ type: "joins", spell: "blow", cast: "cuts", value: 100, count: 1, duration: 10 }], { damage: 0 }));
    await hit(me, spell([], { name: "blow" }), c);
    expect(c.auras.dots.length).toBe(1);
    expect(carriedBy(me, "joins").length).toBe(0);
    await hit(me, spell([{ type: "spread_dots", radius: 100 }, { type: "condition", state: "my_dot", value: 50, consume: true }], { name: "end" }), c);
    expect([c.auras.dots.length, near.auras.dots.length]).toEqual([0, 1]);
    await hit(me, chains(), c);
    const link = ties.tiesOn(`c:${c.id}`, "link")[0]!;
    link.expiresAt -= 6000;
    await hit(me, spell([{ type: "extend", what: "link", value: 0, restart: true }], { name: "reel" }), c);
    expect(link.expiresAt - Date.now()).toBeGreaterThan(9000);
  });

  test("each tick of damage over time brings the subclass's other spells nearer", async () => {
    const dots = await import("../systems/dots");
    await assetCache.set("spells", [{ id: 1001, name: "mist" }, { id: 1002, name: "blow" }, { id: 1003, name: "blow_ii", replaces: "blow" }, { id: 1004, name: "pounce" }] as any);
    sub = { passives: [], spells: [{ spell: "mist", level: 1 }, { spell: "blow", level: 1 }, { spell: "blow_ii", level: 2 }], talents: talentTree.parseTree({ gates: [], nodes: [] }) };
    const ends = performance.now() + 10_000, me = make(300, { spellCooldowns: { 1001: ends, 1002: ends, 1004: ends } });
    await on(me, spell([{ type: "ticks_sooner", value: 0.5, duration: 8 }], { name: "mist", damage: 0 }), me);
    dots.dotNews(me.id, "cuts", "tick", "c:1");
    await settled();
    expect([1001, 1002, 1004].map((id) => Math.round((ends - me.spellCooldowns[id]) / 100) * 100)).toEqual([0, 500, 0]);
  });

  test("a mark can be used twice", async () => {
    await assetCache.set("spells", [{ id: 1101, name: "back" }] as any);
    const me = make(300), back = spell([{ type: "way_back", duration: 10, count: 2 }], { name: "back", damage: 0 });
    await cast(me, back);
    me.location.position.x = 800;
    expect(wayback.takeWayBack(me, back, 1101)).toMatchObject({ x: 300 });
    expect(wayback.hasWayBack(me, back)).toBe(true);
    expect(wayback.takeWayBack(me, back, 1101)).toMatchObject({ x: 300 });
    expect(wayback.hasWayBack(me, back)).toBe(false);
    me.stats.health = 50;
    await hits.runBreaks(me, "back", back, [{ does: "heal", value: 8 }]);
    expect(me.stats.health).toBe(58);
  });
});

describe("alchemist effects", () => {
  const withRules = (x: number, rules: any[], over: any = {}, passives: any[] = []) => {
    sub = { passives, resource: null, talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "a", text: "", rules, spells: [] }] }] }) };
    return make(x, { talents: { n: [1, 0] }, ...over });
  };
  const friends = (...all: any[]) => { for (const p of all) p.party = all.map((o) => o.username); };
  const settled = () => Bun.sleep(5);
  const give = async (caster: any, s: any, target: any) => hits.hitPlayer(caster, await cast(caster, s), target, [], { main: true, sure: true });
  const poison = (value: number, more: any = {}) => ({ type: "damage_over_time", value, duration: 8, interval: 1, stackable: true, max_stacks: 5, ...more });
  const zoneOf = async (s: any) => (await import("../systems/groundaoe")).getZonesOnMap("main").find((z) => z.spellName === s.name)!;
  /** Nobody can learn a spell but those named. */
  const learnt = async (work: () => Promise<unknown>) => {
    const was = subclasses.list;
    subclasses.list = async () => [{ spells: [{ spell: "bolt", level: 1 }], talents: { nodes: [] } }] as any;
    try { await work(); } finally { subclasses.list = was; }
  };

  test("a heal in need moves on to the one hurt most, and is worth a share when it was not used", async () => {
    const { carriedBy } = await import("../systems/modifiers");
    const me = make(300), hurt = make(350), worse = make(380);
    friends(me, hurt, worse);
    hurt.stats.health = 40;
    worse.stats.health = 60;
    const bottle = spell([{ type: "heal_below", value: 20, below: 50, duration: 30, hops: 1, reach: 400 }], { name: "bottle", damage: 0 });
    await give(me, bottle, hurt);
    await settled();
    expect(hurt.stats.health).toBe(60);
    expect(carriedBy(hurt, "heal_below").length).toBe(0);
    expect(carriedBy(worse, "heal_below")[0]!.carried.more.hops).toBe(0);
    me.stats.health = 60;
    await give(me, spell([{ type: "heal_below", value: 20, below: 50, duration: 0.05, unused: 50 }], { damage: 0 }), me);
    await Bun.sleep(400);
    expect(me.stats.health).toBe(70);
  });

  test("what a heal in need gives for carrying it goes with it, also when it heals at once", async () => {
    const me = make(300), bottle = () => spell([{ type: "heal_below", value: 20, below: 50, duration: 30 }, { type: "modifier", stat: "damage_taken", value: -5, duration: 30 }], { name: "bottle", damage: 0 });
    await give(me, bottle(), me);
    expect(modifierFactor(me, "damage_taken")).toBeCloseTo(0.95);
    me.stats.health = 40;
    aftermath.helpInNeed(me);
    expect(modifierFactor(me, "damage_taken")).toBe(1);
    me.stats.health = 30;
    await give(me, bottle(), me);
    expect([me.stats.health, modifierFactor(me, "damage_taken")]).toEqual([50, 1]);
  });

  test("a talent shields by what a heal in need healed, and heals more for each who carries one", async () => {
    const { doneFactor } = await import("../systems/spellpower");
    const me = withRules(300, [
      { type: "spell_then", spell: "bottle", on: "helps", chance: 100, does: "shield", value: 50, duration: 10 },
      { type: "stat_each", stat: "healing_done", each: "carriers", of: "bottle", value: 10, most: 5 },
    ]), friend = make(350);
    friends(me, friend);
    const bottle = spell([{ type: "heal_below", value: 20, below: 50, duration: 30 }], { name: "bottle", damage: 0 });
    await give(me, bottle, friend);
    expect(doneFactor(me, "healing_done")).toBeCloseTo(1.1);
    friend.stats.health = 30;
    aftermath.helpInNeed(friend);
    await settled();
    expect(friend.stats.health).toBe(50);
    expect(friend.barriers[0].amount).toBe(10);
    expect(doneFactor(me, "healing_done")).toBeCloseTo(1);
  });

  test("a readied cooldown and a change of cooldowns shorten what a cast waits for", async () => {
    const { giveModifier, giveReadied } = await import("../systems/modifiereffects");
    const me = make(300), slow = spell([], { name: "bottle", cooldown: 10 });
    await giveReadied(me, spell([], { name: "bar" }), { cast: "bottle", gives: "cooldown", value: 100, count: 0, duration: 10 });
    expect(asCastBy(me, "bottle", slow).cooldown).toBe(0);
    await cast(me, slow);
    expect(asCastBy(me, "bottle", slow).cooldown).toBe(0);
    await giveReadied(me, spell([], { name: "bar" }), { cast: "bottle", gives: "power", value: -40, count: 0, duration: 10 });
    expect((await cast(me, slow)).damage).toBeCloseTo(0.6);
    const other = make(400);
    await giveModifier(other, spell([]), { stat: "cooldowns", value: -20, duration: 5 });
    expect(asCastBy(other, "bottle", slow).cooldown).toBe(8);
  });

  test("a stat changes once the time is over", async () => {
    const me = make(300);
    await give(me, spell([{ type: "modifier", stat: "cast_time", value: -15, duration: 0.05 }, { type: "afterwards", stat: "move_speed", value: -10, duration: 0.05, lasts: 5 }], { damage: 0 }), me);
    expect(modifierFactor(me, "move_speed")).toBe(1);
    await Bun.sleep(400);
    expect(modifierFactor(me, "cast_time")).toBe(1);
    expect(modifierFactor(me, "move_speed")).toBeCloseTo(0.9);
  });

  test("damage over time heals who has that on them, and heals are increased on who is under any", async () => {
    const { applyDot, processDotTicks } = await import("../systems/dots");
    const { giveModifier } = await import("../systems/modifiereffects");
    const me = withRules(300, [{ type: "more_healing_to", state: "dotted", value: 10 }]), friend = make(350), foe = make(600);
    friends(me, friend);
    friend.stats.health = 10;
    await applyDot(foe, friend, spell([]), poison(5, { duration: 20 }) as any);
    await give(me, spell([], { damage: -40 }), friend);
    expect(friend.stats.health).toBe(54);
    await giveModifier(friend, spell([]), { stat: "dots_heal", value: 0, duration: 5 });
    dotsBy(friend, foe.id)[0]!.nextTickAt = 0;
    await processDotTicks();
    expect(friend.stats.health).toBe(59);
  });

  test("another spell lands with a cast: one of several, and where the caster stood", async () => {
    await assetCache.set("spells", [
      { id: 81, name: "blast", damage: 40, effects: [{ type: "slow", value: 20, duration: 3 }] },
      { id: 82, name: "one", damage: 0, effects: [{ type: "modifier", stat: "armor", value: 20, duration: 5 }] },
      { id: 83, name: "two", damage: 0, effects: [{ type: "modifier", stat: "move_speed", value: 30, duration: 5 }] },
    ] as any);
    await learnt(async () => {
      const me = make(300), near = creature(350), far = creature(700);
      await cast(me, spell([{ type: "also_lands", cast: "blast", to: "near", radius: 100, value: 100 }, { type: "step", value: 200, to: "backward" }], { damage: 0 }));
      me.location.position.x = 100;
      await settled();
      expect(steps).toEqual([-200]);
      expect([lost(near), lost(far)]).toEqual([40, 0]);
      expect(slowMultiplier(near.auras, Date.now())).toBeCloseTo(0.8);
      const lands = (name: string) => ({ type: "also_lands", cast: name, to: "caster", value: 100, one_of: true });
      await cast(me, spell([lands("one"), lands("two")], { damage: 0 }));
      await settled();
      expect([modifierFactor(me, "armor") > 1, modifierFactor(me, "move_speed") > 1].filter(Boolean).length).toBe(1);
    });
  });

  test("who is stuck cannot step", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const me = make(300), leap = spell([{ type: "step", value: 200 }]);
    expect(hits.worldRefusal(me, leap)).toBeNull();
    await giveModifier(me, spell([]), { stat: "no_dash", value: 0, duration: 5 });
    expect(hits.worldRefusal(me, leap)).toContain("stuck");
    expect(hits.worldRefusal(me, spell([]))).toBeNull();
  });

  test("an area drifts forward or to the nearest enemy, works at its own pace, and gives the party a stat", async () => {
    const { processZoneTicks } = await import("../systems/groundaoe");
    const me = make(300), friend = make(320), other = make(340);
    friends(me, friend);
    const { default: spatialGrid } = await import("../services/spatialgrid");
    for (const p of [me, friend, other]) spatialGrid.addPlayer(p.id, p.location.position.x, 300, "main");
    const mist = spell([{ type: "drifts", value: 100 }, { type: "modifier", stat: "damage_dealt", value: 20, duration: 1.5, who: "party" }], { damage: 10 });
    hits.leaveArea(me, await cast(me, mist), 300, 300, 100, 8);
    const zone = await zoneOf(mist);
    zone.drift!.movedAt -= 500;
    zone.nextTickAt = 0;
    await processZoneTicks();
    expect(zone.position.x).toBeGreaterThan(345);
    expect(zone.position.x).toBeLessThan(360);
    expect([me, friend, other].map((p) => modifierFactor(p, "damage_dealt"))).toEqual([1.2, 1.2, 1]);
    friends(me, friend, other);
    const cloud = spell([{ type: "drifts", value: 100, to: "enemy" }], { damage: 10 });
    const foe = creature(300, 500);
    hits.leaveArea(me, await cast(me, cloud), 300, 300, 100, 8);
    await processZoneTicks();
    const seeks = await zoneOf(cloud);
    expect(seeks.drift!.way).toEqual({ x: 0, y: 1 });
    foe.state = "dead";
    const walks = spell([{ type: "follows", every: 2 }], { damage: 10 });
    hits.leaveArea(me, await cast(me, walks), 300, 300, 100, 8);
    expect((await zoneOf(walks)).tickInterval).toBe(2000);
  });

  test("an area turns into another when a spell is cast on it", async () => {
    await assetCache.set("spells", [{ id: 91, name: "fire", damage: 30, ground_duration: 4, effects: [] }] as any);
    const me = make(300), oil = spell([{ type: "becomes", cast: "spark", into: "fire" }, { type: "slow", value: 30, duration: 1.5 }], { name: "oil", damage: 0 });
    hits.leaveArea(me, await cast(me, oil), 500, 300, 100, 10);
    await hits.setOffTraps(me, spell([], { name: "frost" }), { x: 500, y: 300 }, 0);
    expect(await zoneOf(oil)).toBeDefined();
    await hits.setOffTraps(me, spell([], { name: "spark" }), { x: 520, y: 300 }, 0);
    expect(await zoneOf(oil)).toBeUndefined();
    expect(await zoneOf({ name: "fire" })).toMatchObject({ damagePerTick: 30, duration: 4000, position: { x: 500, y: 300 }, radius: 100 });
  });

  test("a target counts as under another spell", async () => {
    const me = make(300), c = creature(400), foe = make(500);
    const spill = spell([{ type: "counts_as", cast: "oil", duration: 5 }], { damage: 1 });
    await hit(me, spill, c);
    await give(me, spill, foe);
    expect(stateOfCreature(c, me.id).under!("oil")).toBe(true);
    expect((await import("../systems/targetstate")).stateOfPlayer(foe, me.id).under!("oil")).toBe(true);
    expect(stateOfCreature(c, me.id).under!("tar")).toBe(false);
  });

  test("bottled damage over time goes to the next target of its spell, above what that allows", async () => {
    const me = make(300), c = creature(400), other = creature(420);
    const toxic = () => spell([poison(4)], { name: "toxic", damage: 1 });
    for (let i = 0; i < 5; i++) await hit(me, toxic(), c);
    const bottles = () => spell([{ type: "bottles_dots", cast: "toxic", most: 8, duration: 20 }], { damage: 0 });
    await hit(me, bottles(), c);
    expect(c.auras.dots.length).toBe(0);
    await hit(me, toxic(), other);
    expect(other.auras.dots[0].stacks).toBe(6);
    await hit(me, toxic(), other);
    expect(other.auras.dots[0].stacks).toBe(5);
    const foe = make(500);
    for (let i = 0; i < 3; i++) await give(me, toxic(), foe);
    await give(me, bottles(), foe);
    expect(dotsBy(foe, me.id).length).toBe(0);
    await give(me, toxic(), foe);
    expect(dotsBy(foe, me.id)[0]!.stacks).toBe(4);
  });

  test("damage over time stacks higher for a talent, and a spell is increased at enough stacks", async () => {
    const me = withRules(300, [{ type: "dot_stacks", spell: "toxic", value: 2, change: -50 }, { type: "spell_when", spell: "toxic", gives: "power", when: "dots", amount: 5, value: 25 }]);
    const c = creature(400);
    const dealt: number[] = [];
    for (let i = 0; i < 8; i++) dealt.push((await hit(me, spell([poison(10, i % 2 ? { as: "toxic" } : {})], { name: i % 2 ? "cloud" : "toxic" }), c))!.dealt);
    expect(c.auras.dots[0]).toMatchObject({ id: "toxic", stacks: 7, amountPerTick: 5 });
    expect([dealt[0], dealt[4], dealt[6], dealt[7]]).toEqual([100, 100, 125, 100]);
  });

  test("each stack takes armor, which counts at the hit", async () => {
    const { armorOf } = await import("../systems/modifiers");
    const me = withRules(300, [{ type: "dot_brings", stat: "armor", value: -4, of: "toxic", each: true }]), foe = make(400), c = creature(400);
    foe.stats.stat_armor = 50;
    for (let i = 0; i < 5; i++) await give(me, spell([poison(1)], { name: "toxic", damage: 10 }), foe);
    expect(armorOf(foe)).toBeCloseTo(40);
    expect(hits.pastDefenses(foe, 100)).toBe(60);
    for (let i = 0; i < 5; i++) await hit(me, spell([poison(1)], { name: "toxic", damage: 0 }), c);
    // (at the setting's 30: 24 are left)
    const before = c.health;
    system.damageCreature(c, me.id, 700, Date.now());
    expect(before - c.health).toBe(760);
  });

  test("a spell lands on those under the caster's damage over time, and does so when one dies", async () => {
    await assetCache.set("spells", [{ id: 95, name: "fumes", damage: 50, effects: [] }] as any);
    const me = withRules(300, [{ type: "dotted_dies", does: "cast", cast: "fumes", to: "dotted", value: 100, radius: 300 }]);
    const [c, sick, well] = [creature(400, 300, { health: 150 }), creature(450), creature(430)];
    const toxic = spell([poison(1)], { name: "toxic" });
    for (const one of [c, sick]) await hit(me, toxic, one);
    await hit(me, spell([]), c);
    await settled();
    expect([c.state, lost(sick), lost(well)]).toEqual(["dead", 150, 0]);
  });

  test("only shields are taken off, and a shield from healing too much can be more", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const me = make(300), foe = make(400);
    await give(foe, spell([{ type: "overheal", value: 40, duration: 10, more: 50 }], { damage: -20 }), foe);
    expect(foe.barriers[0].amount).toBe(30);
    await giveModifier(foe, spell([]), { stat: "damage_dealt", value: 20, duration: 5 });
    await give(me, spell([{ type: "dispel", count: 20, only: "shield" }], { damage: 0 }), foe);
    expect(foe.barriers.filter((b: any) => b.amount > 0).length).toBe(0);
    expect(modifierFactor(foe, "damage_dealt")).toBeCloseTo(1.2);
  });
});

describe("zombie effects", () => {
  const withRules = (x: number, rules: any[], over: any = {}) => {
    sub = { passives: [], resource: null, talents: talentTree.parseTree({ gates: [], nodes: [{ id: "n", row: 1, column: 1, ranks: 1, needs: [], options: [{ name: "N", text: "", icon: null, rules, spells: [] }] }] }) };
    const p = make(x, { talents: { n: [1, 0] }, ...over });
    p.stats.health = p.stats.total_max_health = 1000;
    return p;
  };
  const settled = (ms = 15) => Bun.sleep(ms);
  let everyone: any, shown: number[] = [];
  const calls = { type: "minion", creature: "Bones", cast: "fling", value: 50, health: 30, count: 1, most: 3, duration: 60 };
  const raising = (over: any = {}, name = "raise") => spell([{ ...calls, ...over }], { name, damage: 0 });
  const raise = async (me: any, over: any = {}, name = "raise") => {
    const s = raising(over, name);
    return minions.raise(me, asCastBy(me, name, s), (asCastBy(me, name, s) as any).effects[0]);
  };
  /** A creature both the spells and the minions find. */
  const foe = (x: number, y = 300, over: any = {}) => {
    const c = creature(x, y, over);
    everyone.add(c);
    return c;
  };
  beforeEach(async () => {
    everyone = (await import("../systems/creatures/registry")).default;
    shown = [];
    await assetCache.set("spells", [{ id: 81, name: "fling", damage: 100, range: 600, effects: [] }, { id: 82, name: "boom", damage: 200, range: 600, effects: [] }, { id: 83, name: "raise", damage: 0, effects: [calls] }] as any);
    const bones = normalizeTemplate({ id: 1, name: "Bones", attack_speed_ms: 2000, move_speed_run: 7 });
    minions.setMinionWorld({
      combat: system, sync: { onSpawn: (c: any) => shown.push(minions.sizeOf(c)), onDespawn: () => {} } as any, grid: () => undefined,
      templateNamed: () => bones, template: () => bones, despawn: () => {},
    });
  });

  test("minions leap at a target and slow it, each of them", async () => {
    const me = withRules(300, []), c = foe(700);
    const leap = spell([{ type: "minions_leap", value: 15, duration: 3 }], { damage: 0 });
    expect(hits.worldRefusal(me, leap)).toBe("You have no minion.");
    const made = [...(await raise(me)), ...(await raise(me))];
    expect(hits.worldRefusal(me, leap)).toBeNull();
    const released = await hits.releaseCast(me, leap, { creature: c });
    expect(made.every((m) => Math.hypot(m.x - c.x, m.y - c.y) < 60)).toBe(true);
    expect(released.spell.effects).toContainEqual({ type: "slow", value: 30, duration: 3 });
    minions.dismissAll(me.id);
  });

  test("one leads the others and is drawn larger, until its time is over", async () => {
    const me = withRules(300, []), c = foe(420, 300, { health: 100_000, maxHealth: 100_000 });
    const [first] = await raise(me), [second] = await raise(me);
    first!.x = 310; second!.x = 380; first!.y = second!.y = 300;
    await cast(me, spell([{ type: "promotes", value: 40, radius: 250, duration: 20, size: 25 }], { damage: 0 }));
    expect(minions.sizeOf(first!)).toBe(1.25);
    expect(shown.at(-1)).toBe(1.25);
    minions.noteTarget(me.id, `c:${c.id}`, true);
    minions.tickMinion(second!, Date.now() + 1000, 0);
    await settled();
    const more = lost(c);
    c.health = c.maxHealth;
    first!.x = 390;
    minions.tickMinion(first!, Date.now() + 1000, 0);
    await settled();
    expect([more, lost(c)]).toEqual([70, 50]);
    minions.tickMinion(first!, Date.now() + 21_000, 100);
    expect(shown.at(-1)).toBe(1);
    minions.dismissAll(me.id);
  });

  test("a ridden minion is where its owner is and takes a part of the damage, and the ride is over without it", async () => {
    const { hasOf } = await import("../systems/modifiers");
    const me = withRules(300, []);
    const ride = spell([{ type: "rides", cast: "brute", duration: 8 }, { type: "share_damage", with: "minions", of: "brute", value: 50, duration: 8 }], { name: "ride", damage: 0 });
    const [small] = await raise(me);
    expect(hits.worldRefusal(me, ride)).toBe("You need the minion of Brute.");
    const [brute] = await raise(me, { draws: true }, "brute");
    expect(hits.worldRefusal(me, ride)).toBeNull();
    await hits.hitPlayer(me, await cast(me, ride), me, []);
    me.location.position.x = 500;
    minions.tickMinion(brute!, Date.now(), 100);
    expect(brute!.x).toBe(500);
    expect(takeHit(me, 100, { id: "creature:1" }).damage).toBe(50);
    await settled();
    expect([lost(brute), lost(small)]).toEqual([50, 0]);
    expect(hasOf(me, "ride")).toBe(true);
    minions.dismiss(brute!, Date.now(), "down");
    expect(hasOf(me, "ride")).toBe(false);
    minions.dismissAll(me.id);
  });

  test("a minion made of others has their damage and health", async () => {
    const me = withRules(300, []), sew = spell([{ ...calls, value: 120, health: 110, most: 1, duration: 15, uses: 4, size: 20, grows: 10 }], { name: "giant", damage: 0 });
    expect(hits.worldRefusal(me, sew)).toBe("You have no minion.");
    for (let i = 0; i < 3; i++) await raise(me);
    await cast(me, sew);
    const [giant, ...rest] = minions.standing(me.id);
    expect(rest).toHaveLength(0);
    expect(giant!.maxHealth).toBe(990);
    expect(giant!.minion!.share * giant!.minion!.strength).toBeCloseTo(1.8);
    expect(minions.sizeOf(giant!)).toBeCloseTo(1.4);
    minions.dismissAll(me.id);
  });

  test("several minions run at the nearest enemies and burst one after another", async () => {
    const me = withRules(300, []), [a, b] = [foe(400), foe(200)];
    const made = [...(await raise(me)), ...(await raise(me))];
    made[0]!.x = 380; made[1]!.x = 220;
    minions.noteTarget(me.id, `c:${a.id}`, true);
    const blast = spell([{ type: "burst_minion", count: 5 }], { aoe_radius: 50 });
    const released = await cast(me, blast);
    expect(released.at).toEqual({ x: 400, y: 300 });
    await hits.hitArea(me, released, released.at!.x, released.at!.y, 50, { sure: true });
    expect([lost(a), lost(b)]).toEqual([100, 0]);
    await settled(260);
    expect([lost(a), lost(b)]).toEqual([100, 100]);
    expect(minions.standing(me.id)).toHaveLength(0);
  });

  test("an area goes off around each death in it, of minions and of enemies", async () => {
    const { getZonesOnMap } = await import("../systems/groundaoe");
    const me = withRules(300, []), near = foe(640), far = foe(760);
    hits.leaveArea(me, await cast(me, spell([{ type: "deaths", radius: 100 }], { name: "graves" })), 600, 300, 60, 10);
    const [minion] = await raise(me);
    minion!.x = 600; minion!.y = 300;
    minions.dismiss(minion!, Date.now(), "over");
    await settled();
    expect(lost(near)).toBe(0);
    const [second] = await raise(me);
    second!.x = 600; second!.y = 300;
    minions.dismiss(second!, Date.now(), "used");
    await settled();
    expect([lost(near), lost(far)]).toEqual([100, 0]);
    aftermath.creatureDied({ x: 640, y: 300, map: "main", layerId: null }, null);
    aftermath.creatureDied({ x: 900, y: 300, map: "main", layerId: null }, null);
    await settled();
    expect(lost(near)).toBe(200);
    expect(getZonesOnMap("main").some((z) => z.spellName === "graves")).toBe(true);
  });

  test("what talents make of minions: wide hits, haste near one, who they kill rises, and a last blast", async () => {
    const trait = (does: string, more: any) => ({ type: "minion_trait", does, ...more });
    const me = withRules(300, [
      trait("splash", { spell: "brute", value: 50, radius: 100 }), trait("near_speed", { spell: "brute", value: 100, radius: 300 }),
      trait("rises", { cast: "raise", chance: 100 }), trait("bursts", { spell: "brute", cast: "boom", value: 50, radius: 100 }),
    ]);
    const c = foe(400), near = foe(450);
    const [brute] = await raise(me, { draws: true, most: 1 }, "brute");
    brute!.x = 390; brute!.y = 300;
    minions.noteTarget(me.id, `c:${c.id}`, true);
    minions.tickMinion(brute!, Date.now() + 1000, 0);
    await settled();
    expect([lost(c), lost(near)]).toEqual([50, 25]);
    const [small] = await raise(me);
    small!.x = 390; small!.y = 300;
    const at = Date.now() + 1000;
    minions.tickMinion(small!, at, 0);
    expect(small!.minion!.nextAttackAt - at).toBe(1000);
    await settled();
    c.health = 10;
    minions.tickMinion(small!, at + 1500, 0);
    await settled();
    expect(c.state).toBe("dead");
    expect(minions.standing(me.id).filter((m) => m.minion!.spell === "raise")).toHaveLength(2);
    near.health = near.maxHealth;
    brute!.x = 400;
    minions.tickMinion(brute!, Date.now() + 61_000, 100);
    await settled();
    expect(lost(near)).toBe(100);
    minions.dismissAll(me.id);
  });

  test("a leech for minions heals all of them", async () => {
    const me = withRules(300, [{ type: "minion_leech", value: 50, who: "minions" }]), c = foe(400);
    const [one] = await raise(me), [two] = await raise(me);
    one!.x = 390; one!.y = 300; one!.health = two!.health = 100;
    me.stats.health = 500;
    minions.noteTarget(me.id, `c:${c.id}`, true);
    minions.tickMinion(one!, Date.now() + 1000, 0);
    await settled();
    expect([one!.health, two!.health, me.stats.health]).toEqual([125, 125, 500]);
    minions.dismissAll(me.id);
  });

  test("a readied cast that is not used up adds up, a spell lasts at least so long, and minions stay longer", async () => {
    const { giveModifier } = await import("../systems/modifiereffects");
    const { modifiersOf } = await import("../systems/modifiers");
    const then = (does: string, more: any) => ({ type: "spell_then", spell: "gnaw", on: "cast", chance: 100, does, ...more });
    const me = withRules(300, [then("power", { cast: "gnaw", value: 10, most: 3, duration: 10, keeps: true }), then("at_least", { cast: "skin", value: 8 }), then("longer", { cast: "raise", value: 5 })]);
    const [c] = await raise(me), until = c!.minion!.until;
    const gnaw = () => cast(me, spell([], { name: "gnaw" }));
    const dealt: number[] = [];
    for (let i = 0; i < 5; i++) dealt.push(Number((await gnaw()).damage.toFixed(2)));
    expect(dealt).toEqual([1, 1.1, 1.2, 1.3, 1.3]);
    expect(c!.minion!.until - until).toBe(25_000);
    expect(modifiersOf(me).some((m) => m.spell === "skin")).toBe(false);
    await giveModifier(me, spell([], { name: "skin" }), { stat: "armor", value: 5, duration: 3 });
    await gnaw();
    const left = modifiersOf(me).find((m) => m.spell === "skin")!.expiresAt - Date.now();
    expect(left).toBeGreaterThan(7900);
    expect(left).toBeLessThan(8100);
    minions.dismissAll(me.id);
  });

  test("damage over time spreads to all near, and is stronger on those who attack someone else", async () => {
    const me = withRules(300, [{ type: "spell_then", spell: "devour", on: "cast", chance: 100, does: "spreads", radius: 300 }]);
    const [a, b, away] = [foe(350), foe(450), foe(900)];
    const rot = spell([{ type: "damage_over_time", value: 10, duration: 10, interval: 1 }, { type: "dot_when", moment: "elsewhere", value: 50 }], { name: "rot", damage: 0 });
    hits.hitCreature(me, await cast(me, rot), a, { sure: true });
    await cast(me, spell([], { name: "devour", damage: 0 }));
    await settled();
    expect([a, b, away].map((c) => c.auras.dots.length)).toEqual([1, 1, 0]);
    expect(b.auras.dots[0]).toMatchObject({ id: "rot", casterId: me.id });
    const { momentOf } = await import("../systems/modifierstats");
    expect([momentOf(a.auras.dots[0].later, 1, 1, false, 100, true), momentOf(a.auras.dots[0].later, 1, 1, false, 100, false)]).toEqual([1.5, 1]);
  });

  test("the caster of a shield takes the next hits, and no more", async () => {
    const tank = withRules(300, []), friend = withRules(350, []);
    await hits.hitPlayer(tank, await cast(tank, spell([{ type: "share_damage", with: "caster", value: 100, count: 2, duration: 6 }], { name: "step_in", damage: 0 })), friend, []);
    const taken: number[] = [];
    for (let i = 0; i < 3; i++) {
      taken.push(takeHit(friend, 100, { id: "creature:1" }).damage);
      await settled();
    }
    expect(taken).toEqual([0, 0, 100]);
    expect(tank.stats.health).toBe(800);
  });

  test("damage from the health paid is that and nothing else, and one who holds on goes with the target", async () => {
    const me = withRules(300, [], {}), c = foe(400);
    me.stats.level = 50;
    me.stats.stat_damage = 30;
    const bomb = spell([{ type: "health_cost", value: 15 }, { type: "health_damage", value: 200 }], { damage: 0 });
    await hits.hitArea(me, await cast(me, bomb), 400, 300, 50, { sure: true });
    expect([me.stats.health, lost(c)]).toEqual([850, 300]);
    expect(hits.holdOn(me, spell([]), { creature: c })).toBeUndefined();
    beside.length = 0;
    await hits.holdOn(me, spell([{ type: "holds_on" }], { range: 120 }), { creature: c })!();
    expect(beside[0][0]).toBe(400);
  });

  test("enemies near lose their target, and size is a stat", async () => {
    const { shownSize } = await import("../systems/bodysize");
    const { giveModifier } = await import("../systems/modifiereffects");
    const me = withRules(300, []), enemy = make(400), friend = make(420), far = make(1500);
    me.party = friend.party = [me.username, friend.username];
    for (const p of [enemy, friend, far]) p.selectedPlayerId = me.id;
    await hits.hitPlayer(me, await cast(me, spell([{ type: "lose_target", radius: 600 }], { damage: 0 })), me, []);
    expect([enemy, friend, far].map((p) => p.selectedPlayerId)).toEqual([null, me.id, me.id]);
    expect(shownSize(me)).toBeUndefined();
    await giveModifier(me, spell([]), { stat: "body_size", value: 30, duration: 5 });
    expect(shownSize(me)).toBeCloseTo(1.3);
    me.bodySize = 2;
    expect(shownSize(me)).toBeCloseTo(2.6);
  });

  test("a heal over time on oneself also reaches the nearest party member for a share", async () => {
    const dots = await import("../systems/dots");
    const near = make(350), far = make(420);
    const me = withRules(300, [{ type: "adds_splash", spell: "snack", radius: 400, value: 50, count: 1, carries: true }]);
    me.party = near.party = far.party = [me, near, far].map((p) => p.username);
    const s = asCastBy(me, "snack", spell([{ type: "heal_over_time", value: 100, duration: 10, interval: 2 }], { name: "snack", damage: 0 }));
    const c = await cast(me, s);
    const blow = await hits.hitPlayer(me, c, me, [], { main: true });
    await hits.afterBlow(me, c, { player: me }, blow!);
    await settled();
    const ticks = (p: any) => (dots.getPlayerDots(p.id) ?? []).map((d) => Math.abs(d.damagePerTick));
    expect([ticks(me), ticks(near), ticks(far)]).toEqual([[100], [50], []]);
  });
});
