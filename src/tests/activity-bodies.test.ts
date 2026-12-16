import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import "./setup";
import * as bodies from "../systems/activities/bodies";
import { BODY, ORIGINALS, type Activity } from "../systems/activities/model";
import { NO_CREATURES, type RuleSet } from "../systems/activities/rulesets";
import { playing } from "./gathering-helpers";

// What can be done on a dead creature, by whom, and how long it lies there for it.

const skin = (over: Partial<Activity> = {}): Activity => ({ ...ORIGINALS.gathering, id: 1, builtin: null, name: "Skin", verb: "skin", where: "creatures", body: { ...BODY }, ...over });
const rule = (over: Partial<RuleSet> = {}): RuleSet => ({ ...playing().rule, creatures: { types: [{ type: "beast", from: 1, to: 10 }], named: [] }, ...over });
const wolf = { type: "Beast", level: 5, template: 30 };
const state = (over: Partial<bodies.BodyState> = {}): bodies.BodyState => ({ used: [], group: ["hero"], looters: [], personal: false, ...over });

let loot: string[], changed: number[];
const lootOf = bodies.setLootOf(() => []), told = bodies.onBodyChanged(() => {});
afterAll(() => {
  bodies.setLootOf(lootOf);
  bodies.onBodyChanged(told);
});
beforeEach(() => {
  loot = [];
  changed = [];
  bodies.setLootOf(() => loot);
  bodies.onBodyChanged((id) => void changed.push(id));
  bodies.useActivities([skin()], [rule()]);
});
afterEach(() => {
  bodies.forgetBody(7);
  bodies.useActivities([], []);
});

describe("the rule set for a body", () => {
  test("fits its type and level", () => {
    expect(bodies.ruleForBody(1, [rule()], wolf)?.id).toBe(1);
    for (const other of [{ ...wolf, level: 11 }, { ...wolf, type: "undead" }]) expect(bodies.ruleForBody(1, [rule()], other)).toBeNull();
    expect(bodies.ruleForBody(2, [rule()], wolf)).toBeNull();
    expect(bodies.ruleForBody(1, [rule({ creatures: NO_CREATURES })], wolf)).toBeNull();
  });

  test("of a creature named goes before one of its type, and of two alike the first made", () => {
    const named = rule({ id: 9, creatures: { types: [], named: [30] } });
    expect(bodies.ruleForBody(1, [rule({ id: 4 }), rule({ id: 3 }), named], wolf)?.id).toBe(9);
    expect(bodies.ruleForBody(1, [rule({ id: 4 }), rule({ id: 3 })], wolf)?.id).toBe(3);
  });

  test("asks for the skill its level does", () => {
    expect(bodies.ruleForBody(1, [rule({ required_skill: 10, fail_until: 20, skill_per_level: 5 })], wolf)).toMatchObject({ required_skill: 30, fail_until: 40 });
  });
});

describe("what keeps a player from a body", () => {
  const bars = (body: Partial<Activity["body"]>, over: Partial<bodies.BodyState>, who = "Hero") => bodies.bodyBars(skin({ body: { ...BODY, ...body } }), state(over), who);

  test("its loot, whoever it is for", () => {
    expect(bars({}, { looters: ["rita"] })).toBe("unlooted");
    expect(bars({ looted: false }, { looters: ["rita"] })).toBeNull();
    expect(bars({}, {})).toBeNull();
  });

  test("only their own loot, where everyone has their own", () => {
    expect(bars({}, { looters: ["rita"], personal: true })).toBeNull();
    expect(bars({}, { looters: ["hero"], personal: true })).toBe("unlooted");
  });

  test("having had no part in killing it, and someone having used it", () => {
    expect(bars({ who: "group" }, { group: ["rita"], looters: ["rita"] })).toBe("notyours");
    expect(bars({ who: "group" }, {})).toBeNull();
    expect(bars({}, { used: [1], looters: ["rita"] })).toBe("lost");
  });

  test("is marked in what they are told of the body", () => {
    bodies.useActivities([skin(), skin({ id: 2, name: "Butcher", verb: "butcher", reach: 90, body: { ...BODY, looted: false } })], [rule(), rule({ id: 2, activity_id: 2, profession_id: 4 })]);
    const butcher = { activity: 2, name: "Butcher", verb: "butcher", reach: 90, profession: 4 };
    // what something keeps them from is said too, so a click on the body can ask why
    expect(bodies.usesOfBody(wolf, state({ looters: ["rita"] }), "hero")).toEqual([expect.objectContaining({ name: "Skin", barred: true }), butcher]);
    expect(bodies.usesOfBody(wolf, state(), "hero").map((one) => one.name)).toEqual(["Skin", "Butcher"]);
    expect(bodies.usesOfBody(wolf, state({ used: [1] }), "hero")).toEqual([butcher]);
    expect(bodies.usesOfBody({ ...wolf, type: "undead" }, state(), "hero")).toEqual([]);
  });
});

describe("a body that lies here", () => {
  test("has loot still being rolled for those it died to, until it is known", () => {
    bodies.died(7, ["Hero", "Rita"], false);
    expect(bodies.bodyState(7)).toEqual({ used: [], group: ["hero", "rita"], looters: ["hero", "rita"], personal: false });
    loot = ["rita"];
    bodies.lootKnown(7);
    expect(bodies.bodyState(7)!.looters).toEqual(["rita"]);
    expect(changed).toEqual([7]);
    bodies.died(8, [], false);
    expect(bodies.bodyState(8)).toMatchObject({ group: [], looters: ["rita"] });
    bodies.forgetBody(8);
    expect(bodies.bodyState(8)).toBeNull();
  });

  test("stays as long as the longest of what can still be done on it asks for", () => {
    bodies.useActivities([skin(), skin({ id: 2, body: { ...BODY, stays: 90_000, who: "group" } })], [rule(), rule({ id: 2, activity_id: 2 })]);
    expect(bodies.stayOf(wolf, state())).toBe(90_000);
    expect(bodies.stayOf(wolf, state({ used: [2] }))).toBe(60_000);
    // with nobody who killed it, nobody can
    expect(bodies.stayOf(wolf, state({ group: [] }))).toBe(60_000);
    expect(bodies.stayOf({ ...wolf, level: 40 }, state())).toBe(0);
  });

  test("is used up once for each activity, and given back when that could not be written", () => {
    bodies.died(7, [], false);
    expect([bodies.useUp(7, 1), bodies.useUp(7, 1), bodies.useUp(7, 2)]).toEqual([true, false, true]);
    expect(bodies.bodyState(7)!.used).toEqual([1, 2]);
    bodies.giveBack(7, 1);
    expect(bodies.useUp(7, 1)).toBe(true);
    expect(bodies.useUp(99, 1)).toBe(false);
    expect(changed.length).toBe(4);
  });

  test("is held by those who are at it, until they let go or their time is over", () => {
    bodies.died(7, [], false);
    bodies.hold(7, "1", 5000, 1000);
    bodies.hold(7, "2", 2000, 1000);
    expect([bodies.isHeld(7, 5999), bodies.isHeld(7, 6000)]).toEqual([true, false]);
    bodies.hold(7, "1", 5000, 7000);
    bodies.letGo(7, "2");
    expect(bodies.isHeld(7, 7000)).toBe(true);
    bodies.letGoAll("1");
    expect(bodies.isHeld(7, 7000)).toBe(false);
    bodies.hold(99, "1", 5000, 7000);
    expect(bodies.isHeld(99, 7000)).toBe(false);
  });

  test("goes at its time or once used for good, unless someone is at it or loot is left on it", () => {
    bodies.died(7, [], false);
    expect([bodies.bodyGoes(7, 5000, 4999), bodies.bodyGoes(7, 5000, 5000)]).toEqual([false, true]);
    bodies.hold(7, "1", 1000, 4500);
    expect([bodies.bodyGoes(7, 5000, 5000), bodies.bodyGoes(7, 5000, 5500)]).toEqual([false, true]);
    bodies.done(7);
    expect(bodies.bodyGoes(7, 9000, 5000)).toBe(false);
    bodies.letGo(7, "1");
    loot = ["rita"];
    expect(bodies.bodyGoes(7, 9000, 5000)).toBe(false);
    loot = [];
    expect(bodies.bodyGoes(7, 9000, 5000)).toBe(true);
    // one there is nothing known of goes by its time alone
    expect([bodies.bodyGoes(99, 9000, 5000), bodies.bodyGoes(99, 9000, 9000)]).toEqual([false, true]);
  });

  test("is held for the longest its steps can take, and a little more", () => {
    const cast = { kind: "cast" as const, text: "", ms: 2000, still: true, animation: null, face: false };
    const bar = { kind: "timing" as const, text: "", animation: null, face: false, zone: 20, cross: 1000, hits: 3, misses: 1, round: 10_000 };
    expect(bodies.holdFor([cast], 1000)).toBe(7000);
    expect(bodies.holdFor([cast, bar], 1000)).toBe(2000 + 4 * 11_000 + 5000);
    expect(bodies.holdFor([{ ...bar, hits: 20, misses: 20, round: 600_000 }], 1000)).toBe(3_600_000);
  });
});
