import { describe, expect, test } from "bun:test";
import { findWalkParts } from "../modules/walkparts";

/** A world drawn in text: "." is open ground, anything else is solid. */
const world = (rows: string[]) => ({ width: rows[0]!.length, height: rows.length, isSet: (x: number, y: number) => (rows[y]?.[x] === "." ? 0 : 1) });

describe("the parts of a world's open ground", () => {
  test("ground joined round a wall is one part, ground with no way to it another", async () => {
    const parts = await findWalkParts(world([
      "....................",
      "..########..........",
      "..#......#..........",
      "..#......#..........",
      "..#......#..........",
      "..#......#..........",
      "..#......#..........",
      "..#......#..........",
      "..########..........",
      "....................",
    ]));
    const outside = parts.near(16, 5);
    expect(outside).toBe(0);
    expect(parts.near(0, 9)).toBe(outside);
    expect(parts.near(6, 5)).toBe(2 * 20 + 3);
  });

  test("two arms that meet only at their foot are one part", async () => {
    const parts = await findWalkParts(world([".#######.", ".#######.", ".#######.", ".#######.", "........."]));
    expect(parts.near(0, 0)).toBe(0);
    expect(parts.near(8, 0)).toBe(0);
  });

  test("tiles that touch only at a corner are not joined", async () => {
    const parts = await findWalkParts(world([
      "......######",
      "......######",
      "......######",
      "......######",
      "######......",
      "######......",
      "######......",
      "######......",
    ]));
    expect(parts.near(1, 0)).toBe(0);
    expect(parts.near(11, 7)).toBe(4 * 12 + 6);
  });

  test("a point on a solid tile is in the part beside it, and one with nothing near in none", async () => {
    const parts = await findWalkParts(world(["..########", "..########", "..########"]));
    expect(parts.near(3, 1)).toBe(0);
    expect(parts.near(9, 1)).toBeNull();
    expect(parts.near(-20, 1)).toBeNull();
  });

  test("a gap between two crates is not taken for the place it is in", async () => {
    const parts = await findWalkParts(world([".........", "..###....", "..#.#....", "..###....", "........."]));
    expect(parts.near(3, 2)).toBe(0);
  });
});
