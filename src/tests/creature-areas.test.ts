import { beforeEach, describe, expect, mock, test } from "bun:test";
import "./setup";

const { areaOf, inArea, shownAreas } = await import("../systems/creatures/areas");
const { normalizeAbility, normalizeTemplate, normalizeSpawn, ensureAreaColumns } = await import("../systems/creatures/repository");
const { validateAbility } = await import("../systems/creatures/editor");
const { CreatureCombatSystem } = await import("../systems/creatures/engine");
const { CreatureRegistry } = await import("../systems/creatures/registry");
const { createCombatState } = await import("../systems/creatures/threat");
const { createAuras } = await import("../systems/creatures/auras");
const { NavGrid } = await import("../systems/creatures/navgrid");
const { yards } = await import("../systems/creatures/constants");

const T = 16;
const at = (x: number, y = 400) => ({ x, y });
const mark = { x: 400, y: 400, angle: 0 };

describe("marked ground", () => {
  const area = (shape: any, size: number, width = 0) => areaOf({ area_shape: shape, area_size: size, area_width: width })!;

  test("an ability without a shape or a size has no area", () => {
    expect(areaOf({ area_shape: "", area_size: 10, area_width: 0 })).toBeNull();
    expect(areaOf({ area_shape: "circle", area_size: 0, area_width: 0 })).toBeNull();
  });

  test("a circle hits those in it, a ring those out of its middle", () => {
    expect(inArea(area("circle", 10), mark, at(400 + yards(9)))).toBe(true);
    expect(inArea(area("circle", 10), mark, at(400 + yards(11)))).toBe(false);
    expect(inArea(area("ring", 20, 6), mark, at(400 + yards(5)))).toBe(false);
    expect(inArea(area("ring", 20, 6), mark, at(400 + yards(12)))).toBe(true);
    expect(inArea(area("ring", 20, 6), mark, at(400 + yards(21)))).toBe(false);
  });

  test("a cone and a line hit in front only", () => {
    expect(inArea(area("cone", 20, 90), mark, at(400 + yards(10), 400 + yards(8)))).toBe(true);
    expect(inArea(area("cone", 20, 90), mark, at(400 + yards(8), 400 + yards(10)))).toBe(false);
    expect(inArea(area("cone", 20, 90), mark, at(400 - yards(5)))).toBe(false);
    expect(inArea(area("line", 30, 6), mark, at(400 + yards(28), 400 + yards(2)))).toBe(true);
    expect(inArea(area("line", 30, 6), mark, at(400 + yards(10), 400 + yards(4)))).toBe(false);
    expect(inArea(area("line", 30, 6), mark, at(400 - yards(2)))).toBe(false);
  });

  test("a blast that needs sight does not reach behind a pillar", () => {
    const blocked = new Uint8Array(60 * 60);
    for (const [tx, ty] of [[29, 24], [30, 24], [29, 25], [30, 25], [29, 26], [30, 26]]) blocked[ty! * 60 + tx!] = 1;
    const grid = new NavGrid(60, 60, T, T, blocked);
    expect(inArea(area("sight", 40), mark, at(400 + 160), grid)).toBe(false);
    expect(inArea(area("sight", 40), mark, at(400 - 160), grid)).toBe(true);
  });
});

function fight(over: any, spellOver: any = {}, grid = new NavGrid(80, 60, T, T, new Uint8Array(80 * 60)), world: any = {}) {
  const registry = new CreatureRegistry(128), players = new Map<string, any>(), damage: any[] = [], casts: any[] = [], ground: any[] = [], effects: string[] = [];
  const template = normalizeTemplate({ id: 1, name: "Boss", rank: "boss", level_min: 10, level_max: 10, can_move: 0, creature_type: "humanoid", stance: "neutral" });
  const ability = normalizeAbility({ id: 1, template_id: 1, spell_id: 100, target_mode: "self", max_range: 60, cooldown_min_ms: 60000, cooldown_max_ms: 60000, ...over });
  const spell = { id: 100, name: "blast", damage: 0, cast_time: 2, range: 0, ...spellOver };
  const system = new CreatureCombatSystem(registry, {
    rng: () => 0, template: () => template, spawn: () => normalizeSpawn({ id: 1, template_id: 1, map: "main" }), patrol: () => undefined, grid: () => grid,
    getPlayer: (id: string) => players.get(id) ?? null,
    playersNear: (map: string, x: number, y: number, r: number) => [...players.values()].filter((p) => p.map === map && Math.hypot(p.x - x, p.y - y) <= r),
    damagePlayer: (_c: any, playerId: string, amount: number) => damage.push({ playerId, amount }),
    dazePlayer: () => {}, markPlayerInCombat: () => {}, onHealthChanged: () => {}, onStateChanged: () => {}, onCombatText: () => {}, onDied: () => {}, onTapChanged: () => {},
    linkedCreatures: () => [], spell: () => spell, abilities: () => [ability], applySpellEffectsToPlayer: (_c: any, id: string) => effects.push(id),
    onCastStart: (c: any) => casts.push({ phase: "start", ...shownAreas(c.casting) }), onCastEnd: (_c: any, _s: string, result: string) => casts.push({ phase: "end", result }),
    onAurasChanged: () => {}, onBurningGround: (_c: any, g: any, over: boolean) => ground.push({ id: g.id, over }),
    ...world,
  } as any);
  const c: any = {
    id: 1, templateId: 1, spawnId: 1, poolId: null, map: "main", layerId: null, x: 400, y: 400, dir: "down", homeX: 400, homeY: 400, level: 10, health: 1000, maxHealth: 1000, state: "idle", spawnedAt: 0,
    move: null, waitUntil: 0, patrolIndex: 0, patrolForward: true, sentX: 400, sentY: 400, sentDir: "down", sentMoving: false, combat: createCombatState(), auras: createAuras(), casting: null, abilityStates: new Map(),
  };
  registry.add(c);
  const add = (id: string, x: number, y = 400) => {
    const p = { id, username: id, map: "main", layerId: null, x, y, dir: "up", level: 10, alive: true, gmHidden: false, stealthed: false, casting: false, dodgePct: 0, critPct: 0, critDamagePct: 0, statDamage: 0, armorPct: 0, maxHealth: 200 };
    players.set(id, p);
    system.damageCreature(c, id, 1, 0);
    return p;
  };
  const run = (from: number, to: number) => { for (let now = from; now <= to; now += 100) system.tick(c, now, 100); };
  return { system, registry, c, add, run, damage, casts, ground, effects, players };
}

describe("a creature's marked ground", () => {
  test("warns, then takes its share of the health of those still in it", () => {
    const f = fight({ area_shape: "circle", area_size: 20, area_health_pct: 50, warning: "Run!" });
    const stays = f.add("stays", 420), leaves = f.add("leaves", 430);
    f.run(100, 1000);
    expect(f.casts[0]).toMatchObject({ phase: "start", warning: "Run!", areas: [{ shape: "circle", x: 400, y: 400, size: yards(20) }] });
    expect(f.damage).toEqual([]);
    leaves.x = 400 + yards(25);
    f.run(1100, 2200);
    expect(f.casts[1]).toMatchObject({ phase: "end", result: "success" });
    expect(f.damage).toEqual([{ playerId: stays.id, amount: 100 }]);
  });

  test("a mark stays where it was put, or on its player when it follows", () => {
    for (const follows of [0, 1]) {
      const f = fight({ target_mode: "random", area_shape: "circle", area_size: 5, area_health_pct: 10, area_follows: follows });
      const p = f.add("p", 420);
      f.run(100, 1000);
      p.x += yards(12);
      f.run(1100, 2200);
      expect(f.damage.length).toBe(follows);
    }
  });

  test("a shared circle splits its damage between those in it", () => {
    const f = fight({ target_mode: "current", area_shape: "share", area_size: 6, area_health_pct: 120 });
    f.add("a", 420); f.add("b", 424); f.add("c", 428);
    f.run(100, 2200);
    expect(f.damage.map((d) => d.amount)).toEqual([80, 80, 80]);
  });

  test("others in the fight keep their marks back while a shared blow counts down, and use them after it", () => {
    for (const inFight of [true, false]) {
      const wait = { target_mode: "current", max_range: 60, cooldown_min_ms: 60000, cooldown_max_ms: 60000 };
      const shared = normalizeAbility({ id: 1, template_id: 1, spell_id: 100, area_shape: "share", area_size: 6, area_health_pct: 120, ...wait }), cone = normalizeAbility({ id: 2, template_id: 2, spell_id: 101, area_shape: "cone", area_size: 20, area_width: 90, area_health_pct: 50, ...wait });
      const started: { id: number; at: number }[] = []; let clock = 0;
      const f = fight({}, {}, undefined, {
        abilities: (id: number) => [id === 1 ? shared : cone], spell: (id: number) => ({ id, name: "blast", damage: 0, cast_time: id === 100 ? 4 : 2, range: 0 }),
        onCastStart: (c: any) => started.push({ id: c.id, at: clock }),
      });
      f.add("a", 420);
      const helper: any = { ...f.c, id: 2, templateId: 2, spawnId: 2, x: 440, homeX: 440, combat: createCombatState(), auras: createAuras(), casting: null, abilityStates: new Map() };
      f.registry.add(helper);
      f.players.set("b", { ...f.players.get("a"), id: "b", username: "b" });
      const run = (from: number, to: number) => { for (clock = from; clock <= to; clock += 100) { f.system.tick(f.c, clock, 100); f.system.tick(helper, clock, 100); } };
      run(100, 1000);
      f.system.damageCreature(helper, inFight ? "a" : "b", 1, 1000);
      run(1100, 7000);
      const landed = started.find((s) => s.id === 1)!.at + 4000, second = started.find((s) => s.id === 2)!.at;
      if (inFight) expect(second).toBeGreaterThanOrEqual(landed); else expect(second).toBeLessThan(landed);
      expect(second).toBeLessThanOrEqual(landed + 300);
    }
  });

  test("marks every player, and hits one who stands on two marks once", () => {
    const f = fight({ target_mode: "all", area_shape: "circle", area_size: 6, area_health_pct: 10 }, { effects: [{ type: "slow", value: 1 }] });
    f.add("a", 420); f.add("b", 424);
    f.run(100, 2200);
    expect(f.casts[0].areas.length).toBe(2);
    expect(f.damage.length).toBe(2);
    expect(f.effects.sort()).toEqual(["a", "b"]);
  });

  test("marks that follow their players add up on those who stand together", () => {
    const f = fight({ target_mode: "all", area_shape: "circle", area_size: 6, area_health_pct: 10, area_follows: 1 });
    f.add("a", 420); f.add("b", 424); f.add("alone", 420 + yards(20));
    f.run(100, 2200);
    const hits = (id: string) => f.damage.filter((d) => d.playerId === id).length;
    expect([hits("a"), hits("b"), hits("alone")]).toEqual([2, 2, 1]);
  });

  test("ground goes on burning, then is over; it goes out when the fight ends", () => {
    const f = fight({ target_mode: "current", area_shape: "circle", area_size: 6, area_health_pct: 10, area_lasts_ms: 3000, area_tick_ms: 1000, area_tick_pct: 5 });
    f.add("a", 420);
    f.run(100, 5600);
    expect(f.damage.map((d) => d.amount)).toEqual([20, 10, 10, 10]);
    expect(f.ground.at(-1)).toMatchObject({ over: true });
    expect(f.c.burning).toBeUndefined();

    const g = fight({ target_mode: "current", area_shape: "circle", area_size: 6, area_lasts_ms: 60000, area_tick_ms: 1000, area_tick_pct: 5 });
    g.add("a", 420);
    g.run(100, 2500);
    expect(g.c.burning?.length).toBe(1);
    g.system.evade(g.c, 2600);
    expect(g.c.burning).toBeUndefined();
    expect(g.ground.at(-1)).toMatchObject({ over: true });
  });

  test("with no share of health set it deals the spell's own damage", () => {
    const f = fight({ area_shape: "circle", area_size: 20 }, { damage: 30 });
    f.add("a", 420);
    f.run(100, 2200);
    expect(f.damage[0]!.amount).toBeGreaterThanOrEqual(30);
  });
});

describe("an area in the editor and the database", () => {
  const ctx: any = { templateIds: new Set([1]), spellIds: new Set([1]) };
  const ability = (over: any = {}) => ({ template_id: 1, spell_id: 1, trigger: "combat_timer", target_mode: "self", cooldown_min_ms: 1, cooldown_max_ms: 1, initial_cd_min_ms: 0, initial_cd_max_ms: 0, chance_pct: 100, ...over });
  test("is checked", () => {
    expect(validateAbility(ability(), ctx)).toEqual([]);
    expect(validateAbility(ability({ area_shape: "circle", area_size: 10, area_tick_ms: 1000 }), ctx)).toEqual([]);
    for (const wrong of [{ area_shape: "star", area_size: 1 }, { area_shape: "circle", area_size: 0 }, { area_shape: "ring", area_size: 10, area_width: 10 }, { area_shape: "cone", area_size: 10, area_width: 60 }, { area_shape: "line", area_size: 10, target_mode: "current" }, { target_mode: "all" }, { area_shape: "circle", area_size: 10, area_lasts_ms: 5000, area_tick_ms: 10 }, { warning: "x".repeat(200) }]) {
      expect(validateAbility(ability(wrong), ctx).length).toBeGreaterThan(0);
    }
  });

  let asked: string[] = [];
  beforeEach(() => { asked = []; });
  test("its columns are added to a table without them", async () => {
    const ask = mock(async (sql: string) => { asked.push(sql); return [{ count: 0 }]; });
    await ensureAreaColumns(ask as any, "mysql");
    expect(asked.filter((sql) => sql.startsWith("ALTER TABLE creature_abilities ADD COLUMN")).length).toBe(17);
  });
});

describe("the phases of a fight", () => {
  const strike = (over: any = {}) => ({ area_shape: "circle", area_size: 20, area_health_pct: 50, cooldown_min_ms: 3000, cooldown_max_ms: 3000, ...over });

  test("an ability of a phase is used only while the health is in it", () => {
    const f = fight(strike({ health_from: 60, health_to: 30 }));
    f.add("p", 420);
    f.run(100, 4000);
    expect(f.casts).toEqual([]);
    f.c.health = 500;
    f.run(4100, 6500);
    expect(f.damage.length).toBe(1);
    f.c.health = 300;
    f.run(6600, 20000);
    expect(f.damage.length).toBe(1);
  });

  test("one for a long fight comes once, when its time has come", () => {
    const f = fight(strike({ trigger: "fight_time", trigger_value: 10 }));
    f.add("p", 420);
    f.run(100, 9500);
    expect(f.casts).toEqual([]);
    f.run(9600, 40000);
    expect(f.damage.length).toBe(1);
  });

  test("a rage makes everything after it hit harder, until the fight ends", () => {
    const f = fight(strike({ rage_pct: 200 }));
    const p = f.add("p", 420);
    f.run(100, 2200);
    expect(f.c.rage).toBe(2);
    expect(f.c.auras.modifiers.length).toBe(1);
    expect(f.damage[0].amount).toBe(200);
    p.alive = false;
    f.system.evade(f.c, 3000);
    expect(f.c.rage).toBeUndefined();
    expect(f.c.auras.modifiers.length).toBe(0);
  });

  /** A boss whose ability calls two creatures, which stand up as copies of itself. */
  const calling = (over: any = {}) => {
    const gone: number[] = [], spots: any[] = [];
    let next = 50, registry: any;
    const f = fight({ target_mode: "self", summon_template_id: 7, summon_count: 2, warning: "Here they come!", ...over }, {}, undefined, {
      callIn: (by: any, id: number, at: any[]) => {
        expect(id).toBe(7);
        spots.push(...at);
        return at.map((p) => { const c = { ...by, id: next++, x: p.x, y: p.y, health: 50, maxHealth: 50, state: "idle", calledBy: by.id, casting: null, abilityStates: new Map(), combat: createCombatState(), auras: createAuras() }; registry.add(c); return c; });
      },
      sendOff: (ids: number[]) => gone.push(...ids),
    });
    registry = f.registry;
    return { ...f, gone, spots };
  };

  test("the health of called creatures is told to whoever makes them", () => {
    const told: number[] = [];
    for (const over of [{}, { summon_health_pct: 25 }]) {
      const f = fight({ target_mode: "self", summon_template_id: 7, summon_count: 1, ...over }, {}, undefined, { callIn: (_by: any, _id: number, _at: any[], health: number) => { told.push(health); return []; } });
      f.add("p", 420);
      f.run(100, 2200);
    }
    expect(told).toEqual([1, 0.25]);
  });

  test("called creatures join the fight, and leave when it ends", () => {
    for (const end of ["dies", "resets"]) {
      const f = calling();
      f.add("p", 420);
      f.run(100, 2200);
      expect(f.casts[0]).toMatchObject({ phase: "start" });
      expect(f.spots.length).toBe(2);
      expect(f.registry.get(50)!.state as string).toBe("combat");
      expect(f.registry.get(50)!.combat.threat.has("p")).toBe(true);
      if (end === "dies") f.system.die(f.c, "p", 3000); else f.system.evade(f.c, 3000);
      expect(f.gone).toEqual([50, 51]);
    }
  });

  test("an interrupted call brings nobody", () => {
    const f = calling();
    f.add("p", 420);
    f.run(100, 1000);
    expect(f.system.interruptCreature(f.c, 1000, 1100)).toBe(true);
    f.run(1200, 3000);
    expect(f.spots).toEqual([]);
  });

  test("the editor refuses phases and calls that make no sense", () => {
    const ctx: any = { spellIds: new Set([100]), templateIds: new Set([1, 7]) }, base = { template_id: 1, spell_id: 100, trigger: "combat_timer", target_mode: "self", chance_pct: 100, cooldown_min_ms: 1, cooldown_max_ms: 1, initial_cd_min_ms: 0, initial_cd_max_ms: 0 };
    expect(validateAbility({ ...base, health_from: 50, health_to: 20, summon_template_id: 7, summon_count: 3, summon_health_pct: 25, rage_pct: 150 }, ctx)).toEqual([]);
    for (const wrong of [{ health_from: 20, health_to: 50 }, { health_from: 0 }, { summon_template_id: 99, summon_count: 1 }, { summon_template_id: 7, summon_count: 0 }, { summon_count: 500 }, { summon_health_pct: 0 }, { rage_pct: -1 }, { trigger: "fight_time", trigger_value: 0 }]) {
      expect(validateAbility({ ...base, ...wrong }, ctx).length).toBeGreaterThan(0);
    }
  });
});
