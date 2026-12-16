// Shared by the gathering tests: a grid of 32 px tiles and a random that repeats. Not a test file itself.
import { ORIGINALS, type Activity } from "../systems/activities/model";
import type { RuleSet } from "../systems/activities/rulesets";
import type { Play } from "../systems/gathering/service";
import type { GatherGrid, Rng } from "../systems/gathering/types";

/** Every tile walkable except those in `blocked` ("tx,ty"). */
export function openGrid(blocked: Set<string> = new Set(), tile = 32): GatherGrid {
  return {
    tileOf: (p) => ({ tx: Math.floor(p.x / tile), ty: Math.floor(p.y / tile) }),
    anchorOfTile: (tx, ty) => ({ x: tx * tile + tile / 2, y: ty * tile + tile / 2 }),
    isWalkable: (x, y) => !blocked.has(`${Math.floor(x / tile)},${Math.floor(y / tile)}`),
  };
}

/** No tile walkable. */
export function closedGrid(): GatherGrid {
  return { ...openGrid(), isWalkable: () => false };
}

/** The same numbers in [0, 1) every run (Park-Miller). */
export function seeded(seed = 1): Rng {
  let state = seed;
  return () => {
    state = (state * 16807) % 2147483647;
    return (state - 1) / 2147483646;
  };
}

/** Gathering as it is to begin with, giving 2 to 4 Copper Ore to anyone. */
export function playing(rule: Partial<RuleSet> = {}, activity: Partial<Activity> = {}): Play {
  return {
    activity: { ...ORIGINALS.gathering, id: 1, builtin: "gathering", ...activity },
    rule: {
      id: 1, name: "Copper Ore", activity_id: 1, profession_id: null, required_skill: 0, tools: [], gives: [{ item: "Copper Ore", chance: 100, min: 2, max: 4, skill: 0 }],
      pick: "one", fail_chance: 0, fail_until: 0, colors: null, xp: 0, xp_gray: true, creatures: { types: [], named: [] }, skill_per_level: 0, ...rule,
    },
  };
}
