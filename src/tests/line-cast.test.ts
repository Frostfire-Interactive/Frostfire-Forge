import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import "./setup";
import { castingLine, checkLines, dropLine, forgetLine, landLine, reelLine } from "../socket/linecast";
import { playSteps, type Played } from "../socket/stepcast";
import { ORIGINALS, type Activity, type CastStep, type LineStep, type Step } from "../systems/activities/model";
import { handClock, scene } from "./line-helpers";

// The line step: something bites, it is reeled in within its time and landed, and what ends it before that.

const step: LineStep = { kind: "line", animation: "cast_*", face: true, bite_from: 3000, bite_to: 10_000, react: 5000, reel_from: 1000, reel_to: 60_000, walk: 64 };
const bar = (over: Partial<CastStep> = {}): Step => ({ kind: "cast", text: "Cleaning", ms: 500, still: true, animation: null, face: false, ...over });
const ROD = "Wooden Fishing Rod";
let clock: ReturnType<typeof handClock>, at: ReturnType<typeof scene>;
let missed: number, outcome: Played | null | undefined;

const cast = async (steps: Step[] = [step], activity: Partial<Activity> = {}) => {
  const run = { hooks: at.hooks, activity: { id: 2, builtin: "fishing" as const, ...ORIGINALS.fishing, steps, ...activity }, tool: ROD, missed: () => void missed++ };
  playSteps(at.hooks, at.player, steps, { x: 100, y: 100 }, "gatherCastId", run).then((value) => { outcome = value; });
  await clock.settled();
};
const states = () => at.seen.map(([what, text]) => (what === "say" ? text : what));

beforeEach(() => {
  clock = handClock();
  at = scene(clock);
  missed = 0;
  outcome = undefined;
});
afterEach(() => forgetLine("1"));

describe("a catch", () => {
  test("is bitten within its time, reeled in and landed", async () => {
    await cast([{ ...step, bite_from: 3000, bite_to: 3000 }]);
    await clock.pass(2999);
    expect(states()).toEqual(["cast"]);
    await clock.pass(1);
    expect(states()).toEqual(["cast", "bite"]);
    reelLine("1");
    await clock.pass(1500);
    landLine("1");
    await clock.settled();
    expect(states()).toEqual(["cast", "bite", "reel"]);
    expect(outcome).toMatchObject({ player: at.player, failed: false });
    expect(castingLine(at.player)).toBe(true);
    outcome!.end!({ item: "Trout" });
    await clock.settled();
    expect(states().at(-1)).toBe("catch");
    await clock.pass(949);
    expect(at.player.casting).toBe(true);
    await clock.pass(1);
    expect(at.player).toMatchObject({ casting: false, lineCastId: undefined, work: undefined });
  });

  test("bites between the shortest and the longest wait", async () => {
    await cast();
    await clock.pass(2999);
    expect(states()).toEqual(["cast"]);
    await clock.pass(7001);
    expect(states().slice(0, 2)).toEqual(["cast", "bite"]);
  });

  test("landed too soon comes in when the shortest reel is over, and only once", async () => {
    await cast([{ ...step, bite_to: 3000 }]);
    await clock.pass(3000);
    landLine("1");
    landLine("1");
    await clock.pass(999);
    expect(outcome).toBeUndefined();
    await clock.pass(1);
    expect(outcome).toMatchObject({ failed: false });
    expect(states()).toEqual(["cast", "bite", "reel"]);
  });

  test("a land or a reel with no bite does nothing", async () => {
    await cast();
    landLine("1");
    reelLine("1");
    await clock.pass(2000);
    expect(states()).toEqual(["cast"]);
    expect(outcome).toBeUndefined();
  });
});

describe("a catch that gets away", () => {
  test("missed, it is said, settled anew, and waited for again", async () => {
    await cast([{ ...step, bite_to: 3000 }]);
    await clock.pass(8000);
    expect(states()).toEqual(["cast", "bite", "The fish got away.", "escape"]);
    expect(missed).toBe(1);
    landLine("1");
    await clock.pass(3000);
    expect(states().at(-1)).toBe("bite");
    reelLine("1");
    await clock.pass(5000);
    expect(missed).toBe(1);
  });

  test("held too long, the try fails", async () => {
    await cast([{ ...step, bite_to: 3000 }]);
    await clock.pass(3000);
    reelLine("1");
    await clock.pass(59_999);
    expect(outcome).toBeUndefined();
    await clock.pass(1);
    expect(outcome).toMatchObject({ failed: true });
    outcome!.end!(null);
    await clock.pass(700);
    expect(states().at(-1)).toBe("end");
    expect(at.player.casting).toBe(false);
  });
});

describe("a line left", () => {
  const gone = async (change: () => void, said: string | null) => {
    await cast();
    change();
    checkLines();
    await clock.settled();
    expect(states()).toEqual(["cast", ...(said ? [said] : []), "end"]);
    expect(outcome).toBeNull();
    expect(at.player.casting).toBe(false);
  };
  test("by walking too far", () => gone(() => void (at.player.location.position.x += 65), "You walked too far from your line."));
  test("by putting the tool away", () => gone(() => void (at.player.equipment.weapon = "Sword"), "You put away your Wooden Fishing Rod."));
  test("by another map", () => gone(() => void (at.player.location.map = "cave"), "You walked too far from your line."));

  test("not by walking a little, which does not turn them around", async () => {
    await cast();
    expect(at.player).toMatchObject({ castOnSelf: false, interruptableSpell: false });
    expect(at.player.location.position.direction).toBe("down");
    at.player.location.position.x += 64;
    checkLines();
    await clock.pass(3000);
    expect(outcome).toBeUndefined();
    expect(at.player.casting).toBe(true);
  });

  test("not by putting away a tool that need only be in the bags", async () => {
    await cast([step], { tool: "bags" });
    at.player.equipment.weapon = null;
    checkLines();
    expect(castingLine(at.player)).toBe(true);
  });

  test("brought in by the player, who stays drawn as they were while it comes", async () => {
    await cast();
    dropLine("1");
    await clock.pass(699);
    expect(states()).toEqual(["cast", "end"]);
    expect(outcome).toBeNull();
    expect(at.player.casting).toBe(true);
    await clock.pass(1);
    expect(at.player.casting).toBe(false);
  });

  test("a stun or a death as it lands breaks it", async () => {
    for (const change of [{ stunned: true }, { stunned: false, isDead: true }]) {
      Object.assign(at.player, { casting: false });
      at.seen.length = 0;
      await cast([{ ...step, bite_to: 3000 }]);
      await clock.pass(3000);
      Object.assign(at.player, change);
      landLine("1");
      await clock.pass(1000);
      expect(states()).toEqual(["cast", "bite", "reel", "interrupt"]);
      expect(outcome).toBeNull();
    }
  });

  test("of one who left, nothing is shown and nothing comes", async () => {
    await cast();
    at.world.online = false;
    checkLines();
    await clock.pass(20_000);
    expect(states()).toEqual(["cast"]);
    expect(outcome).toBeNull();
  });

  test("a new cast in its place is not ended by the old one", async () => {
    await cast();
    dropLine("1");
    await cast([{ ...step, bite_to: 3000 }]);
    await clock.pass(2000);
    expect(castingLine(at.player)).toBe(true);
    expect(states()).toEqual(["cast", "end", "cast"]);
  });
});

describe("with cast bars", () => {
  const quick: LineStep = { ...step, bite_to: 3000 };
  test("before it", async () => {
    await cast([bar({ text: "Baiting" }), quick]);
    expect(castingLine(at.player)).toBe(false);
    await clock.pass(500);
    expect(castingLine(at.player)).toBe(true);
    await clock.pass(3000);
    landLine("1");
    await clock.pass(1000);
    expect(states()).toEqual(["bar", "cast", "bite", "reel"]);
    expect(outcome?.end).toBeDefined();
  });

  test("after it, where the line is in and a click does not cast again", async () => {
    await cast([quick, bar()]);
    await clock.pass(3000);
    landLine("1");
    await clock.pass(1000);
    expect(states()).toEqual(["cast", "bite", "reel", "end", "bar"]);
    expect(outcome).toBeUndefined();
    expect(castingLine(at.player)).toBe(false);
    await clock.pass(500);
    expect(outcome).toEqual({ player: at.player, failed: false });
    expect(at.player.casting).toBe(false);
  });
});
