import { describe, expect, test } from "bun:test";
import { ORIGINALS, type Activity } from "../systems/activities/model";
import { NO_CREATURES, couldGive, failChance, forLevel, readRuleSet, rollGives, type RuleSet } from "../systems/activities/rulesets";
import { DEFAULT_GAINS, DEFAULT_RANKS } from "../systems/skillrules";

const rule = (over: Partial<RuleSet> = {}): RuleSet => ({
  id: 1, name: "Copper", activity_id: 1, profession_id: 4, required_skill: 10, tools: [], pick: "one", fail_chance: 0, fail_until: 0, colors: null, xp: 0, xp_gray: true, creatures: NO_CREATURES, skill_per_level: 0,
  gives: [{ item: "Copper Ore", chance: 75, min: 1, max: 3, skill: 0 }, { item: "Malachite", chance: 25, min: 1, max: 1, skill: 0 }], ...over,
});
/** Rolls in turn, the last again and again. */
const rolls = (...values: number[]) => () => (values.length > 1 ? values.shift()! : values[0]!);

describe("what a try gives", () => {
  test("one of them, by weight", () => {
    expect(rollGives(rule(), 10, rolls(0.74, 0))).toEqual([{ item: "Copper Ore", quantity: 1 }]);
    expect(rollGives(rule(), 10, rolls(0.76, 0))).toEqual([{ item: "Malachite", quantity: 1 }]);
  });

  test("each by its own chance, and so perhaps none", () => {
    expect(rollGives(rule({ pick: "each" }), 10, () => 0).map((given) => given.item)).toEqual(["Copper Ore", "Malachite"]);
    expect(rollGives(rule({ pick: "each" }), 10, () => 0.99)).toEqual([]);
  });

  test("an amount from the least to the most", () => {
    const only = rule({ gives: [{ item: "Copper Ore", chance: 100, min: 2, max: 4, skill: 0 }] });
    expect(rollGives(only, 10, () => 0)[0]!.quantity).toBe(2);
    expect(rollGives(only, 10, () => 0.999)[0]!.quantity).toBe(4);
  });

  test("only what the skill is enough for", () => {
    const deep = rule({ gives: [{ item: "Copper Ore", chance: 1, min: 1, max: 1, skill: 10 }, { item: "Gold", chance: 99, min: 1, max: 1, skill: 50 }] });
    expect(rollGives(deep, 49, () => 0.99)).toEqual([{ item: "Copper Ore", quantity: 1 }]);
    expect(rollGives(deep, 0, () => 0.5)).toEqual([]);
  });
});

test("how often it fails falls evenly to none", () => {
  const hard = rule({ fail_chance: 40, fail_until: 30 });
  expect([0, 10, 20, 30, 99].map((skill) => failChance(hard, skill))).toEqual([40, 40, 20, 0, 0]);
  expect(failChance(rule({ fail_chance: 40, fail_until: 0 }), 10)).toBe(40);
  expect(failChance(rule({ fail_chance: 40, fail_until: 0 }), 11)).toBe(0);
});

test("whether a rule set could have given something", () => {
  const ore = { item: "copper ore", quantity: 3 }, gem = { item: "Malachite", quantity: 1 };
  expect(couldGive(rule(), [ore])).toBe(true);
  expect(couldGive(rule(), [{ ...ore, quantity: 4 }])).toBe(false);
  expect(couldGive(rule(), [{ ...ore, quantity: 0 }])).toBe(false);
  expect(couldGive(rule(), [{ ...ore, quantity: 1.5 }])).toBe(false);
  expect(couldGive(rule(), [{ item: "Gold", quantity: 1 }])).toBe(false);
  expect(couldGive(rule(), [ore, gem])).toBe(false);
  expect(couldGive(rule({ pick: "each" }), [ore, gem])).toBe(true);
  expect(couldGive(rule({ pick: "each" }), [gem, gem])).toBe(false);
  expect(couldGive(rule(), [])).toBe(false);
  expect(couldGive(rule({ pick: "each" }), [])).toBe(true);
  expect(couldGive(rule({ gives: [] }), [])).toBe(true);
});

describe("reading a rule set", () => {
  const { name, ...gathering } = ORIGINALS.gathering, { name: water, ...fishing } = ORIGINALS.fishing, { name: make, ...crafting } = ORIGINALS.crafting;
  const activities: Activity[] = [{ id: 1, name, builtin: "gathering", ...gathering }, { id: 2, name: water, builtin: "fishing", ...fishing }, { id: 3, name: make, builtin: "crafting", ...crafting }];
  const professions = [{ id: 4, name: "Mining", icon: null, description: "", kind: "primary" as const, start_skill: 1, ranks: DEFAULT_RANKS.slice(0, 1), gains: DEFAULT_GAINS, activities: [1] }];
  const known = { items: ["Copper Ore", "Malachite", "Pickaxe"], activities, professions };
  const read = (over: Record<string, unknown> = {}) => readRuleSet({ ...rule(), ...over }, known);
  const fieldsOf = (over: Record<string, unknown>) => {
    const answer = read(over);
    return answer.ok ? [] : Object.keys(answer.fields);
  };

  test("a good one is kept, items by their own spelling", () => {
    const answer = read({ tools: ["pickaxe"], gives: [{ item: "copper ore", chance: 100, min: 1, max: 2, skill: 0 }], xp: 12 });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer.rule.tools).toEqual(["Pickaxe"]);
    expect(answer.rule.gives).toEqual([{ item: "Copper Ore", chance: 100, min: 1, max: 2, skill: 0 }]);
    expect(answer.rule.xp).toBe(12);
  });

  test("with no profession there is no skill to need or gain", () => {
    const answer = read({ profession_id: null, required_skill: 60, colors: DEFAULT_GAINS });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer.rule).toMatchObject({ profession_id: null, required_skill: 0, colors: null });
  });

  test("what is wrong is said under its field", () => {
    const give = rule().gives[0]!;
    expect(fieldsOf({ name: "" })).toEqual(["name"]);
    expect(fieldsOf({ activity_id: 9 })).toEqual(["activity_id"]);
    expect(fieldsOf({ profession_id: 9 })).toEqual(["profession_id"]);
    expect(fieldsOf({ required_skill: 76 })).toEqual(["required_skill"]);
    expect(fieldsOf({ tools: ["Spoon"] })).toEqual(["tools.0"]);
    expect(fieldsOf({ tools: ["Pickaxe", "pickaxe"] })).toEqual(["tools.1"]);
    expect(fieldsOf({ gives: Array(13).fill(give) })).toEqual(["gives"]);
    expect(fieldsOf({ gives: [{ ...give, item: "Gold" }] })).toEqual(["gives.0.item"]);
    expect(fieldsOf({ gives: [give, give] })).toEqual(["gives.1.item"]);
    expect(fieldsOf({ gives: [{ ...give, chance: 0 }] })).toEqual(["gives.0.chance"]);
    expect(fieldsOf({ gives: [{ ...give, min: 3, max: 2 }] })).toEqual(["gives.0.max"]);
    expect(fieldsOf({ gives: [{ ...give, skill: 11 }] })).toEqual(["gives"]);
    expect(fieldsOf({ pick: "some" })).toEqual(["pick"]);
    expect(fieldsOf({ fail_chance: 101 })).toEqual(["fail_chance"]);
    expect(fieldsOf({ fail_until: -1 })).toEqual(["fail_until"]);
    expect(fieldsOf({ xp: -1 })).toEqual(["xp"]);
    expect(fieldsOf({ xp: 1_000_001 })).toEqual(["xp"]);
  });

  test("one of an activity on tiles is kept, and at a station there are none", () => {
    expect(read({ activity_id: 2 })).toMatchObject({ ok: true, rule: { activity_id: 2 } });
    expect(read({ activity_id: 3 })).toMatchObject({ ok: false, fields: { activity_id: "Crafting goes by recipes, not rule sets." } });
  });

  describe("for dead creatures", () => {
    const { name: skin, ...body } = { ...ORIGINALS.gathering, name: "Skin", where: "creatures" as const };
    const bodies = { ...known, activities: [...activities, { id: 5, name: skin, builtin: null, ...body }], creatures: [{ id: 30, name: "Old Grizzly" }] };
    const take = (creatures: unknown, over: Record<string, unknown> = {}) => readRuleSet({ ...rule(), activity_id: 5, creatures, ...over }, bodies);
    const wrongIn = (creatures: unknown, over?: Record<string, unknown>) => {
      const answer = take(creatures, over);
      return answer.ok ? [] : Object.keys(answer.fields);
    };

    test("says which, by type and level or by name, and what skill each level adds", () => {
      const answer = take({ types: [{ type: " Beast ", from: 1, to: 10 }], named: [30] }, { skill_per_level: 2.5 });
      expect(answer).toMatchObject({ ok: true, rule: { creatures: { types: [{ type: "beast", from: 1, to: 10 }], named: [30] }, skill_per_level: 2.5 } });
      expect(take(undefined)).toMatchObject({ ok: true, rule: { creatures: NO_CREATURES, skill_per_level: 0 } });
    });

    test("what is wrong is said under its field", () => {
      const beasts = { type: "beast", from: 1, to: 10 };
      expect(wrongIn({ types: [{ ...beasts, from: 11 }], named: [] })).toEqual(["creatures.types.0.to"]);
      expect(wrongIn({ types: [beasts, { type: "Beast", from: 10, to: 20 }], named: [] })).toEqual(["creatures.types.1.type"]);
      expect(wrongIn({ types: [beasts, { type: "beast", from: 11, to: 20 }], named: [] })).toEqual([]);
      expect(wrongIn({ types: [{ ...beasts, type: "" }], named: [] })).toEqual(["creatures.types.0.type"]);
      expect(wrongIn({ types: [], named: [31] })).toEqual(["creatures.named.0"]);
      expect(wrongIn({ types: [], named: [30, 30] })).toEqual(["creatures.named.1"]);
      expect(wrongIn(undefined, { skill_per_level: -1 })).toEqual(["skill_per_level"]);
    });

    test("one of an activity done elsewhere keeps none of it", () => {
      expect(read({ creatures: { types: [{ type: "beast", from: 1, to: 2 }], named: [] }, skill_per_level: 3 })).toMatchObject({ ok: true, rule: { creatures: NO_CREATURES, skill_per_level: 0 } });
    });
  });

  test("nothing given is allowed", () => {
    expect(read({ gives: [] }).ok).toBe(true);
  });
});

test("each level of a creature above the first asks for more skill, and moves where nothing fails as far", () => {
  const wolf = rule({ required_skill: 10, fail_until: 50, skill_per_level: 2.5 });
  expect([1, 2, 10].map((level) => forLevel(wolf, level)).map((r) => [r.required_skill, r.fail_until])).toEqual([[10, 50], [12, 52], [32, 72]]);
  expect(forLevel(rule(), 60)).toEqual(rule());
});
