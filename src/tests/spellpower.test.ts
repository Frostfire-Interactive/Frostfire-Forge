import { beforeEach, describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

// What an effect, a passive and what runs on a player make of a spell (systems/modifiers.ts, spellpower.ts, hits.ts).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { default: playerCache } = await import("../services/playermanager");
const { default: subclasses } = await import("../systems/subclasses");
const modifiers = await import("../systems/modifiers");
const power = await import("../systems/spellpower");
const { cleanse, giveModifier } = await import("../systems/modifiereffects");
const { default: spellEffects, isStunned, applySpellEffects, spellHasHostileEffects } = await import("../systems/spelleffects");
const { default: dots, dotsBy, dotLeft, copyDot } = await import("../systems/dots");
const { stateOfPlayer } = await import("../systems/targetstate");
const { healPlayer, leech, takeHit } = await import("../systems/hits");
const { gainResource, resourceValue } = await import("../systems/resources");

let sub: any = null;
subclasses.held = () => sub;
const wait = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));
let next = 1;
const make = (over: any = {}) => {
  const id = `p${next++}`;
  const p: any = {
    id, username: id, stats: { level: 1, health: 50, total_max_health: 100, stat_damage: 0, stat_healing: 0, stat_critical_chance: 0, stat_armor: 10, stat_avoidance: 0 },
    location: { map: "main", position: { x: 0, y: 0, direction: "down" } }, ...over,
  };
  playerCache.add(id, p);
  return p;
};
const spell = (effects: any[], over: any = {}): any => ({ id: 1, name: `s${next++}`, damage: 10, cast_time: 0, effects, ...over });
const look = { icon: null, particles: null };

beforeEach(() => { sub = null; });

describe("changed stats", () => {
  test("add up over spells, and the same spell only starts its time over", () => {
    const p = make();
    modifiers.addModifier(p, "a", { stat: "damage_dealt", value: 20, seconds: 5 }, look, 0);
    modifiers.addModifier(p, "a", { stat: "damage_dealt", value: 20, seconds: 5 }, look, 1000);
    modifiers.addModifier(p, "b", { stat: "damage_dealt", value: -50, seconds: 5 }, look, 0);
    expect(modifiers.modifierPercent(p, "damage_dealt", 1000)).toBe(-30);
    expect(modifiers.modifierPercent(p, "damage_dealt", 5500)).toBe(20);
    expect(modifiers.modifierPercent(p, "damage_dealt", 6500)).toBe(0);
    modifiers.clearModifiers(p.id);
    expect(modifiers.modifiersOf(p, 0)).toEqual([]);
  });

  test("cast time and walking speed: never below nothing, never standing still", () => {
    const p = make();
    modifiers.addModifier(p, "a", { stat: "cast_time", value: -50, seconds: 60 }, look);
    modifiers.addModifier(p, "a", { stat: "move_speed", value: -500, seconds: 60 }, look);
    expect(modifiers.castSecondsOf(p, 2)).toBe(1);
    expect(modifiers.castSecondsOf(p, null)).toBe(0);
    expect(modifiers.speedFactor(p)).toBeCloseTo(0.1);
    expect(modifiers.speedFactor(make())).toBe(1);
  });

  test("the character sheet", () => {
    const p = make();
    modifiers.addModifier(p, "a", { stat: "health", value: 10, seconds: 60 }, look);
    modifiers.addModifier(p, "a", { stat: "armor", value: -50, seconds: 60 }, look);
    const stats = { total_max_health: 200, stat_armor: 10, stat_avoidance: 4 };
    modifiers.addModifiersTo(stats, p);
    expect(stats).toEqual({ total_max_health: 220, stat_armor: 5, stat_avoidance: 4 });
    // a chance to avoid hits is added as it is, not as a share of the avoidance there is
    modifiers.addModifier(p, "b", { stat: "avoid_chance", value: 30, seconds: 60 }, look);
    const more = { total_max_health: 200, stat_armor: 10, stat_avoidance: 4 };
    modifiers.addModifiersTo(more, p);
    expect(more.stat_avoidance).toBe(34);
  });

  test("an answer to strikes is given without the damage bonus of its caster, which counts when it lands", () => {
    const p = make();
    modifiers.addModifier(p, "a", { stat: "damage_dealt", value: 50, seconds: 60 }, look);
    const s = spell([{ type: "struck", cast: "thorn", value: 100, duration: 10 }, { type: "damage_over_time", value: 10, duration: 5 }], { damage: 0 });
    expect(power.letGo(p, s).spell.effects!.map((e: any) => e.power ?? 1)).toEqual([1, 1.5]);
    expect(power.shareOf(p, s, s, 0.5).spell.effects!.map((e: any) => e.power)).toEqual([0.5, 0.75]);
  });

  test("a spell that harms gives its caster what is good, and its target what is bad", async () => {
    const both = spell([{ type: "modifier", stat: "damage_dealt", value: 20, duration: 5 }, { type: "modifier", stat: "damage_dealt", value: -15, duration: 5 }]);
    expect(both.effects.map((e: any) => power.forCaster(both, e))).toEqual([true, false]);
    const kind = spell([{ type: "modifier", stat: "damage_taken", value: -40, duration: 5 }], { damage: 0 });
    expect(power.forCaster(kind, kind.effects[0])).toBe(false);
    expect(spellHasHostileEffects(kind)).toBe(false);
    expect(spellHasHostileEffects(spell([{ type: "modifier", stat: "damage_dealt", value: -15, duration: 5 }], { damage: 0 }))).toBe(true);
  });
});

describe("a hit on a player", () => {
  test("more or less damage, before the shields", () => {
    const p = make();
    modifiers.addModifier(p, "guard", { stat: "damage_taken", value: -40, seconds: 60 }, look);
    expect(takeHit(p, 100)).toEqual({ damage: 60, absorbed: 0, toHealth: 60 });
    expect(takeHit(p, -30)).toEqual({ damage: -30, absorbed: 0, toHealth: -30 });
  });

  test("no damage at all, and not below 1 health", () => {
    const safe = make();
    modifiers.addModifier(safe, "a", { stat: "no_damage", value: 1, seconds: 60 }, look);
    expect(takeHit(safe, 100).toHealth).toBe(0);
    const stands = make();
    modifiers.addModifier(stands, "a", { stat: "no_death", value: 1, seconds: 60 }, look);
    expect(takeHit(stands, 100).toHealth).toBe(49);
  });

  test("the next hits each heal, as many as were given", async () => {
    const p = make();
    modifiers.addGuard(p, "prayer", { heal: 7, hits: 2, seconds: 60, casterId: p.id }, look);
    for (let i = 0; i < 3; i++) p.stats.health -= takeHit(p, 10).toHealth;
    await wait();
    expect(p.stats.health).toBe(50 - 30 + 14);
    expect(modifiers.modifiersOf(p)).toEqual([]);
  });

  test("a heal stops at the most health and never raises the dead", () => {
    const p = make();
    expect(healPlayer(p, 500, p, "x")).toBe(50);
    const dead = make({ isDead: true });
    expect(healPlayer(dead, 500, p, "x")).toBe(0);
  });

  test("damage over time heals who is made for it, and what runs on them adds to it", () => {
    const p = make();
    leech(p.id, 100, "curse");
    expect(p.stats.health).toBe(50);
    sub = { passives: [{ type: "dot_leech", value: 10 }] };
    leech(p.id, 100, "curse");
    expect(p.stats.health).toBe(60);
    modifiers.addModifier(p, "void", { stat: "dot_leech", value: 10, seconds: 60 }, look);
    leech(p.id, 100, "curse");
    expect(p.stats.health).toBe(80);
  });
});

describe("the strength of a cast", () => {
  const slowed = { ...power.NO_STATE, slowed: true };
  test("stronger on a target in a state, and the passive on top", () => {
    const lance = spell([{ type: "condition", state: "held", value: 100 }]);
    expect(power.stateFactor({}, lance, power.NO_STATE)).toBe(1);
    expect(power.stateFactor({}, lance, slowed)).toBe(2);
    sub = { passives: [{ type: "more_damage_to", state: "held", value: 5 }, { type: "heal_low", threshold: 35, value: 20 }] };
    expect(power.stateFactor({}, lance, slowed)).toBeCloseTo(2.1);
    expect(power.stateFactor({}, null, slowed)).toBeCloseTo(1.05);
    expect(power.stateFactor({}, null, { ...power.NO_STATE, healthPct: 30 }, true)).toBeCloseTo(1.2);
    expect(power.stateFactor({}, null, { ...power.NO_STATE, healthPct: 35 }, true)).toBe(1);
  });

  test("one that needs the state does nothing without it, and one that uses it up ends it", () => {
    const dread = spell([{ type: "condition", state: "my_dot", required: true }]);
    expect(power.reaches(dread, power.NO_STATE)).toBe(false);
    expect(power.reaches(dread, { ...power.NO_STATE, myDot: true })).toBe(true);
    const shatter = spell([{ type: "condition", state: "stunned", value: 100, consume: true }]);
    expect(power.endedStates(shatter, slowed)).toEqual({ slow: false, stun: false, dots: false });
    expect(power.endedStates(shatter, { ...power.NO_STATE, stunned: true })).toEqual({ slow: false, stun: true, dots: false });
  });

  test("the resource: refused without any, all used, weaker with less, and filled", () => {
    sub = { passives: [], resource: { name: "Cinders", max: 5, color: "#f80", decaySeconds: 0 } };
    const p = make();
    const inferno = spell([{ type: "spend_resource", value: 1 }, { type: "damage_over_time", value: 10, duration: 4, interval: 1 }]);
    expect(power.resourceRefusal(p, inferno)).toBe("You need at least 1 Cinders.");
    gainResource(p, 3);
    expect(power.resourceRefusal(p, inferno)).toBeNull();
    const cast = power.letGo(p, inferno);
    expect(cast).toMatchObject({ spent: 3, damage: 0.6 });
    expect(cast.spell.effects![1]).toMatchObject({ power: 0.6 });
    // The spell everyone shares is as it was.
    expect(inferno.effects[1].power).toBeUndefined();
    expect(resourceValue(p)).toBe(0);
    power.letGo(p, spell([{ type: "gain_resource", value: 1 }]));
    expect(resourceValue(p)).toBe(1);
  });

  test("the strength another node sends goes on this node's own spell, and is held to what play can reach", () => {
    const own = spell([{ type: "damage_over_time", value: 10 }, { type: "slow", value: 30 }]);
    const got = power.withPowers(own, { effects: [{ type: "damage_over_time", value: 9999, power: 500 }, { type: "stun", power: 3 }] });
    expect(got.effects).toEqual([{ type: "damage_over_time", value: 10, power: 10 }, { type: "slow", value: 30 }] as any);
    expect(power.withPowers(own, null)).toBe(own);
  });
});

describe("effects on a player", () => {
  const cast = (s: any, from: any, on: any) => applySpellEffects(s, from, on, () => {}, () => {});

  test("a cleanse takes the harm with the longest left first, and leaves what helps", async () => {
    const foe = make();
    const p = make();
    await cast(spell([{ type: "slow", value: 30, duration: 4 }]), foe, p);
    await cast(spell([{ type: "damage_over_time", value: 1, duration: 12, interval: 1 }]), foe, p);
    await giveModifier(p, spell([]), { stat: "damage_taken", value: -40, duration: 60 });
    expect(cleanse(p, 1)).toBe(1);
    expect(stateOfPlayer(p, foe.id)).toMatchObject({ myDot: false, slowed: true });
    expect(cleanse(p, 5)).toBe(1);
    expect(stateOfPlayer(p, foe.id).slowed).toBe(false);
    expect(modifiers.modifiersOf(p)).toHaveLength(1);
    expect(cleanse(p, 5)).toBe(0);
  });

  test("one that cannot be stunned or slowed is neither", async () => {
    const p = make();
    for (const stat of ["no_stun", "no_slow"]) await giveModifier(p, spell([]), { stat, value: 1, duration: 60 });
    await cast(spell([{ type: "stun", duration: 4 }, { type: "slow", value: 30, duration: 4 }]), make(), p);
    expect(isStunned(p)).toBe(false);
    expect(stateOfPlayer(p, "x").slowed).toBe(false);
  });

  test("damage over time copied to another keeps its time, its strength and its caster", async () => {
    const from = make();
    const p = make();
    const q = make();
    await cast(spell([{ type: "damage_over_time", value: 10, duration: 10, interval: 2, power: 0.5 }]), from, p);
    const [dot] = dotsBy(p, from.id);
    expect(dotLeft(dot!)).toBe(25);
    copyDot(dot!, q);
    expect(dotsBy(q, from.id)[0]).toMatchObject({ expiresAt: dot!.expiresAt, damagePerTick: dot!.damagePerTick });
    dots.clearDots?.(q.id);
  });

  test("a guest's packet cannot tell a stun from a buff by its name: the payload says so", async () => {
    const p = make();
    await cast(spell([{ type: "stun", duration: 4 }]), make(), p);
    await giveModifier(p, spell([]), { stat: "damage_taken", value: -40, duration: 60 });
    const shown = spellEffects.getEffectsPayload(p) as any[];
    expect(shown.find((e) => e.kind === "modifier")).toMatchObject({ isDebuff: false });
    expect(shown.find((e) => e.kind !== "modifier")).toMatchObject({ isDebuff: true });
  });
});
