import { beforeEach, describe, expect, test } from "bun:test";
import "./setup";
import { playSteps, type StepHooks } from "../socket/stepcast";
import { poseOf } from "../systems/activities/animations";
import type { CastStep, Step } from "../systems/activities/model";

// The steps of an activity, one cast bar after another: what is shown, and what breaks them off.

const step = (over: Partial<CastStep> = {}): Step => ({ kind: "cast", text: "Mining", ms: 1000, still: true, animation: "mine", face: false, ...over });
let player: any;
let seen: any[];
let during: Array<() => void>;
let online: boolean;
const hooks: StepHooks = {
  live: () => (online ? player : null),
  stunned: (who) => !!who.stunned,
  pose: async (who) => void seen.push(["pose", poseOf(who), who.location.position.direction]),
  bar: (_who, text, ms) => void seen.push(["bar", text, ms]),
  interrupt: async (who) => {
    who.casting = false;
    seen.push(["interrupt"]);
  },
  wait: async (ms) => {
    seen.push(["wait", ms]);
    during.shift()?.();
  },
  timing: () => {}, lag: () => 1000,
};
const play = (steps: Step[]) => playSteps(hooks, player, steps, { x: 0, y: 100 }, "gatherCastId");

beforeEach(() => {
  player = { id: "1", username: "hero", castId: 6, mounted: true, location: { map: "m", position: { x: 100, y: 100, direction: "down" } } };
  seen = [];
  during = [];
  online = true;
});

describe("a step played to its end", () => {
  test("draws the player at work, shows the bar, and draws them as they were", async () => {
    during = [() => {
      expect(player).toMatchObject({ casting: true, castId: 7, gatherCastId: 7, interruptableSpell: true, castOnSelf: true, mounted: false });
      expect(player.castingSpellId).toBeUndefined();
    }];
    expect(await play([step()])).toEqual({ player, failed: false });
    expect(seen).toEqual([["pose", "mine", "down"], ["bar", "Mining", 1000], ["wait", 1000], ["pose", false, "down"]]);
    expect(player).toMatchObject({ casting: false, interruptableSpell: false, gatherCastId: undefined, work: undefined });
  });

  test("the next one follows in the same cast", async () => {
    expect(await play([step(), step({ text: "Washing", ms: 500, animation: null })])).toEqual({ player, failed: false });
    expect(seen).toEqual([["pose", "mine", "down"], ["bar", "Mining", 1000], ["wait", 1000], ["pose", false, "down"], ["bar", "Washing", 500], ["wait", 500], ["pose", false, "down"]]);
    expect(player.castId).toBe(7);
  });

  test("the player turns to what they work on when it says so", async () => {
    await play([step({ face: true })]);
    expect(seen[0]).toEqual(["pose", "mine", "left"]);
  });

  test("one who may walk is not broken off by it, nor turned around", async () => {
    during = [() => {
      player.location.position.x = 130;
      expect(player.interruptableSpell).toBe(false);
    }];
    player.moving = true;
    expect(await play([step({ still: false, face: true })])).toEqual({ player, failed: false });
    expect(seen[0]).toEqual(["pose", "mine", "down"]);
  });
});

describe("a step broken off", () => {
  const broken = async (change: () => void, interrupted: boolean) => {
    during = [change];
    expect(await play([step(), step()])).toBeNull();
    expect(seen.filter(([what]) => what === "bar").length).toBe(1);
    expect(seen.some(([what]) => what === "interrupt")).toBe(interrupted);
  };
  test("by a step aside", () => broken(() => void (player.location.position.x += 1), true));
  test("by another map", () => broken(() => void (player.location.map = "n"), true));
  test("by death", () => broken(() => void (player.isDead = true), true));
  test("by a stun", () => broken(() => void (player.stunned = true), true));
  test("by another cast, which is left alone", () => broken(() => void (player.castId = 9), false));
  test("by a cast that was already broken", () => broken(() => void (player.casting = false), false));
  test("by leaving", () => broken(() => void (online = false), false));
  test("by another map even when they may walk", async () => {
    during = [() => void (player.location.map = "n")];
    expect(await play([step({ still: false })])).toBeNull();
  });
});
