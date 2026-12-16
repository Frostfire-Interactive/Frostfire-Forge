import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import "./setup";
import { checkBars, forgetBar, markerAt, pressBar } from "../socket/timingcast";
import { playSteps, type Played } from "../socket/stepcast";
import { TIMING, type CastStep, type Step, type TimingStep } from "../systems/activities/model";
import { handClock, scene } from "./line-helpers";

// The timing bar step: a marker runs back and forth, and the player presses while it is in the zone.

// With every roll 0.5 the zone is the middle fifth, where the marker is from 480 to 720 ms after a round is shown.
const step: TimingStep = { ...TIMING, face: false };
const IN = 600, OUT = 100;
const bar = (over: Partial<CastStep> = {}): Step => ({ kind: "cast", text: "Washing", ms: 500, still: true, animation: null, face: false, ...over });
let clock: ReturnType<typeof handClock>, at: ReturnType<typeof scene>;
let outcome: Played | null | undefined, roll: number;
let random: ReturnType<typeof spyOn>;

const play = async (steps: Step[] = [step]) => {
  playSteps(at.hooks, at.player, steps, { x: 100, y: 100 }, "gatherCastId").then((value) => { outcome = value; });
  await clock.settled();
};
const news = () => at.bars.at(-1)!;
/** Presses `ms` into the round shown now, which arrives `late` after that. */
const press = async (ms: number, late = 0) => {
  const { round } = news();
  await clock.pass(ms + late);
  pressBar("1", { round, ms });
  await clock.settled();
};

beforeEach(() => {
  clock = handClock();
  at = scene(clock);
  outcome = undefined;
  roll = 0.5;
  random = spyOn(Math, "random").mockImplementation(() => roll);
});
afterEach(() => {
  forgetBar("1");
  random.mockRestore();
});

test("the marker goes there and back", () => {
  expect([0, 600, 1200, 1800, 2400, 3000].map((ms) => markerAt(ms, 1200))).toEqual([0, 0.5, 1, 0.5, 0, 0.5]);
});

describe("a round", () => {
  test("is shown with all the player needs to see", async () => {
    await play();
    expect(news()).toEqual({ state: "round", text: "Steady", round: 1, at: 0.5, size: 0.2, cross: 1200, ms: 10_000, hits: 0, need: 3, left: 1, last: null });
    expect(at.player).toMatchObject({ casting: true, interruptableSpell: true, lineCastId: undefined, work: { animation: "cast_*" } });
  });

  test("three hits end it well, each with the zone somewhere else on the bar", async () => {
    await play();
    for (const next of [0, 0.999]) {
      roll = next;
      await press(IN);
      const { at: middle, size } = news() as { at: number; size: number };
      expect(middle - size / 2).toBeGreaterThanOrEqual(0);
      expect(middle + size / 2).toBeLessThanOrEqual(1);
      expect(news()).toMatchObject({ last: "hit", hits: next ? 2 : 1 });
      // the first zone is at the very start of the bar
      if (next === 0) { roll = 0.5; await press(50); expect(news().hits).toBe(2); await press(IN); break; }
    }
    expect(news()).toEqual({ state: "end", ok: true, last: "hit" });
    expect(outcome).toEqual({ player: at.player, failed: false });
    expect(at.player.casting).toBe(false);
  });

  test("a miss more than allowed fails it", async () => {
    await play();
    await press(OUT);
    expect(news()).toMatchObject({ round: 2, last: "miss", left: 0, hits: 0 });
    await press(OUT);
    expect(news()).toEqual({ state: "end", ok: false, last: "miss" });
    expect(outcome).toEqual({ player: at.player, failed: true });
    expect(at.player).toMatchObject({ casting: false, work: undefined });
  });

  test("no press in its time is a miss", async () => {
    await play();
    await clock.pass(10_999);
    expect(news().round).toBe(1);
    await clock.pass(1);
    expect(news()).toMatchObject({ round: 2, last: "miss" });
  });
});

describe("a press", () => {
  const judged = async (ms: unknown, after: number) => {
    await play();
    await clock.pass(after);
    pressBar("1", { round: 1, ms });
    await clock.settled();
    return news().last;
  };
  test("counts when it was made, though it comes in late", async () => expect(await judged(IN, IN + 800)).toBe("hit"));
  test("is a miss when it comes in later than any connection is slow", async () => expect(await judged(IN, IN + 1200)).toBe("miss"));
  test("from a time that has not come is a miss", async () => expect(await judged(IN, 200)).toBe("miss"));
  test("with no time is a miss", async () => expect(await judged("now", IN)).toBe("miss"));
  test("from after the round is a miss", async () => expect(await judged(10_200, 10_300)).toBe("miss"));

  test("of another round, or a second one, is left out", async () => {
    await play();
    await clock.pass(IN);
    pressBar("1", { round: 7, ms: IN });
    expect(news().round).toBe(1);
    pressBar("1", { round: 1, ms: IN });
    pressBar("1", { round: 1, ms: IN });
    await clock.settled();
    pressBar("1", { round: 1, ms: IN });
    await clock.settled();
    expect(news()).toMatchObject({ round: 2, hits: 1 });
    pressBar("2", { round: 2, ms: 0 });
    pressBar("1", null);
    await clock.settled();
    expect(news().round).toBe(2);
  });
});

describe("what breaks it off", () => {
  const broken = (name: string, change: () => void) => test(name, async () => {
    await play([step, bar()]);
    change();
    checkBars();
    await clock.settled();
    expect(outcome).toBeNull();
    expect(news()).toEqual({ state: "end", ok: false, last: null });
    expect(at.player.casting).not.toBe(true);
    expect(at.seen.filter(([what]) => what === "bar")).toEqual([]);
  });
  broken("a step", () => void at.player.location.position.x++);
  broken("another map", () => void (at.player.location.map = "cave"));
  broken("death", () => void (at.player.isDead = true));
  broken("a stun", () => void (at.player.stunned = true));
  broken("a broken cast", () => void (at.player.casting = false));
  test("leaving", async () => {
    await play();
    at.world.online = false;
    forgetBar("1");
    await clock.settled();
    expect(outcome).toBeNull();
  });
  test("another cast, which is left alone", async () => {
    await play();
    at.player.castId++;
    checkBars();
    await clock.settled();
    expect(outcome).toBeNull();
    expect(at.player.casting).toBe(true);
  });
});

test("it stands among other steps, and a failed one ends the try there", async () => {
  await play([bar(), { ...step, hits: 1, misses: 0 }, bar({ text: "Drying" })]);
  await clock.pass(500);
  await press(IN);
  await clock.pass(500);
  expect(at.seen.filter(([what]) => what === "bar").map(([, text]) => text)).toEqual(["Washing", "Drying"]);
  expect(outcome).toMatchObject({ failed: false });
  await play([bar(), { ...step, misses: 0 }, bar({ text: "Drying" })]);
  await clock.pass(500);
  await press(OUT);
  expect(outcome).toMatchObject({ failed: true });
  expect(at.seen.filter(([what]) => what === "bar").length).toBe(3);
});
