import { describe, expect, test } from "bun:test";
import "./setup";
import { animationChoices, playerAnimation, poseOf } from "../systems/activities/animations";

// How a player at work is drawn: the animation of their step, or the casting one, for everyone who sees them.

describe("the animation of a pose", () => {
  test("is named for standing, walking and riding as it always was", () => {
    expect(playerAnimation("down", false)).toBe("player_idle_down.png");
    expect(playerAnimation("left", true)).toBe("player_walk_left.png");
    expect(playerAnimation("up", true, true, "horse")).toBe("mount_horse_walk_up.png");
    expect(playerAnimation("up", false, true)).toBe("mount_unicorn_idle_up.png");
    expect(playerAnimation("sideways", false)).toBe("player_idle_down.png");
  });

  test("casting stands and walks, and goes before the mount", () => {
    expect(playerAnimation("down", false, false, undefined, true)).toBe("player_cast_idle_down.png");
    expect(playerAnimation("down", true, true, "horse", true)).toBe("player_cast_walk_down.png");
  });

  test("an animation of its own plays as it is, and a pair by whether they walk", () => {
    expect(playerAnimation("left", false, false, undefined, "mine")).toBe("player_mine_left.png");
    expect(playerAnimation("up", true, false, undefined, "dig_*")).toBe("player_dig_walk_up.png");
    expect(playerAnimation("up", false, false, undefined, "cast_*")).toBe("player_cast_idle_up.png");
  });
});

describe("the pose of a player", () => {
  const working = { casting: true, castId: 4, work: { castId: 4, animation: "mine" } };
  test("is that of their step while it is the cast they are in", () => {
    expect(poseOf(working)).toBe("mine");
    expect(poseOf({ ...working, casting: false })).toBe(false);
  });
  test("is none for a step with no animation", () => {
    expect(poseOf({ ...working, work: { castId: 4, animation: null } })).toBe(false);
  });
  test("a spell cast after work is casting", () => {
    expect(poseOf({ ...working, castId: 5 })).toBe(true);
    expect(poseOf({ casting: true, castId: 1 })).toBe(true);
    expect(poseOf({})).toBe(false);
    expect(poseOf(undefined)).toBe(false);
  });
  test("a player of another server has the pose that server says", () => {
    expect(poseOf({ remote: true, casting: true, pose: "mine" })).toBe("mine");
    expect(poseOf({ remote: true, casting: true, pose: false })).toBe(false);
    expect(poseOf({ remote: true, casting: true })).toBe(true);
  });
});

test("the animations to pick are those of the sheet, a pair once, with no standing, walking or riding", () => {
  const sheet = { animations: { idle: {}, walk: {}, mount_idle: {}, mount_walk: {}, cast_idle: {}, cast_walk: {}, mine: {}, dig_idle: {}, dig_walk: {}, kneel_idle: {} } };
  expect(animationChoices(sheet)).toEqual([
    { value: "cast_*", label: "Cast" }, { value: "dig_*", label: "Dig" }, { value: "kneel_idle", label: "Kneel Idle" }, { value: "mine", label: "Mine" },
  ]);
  expect(animationChoices(null)).toEqual([{ value: "cast_*", label: "Cast" }]);
});

test("every place that draws a player asks for their pose", async () => {
  for (const file of ["receiver", "aoi", "summonmove", "summonstones", "handlers/combat", "handlers/commands", "handlers/items", "handlers/movement", "handlers/social"]) {
    const source = await Bun.file(new URL(`../socket/${file}.ts`, import.meta.url)).text();
    const calls = [...source.matchAll(/(?:getAnimationNameForDirection|sendPositionAnimation)\(([\s\S]*?)\);/g)].map((match) => match[1]!);
    expect(calls.filter((call) => /\.casting\b/.test(call))).toEqual([]);
    expect(source).not.toContain('"cast_walk"');
  }
  expect(await Bun.file(new URL("../cluster/kinds/players.ts", import.meta.url)).text()).toContain("pose: poseOf(player)");
});
