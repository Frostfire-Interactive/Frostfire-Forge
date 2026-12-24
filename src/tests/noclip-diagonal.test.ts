import { expect, test } from "bun:test";
import { slideStep } from "../systems/stepslide";

// A wall along y < 0: a step that ends above the line runs into it.
const wall = (_x: number, y: number) => (y < 0 ? { value: true, reason: "tile_collision" } : { value: false });
const start = { x: 100, y: 0 };
const upright = { x: 106, y: -6 };

test("a diagonal step into a wall slides a player along it", () => {
  const step = slideStep(start, upright, 6, -6, false, wall);
  expect({ x: step.x, y: step.y, dropped: step.dropped }).toEqual({ x: 106, y: 0, dropped: "y" });
  expect(step.collision?.value).toBe(false);
});

test("a noclip player goes on through a wall on a diagonal", () => {
  const step = slideStep(start, upright, 6, -6, true, wall);
  expect({ x: step.x, y: step.y, dropped: step.dropped }).toEqual({ x: 106, y: -6, dropped: null });
});

test("a straight step into a wall is not slid", () => {
  const step = slideStep(start, { x: 100, y: -6 }, 0, -6, false, wall);
  expect({ x: step.x, y: step.y, dropped: step.dropped }).toEqual({ x: 100, y: 0, dropped: null });
  expect(step.moved).toBe(false);
  expect(step.collision?.value).toBe(true);
});

test("a step that ends in a wall goes up to it, whatever its length", () => {
  for (const from of [1, 2, 3, 5]) {
    const step = slideStep({ x: 100, y: from }, { x: 100, y: from - 6 }, 0, -6, false, wall);
    expect({ x: step.x, y: step.y, moved: step.moved, hit: step.collision?.value }).toEqual({ x: 100, y: 0, moved: true, hit: true });
  }
});

test("a diagonal slides along the wall and goes up to it at once", () => {
  const step = slideStep({ x: 100, y: 4 }, { x: 106, y: -2 }, 6, -6, false, wall);
  expect({ x: step.x, y: step.y, dropped: step.dropped, hit: step.collision?.value }).toEqual({ x: 106, y: 0, dropped: "y", hit: false });
});

test("a diagonal into a corner goes up to both walls and stops there", () => {
  const corner = (x: number, y: number) => (y < 0 || x > 103 ? { value: true, reason: "tile_collision" } : { value: false });
  const step = slideStep({ x: 100, y: 4 }, { x: 106, y: -2 }, 6, -6, false, corner);
  expect({ x: step.x, y: step.y, moved: step.moved, hit: step.collision?.value }).toEqual({ x: 103, y: 0, moved: true, hit: false });
  const next = slideStep({ x: 103, y: 0 }, { x: 109, y: -6 }, 6, -6, false, corner);
  expect({ x: next.x, y: next.y, moved: next.moved, hit: next.collision?.value }).toEqual({ x: 103, y: 0, moved: false, hit: true });
});

test("early in a turn along a wall, with less than a px of the new way, the walk is not ended", () => {
  const step = slideStep({ x: 100, y: 0 }, { x: 100, y: -3 }, 0.3, -2.7, false, wall);
  expect({ x: step.x, y: step.y, hit: step.collision?.value, dropped: step.dropped }).toEqual({ x: 100, y: 0, hit: false, dropped: "y" });
});

test("a warp in the way is taken where it is, not walked up to", () => {
  const warp = (_x: number, y: number) => (y < 0 ? { value: true, reason: "warp_collision" } : { value: false });
  const step = slideStep({ x: 100, y: 4 }, { x: 100, y: -2 }, 0, -6, false, warp);
  expect({ y: step.y, reason: step.collision?.reason, moved: step.moved }).toEqual({ y: -2, reason: "warp_collision", moved: false });
});
