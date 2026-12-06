import { describe, expect, test } from "bun:test";
import { fromRows, MAX_CHANGES, MAX_SOUND, mayEditTileSnow, readSnowChanges } from "../systems/tilesnowrules";

describe("snow tiles", () => {
  test("only map savers may change them", () => {
    expect(mayEditTileSnow(["server.admin"])).toBe(true);
    expect(mayEditTileSnow(["server.*"])).toBe(true);
    expect(mayEditTileSnow(["tools.tile_editor"])).toBe(false);
  });

  test("a save is made tidy: tileset in lower case, each tile once and in order", () => {
    expect(readSnowChanges({ changes: [{ tileset: " Grass ", ids: [9, 2, 9], snow: true }] }))
      .toEqual({ changes: [{ tileset: "grass", ids: [2, 9], snow: true }] });
    expect(readSnowChanges({ changes: [{ tileset: "grass", ids: [1], snow: false }] }))
      .toEqual({ changes: [{ tileset: "grass", ids: [1], snow: false }] });
  });

  test("a save must say whether snow settles, and bad tilesets, tile ids and too many changes are refused", () => {
    const bad = (raw: unknown) => "error" in readSnowChanges(raw);
    expect(bad({ changes: [{ tileset: "grass", ids: [1] }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [1], snow: "yes" }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "", ids: [1], snow: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "a/b", ids: [1], snow: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [], snow: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [-1], snow: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [1.5], snow: true }] })).toBe(true);
    expect(bad({ changes: [] })).toBe(true);
    expect(bad({ changes: Array.from({ length: MAX_CHANGES + 1 }, () => ({ tileset: "grass", ids: [1], snow: true })) })).toBe(true);
  });

  test("a save may set the footstep sound on snow, with tiles or alone; empty clears it", () => {
    expect(readSnowChanges({ footstep: " Snow_Step.mp3 " })).toEqual({ changes: [], footstep: "snow_step.mp3" });
    expect(readSnowChanges({ footstep: "" })).toEqual({ changes: [], footstep: "" });
    expect(readSnowChanges({ changes: [{ tileset: "grass", ids: [1], snow: true }], footstep: "crunch.ogg" }))
      .toEqual({ changes: [{ tileset: "grass", ids: [1], snow: true }], footstep: "crunch.ogg" });
    // (a save of tiles only says nothing of the sound)
    expect(readSnowChanges({ changes: [{ tileset: "grass", ids: [1], snow: true }] })).not.toHaveProperty("footstep");
    const bad = (raw: unknown) => "error" in readSnowChanges(raw);
    expect(bad({ footstep: 5 })).toBe(true);
    expect(bad({ footstep: "../secret" })).toBe(true);
    expect(bad({ footstep: "a".repeat(MAX_SOUND + 1) })).toBe(true);
    expect(bad({})).toBe(true);
  });

  test("the rows read as one list per tileset, each tile once and in order", () => {
    expect(fromRows([
      { tileset: "Grass", tile_id: 5 }, { tileset: "grass", tile_id: 1 }, { tileset: "grass", tile_id: 5 }, { tileset: "town", tile_id: 0 },
    ])).toEqual({ grass: [1, 5], town: [0] });
  });
});
