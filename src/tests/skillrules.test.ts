import { describe, expect, test } from "bun:test";
import { DEFAULT_GAINS, DEFAULT_RANKS, capOf, colorAt, pointsFor, readGains, readRanks, type Gains, type Rank } from "../systems/skillrules";

// The rules of profession skill: what ranks allow, the color of a thing at a skill, and what a try at it gives.

const rank = (over: Partial<Rank> = {}): Rank => ({ name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0, ...over });

describe("the most skill a player can have", () => {
  const ranks = [rank(), rank({ raise: 75 }), rank({ raise: 50 })];
  test("is the sum of what their ranks raise it by", () => {
    expect(capOf(ranks, 0)).toBe(0);
    expect(capOf(ranks, 2)).toBe(150);
  });

  test("more ranks trained than there are now count as all of them", () => {
    expect(capOf(ranks, 9)).toBe(200);
    expect(capOf([], 3)).toBe(0);
  });
});

describe("the color of a recipe", () => {
  test("goes by how far the skill is past what it needs", () => {
    const at = (skill: number) => colorAt(DEFAULT_GAINS, 50, skill);
    expect([50, 69, 70, 79, 80, 89, 90, 500].map(at)).toEqual(["orange", "orange", "yellow", "yellow", "green", "green", "gray", "gray"]);
  });
});

describe("the points a try gives", () => {
  const points = (skill: number, roll: number, cap = 300, gains: Gains = DEFAULT_GAINS) => pointsFor(gains, 50, skill, cap, roll);
  test("by the color's chance", () => {
    expect(points(50, 0.999)).toBe(1);
    expect(points(70, 0.74)).toBe(1);
    expect(points(70, 0.75)).toBe(0);
    expect(points(90, 0)).toBe(0);
  });

  test("none at the cap or over it, and never past it", () => {
    expect(points(75, 0, 75)).toBe(0);
    expect(points(120, 0, 75)).toBe(0);
    const five: Gains = { ...DEFAULT_GAINS, orange: { after: 0, chance: 100, points: 5 } };
    expect(points(60, 0, 75, five)).toBe(5);
    expect(points(60, 0, 61, five)).toBe(1);
  });
});

describe("reading a profession's ranks", () => {
  test("the filled in ones are accepted as they are", () => {
    expect(readRanks(DEFAULT_RANKS)).toEqual({ ok: true, ranks: DEFAULT_RANKS });
  });

  test("the first rank needs no skill, whatever is sent", () => {
    const read = readRanks([rank({ skill: 40 })]);
    expect(read.ok && read.ranks[0]!.skill).toBe(0);
  });

  test("refuses none, too many, a rank with no name and one that raises nothing", () => {
    expect(readRanks([])).toEqual({ ok: false, message: "A profession needs at least one rank." });
    expect(readRanks("x")).toEqual({ ok: false, message: "A profession needs at least one rank." });
    expect(readRanks(Array.from({ length: 51 }, () => rank()))).toEqual({ ok: false, message: "A profession has at most 50 ranks." });
    expect(readRanks([rank({ name: "  " })])).toEqual({ ok: false, message: "Rank 1 needs a name." });
    expect(readRanks([rank({ raise: 0 })])).toEqual({ ok: false, message: "Apprentice must raise the skill by 1 to 100000." });
    expect(readRanks([rank({ raise: 1.5 })])).toEqual({ ok: false, message: "Apprentice must raise the skill by 1 to 100000." });
    expect(readRanks([rank({ level: 0 })])).toEqual({ ok: false, message: "Apprentice needs a character level of 1 to 10000." });
    expect(readRanks([rank({ cost: -1 })])).toEqual({ ok: false, message: "What Apprentice costs is not an amount of coin." });
  });

  test("refuses a rank that needs more skill than the ranks before it reach", () => {
    expect(readRanks([rank(), rank({ name: "Journeyman", skill: 75 })]).ok).toBe(true);
    expect(readRanks([rank(), rank({ name: "Journeyman", skill: 80 })])).toEqual({ ok: false, message: "Journeyman needs 80 skill, but the ranks before it only reach 75." });
  });
});

describe("reading skill gains", () => {
  test("the filled in ones are accepted, and orange always begins at once", () => {
    expect(readGains(DEFAULT_GAINS)).toEqual({ ok: true, gains: DEFAULT_GAINS });
    const read = readGains({ ...DEFAULT_GAINS, orange: { after: 9, chance: 100, points: 1 } });
    expect(read.ok && read.gains.orange.after).toBe(0);
  });

  test("refuses colors out of order, a chance that is none and a color left out", () => {
    expect(readGains({ ...DEFAULT_GAINS, green: { after: 10, chance: 25, points: 1 } })).toEqual({ ok: false, message: "Colors must begin in order." });
    expect(readGains({ ...DEFAULT_GAINS, yellow: { after: 20, chance: 101, points: 1 } })).toEqual({ ok: false, message: "The chance of yellow is 0 to 100." });
    expect(readGains({ ...DEFAULT_GAINS, yellow: { after: 20, chance: 75, points: -1 } })).toEqual({ ok: false, message: "The points of yellow are 0 to 1000." });
    expect(readGains({ orange: DEFAULT_GAINS.orange })).toEqual({ ok: false, message: "The skill gain of yellow is missing." });
    expect(readGains(null)).toEqual({ ok: false, message: "The skill gain of orange is missing." });
  });
});
