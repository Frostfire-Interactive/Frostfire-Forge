import { expect, test } from "bun:test";
import { ghostSight, inSight } from "../systems/ghostsight";
import { setting } from "../systems/gamesettings/store";

const radius = setting("ghostSightRadius");

const ghost = (corpseMap: string, map = "overworld") => ({
  isGhost: true,
  location: { map: `${map}.json`, position: { x: 5000, y: 5000 } },
  corpse: { map: corpseMap, x: 1000, y: 1000 },
});

test("a living player is not held back", () => {
  expect(ghostSight({ isGhost: false, corpse: { map: "overworld", x: 0, y: 0 } })).toBeNull();
  expect(inSight(null, 99999, 99999)).toBe(true);
});

test("a ghost sees only round its body, not round itself", () => {
  const sight = ghostSight(ghost("overworld"));
  expect(sight).not.toBeNull();
  expect(inSight(sight, 1000 + radius - 1, 1000)).toBe(true);
  expect(inSight(sight, 1000 + radius + 1, 1000)).toBe(false);
  // Next to the ghost, far from the body: hidden.
  expect(inSight(sight, 5000, 5000)).toBe(false);
});

test("a ghost whose body is on another map sees nothing", () => {
  const sight = ghostSight(ghost("underworld"));
  expect(inSight(sight, 1000, 1000)).toBe(false);
  expect(inSight(sight, 0, 0)).toBe(false);
});

test("a ghost with no body known is not held back", () => {
  expect(ghostSight({ isGhost: true, location: { map: "overworld" }, corpse: null })).toBeNull();
});
