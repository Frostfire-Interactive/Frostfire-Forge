import { describe, expect, test } from "bun:test";
import { fromRows, MAX_CHANGES, mayEditTileWaves, readWaveChanges } from "../systems/tilewaverules";

describe("waving tiles", () => {
  test("only map savers may change them", () => {
    expect(mayEditTileWaves(["server.admin"])).toBe(true);
    expect(mayEditTileWaves(["server.*"])).toBe(true);
    expect(mayEditTileWaves(["tools.tile_editor"])).toBe(false);
  });

  test("a save is made tidy: tileset and style in lower case, each tile once and in order", () => {
    const read = readWaveChanges({ changes: [{ tileset: " Trees ", ids: [9, 2, 9], wave: { style: "Sway", strength: 60 } }] });
    expect(read).toEqual({ changes: [{ tileset: "trees", ids: [2, 9], wave: { style: "sway", strength: 60 } }] });
  });

  test("null stops the tiles waving", () => {
    expect(readWaveChanges({ changes: [{ tileset: "grass", ids: [1], wave: null }] })).toEqual({ changes: [{ tileset: "grass", ids: [1], wave: null }] });
  });

  test("a bad style or strength is refused", () => {
    const one = (wave: unknown) => "error" in readWaveChanges({ changes: [{ tileset: "grass", ids: [1], wave }] });
    expect(one({ style: "spin", strength: 50 })).toBe(true);
    expect(one({ style: "bend", strength: 9 })).toBe(true);
    expect(one({ style: "bend", strength: 101 })).toBe(true);
    expect(one({ style: "bend", strength: 50.5 })).toBe(true);
    expect(one({ style: "bend", strength: 10 })).toBe(false);
    expect(one({ style: "sway", strength: 100 })).toBe(false);
  });

  test("bad tilesets, tile ids and too many changes are refused", () => {
    expect("error" in readWaveChanges({ changes: [] })).toBe(true);
    expect("error" in readWaveChanges({ changes: [{ tileset: "../x", ids: [1], wave: null }] })).toBe(true);
    expect("error" in readWaveChanges({ changes: [{ tileset: "grass", ids: [-1], wave: null }] })).toBe(true);
    expect("error" in readWaveChanges({ changes: [{ tileset: "grass", ids: [], wave: null }] })).toBe(true);
    const many = Array.from({ length: MAX_CHANGES + 1 }, () => ({ tileset: "grass", ids: [1], wave: null }));
    expect("error" in readWaveChanges({ changes: many })).toBe(true);
  });

  test("rows become the list; a row that is not a valid wave is left out", () => {
    const list = fromRows([
      { tileset: "Trees", tile_id: 4, style: "sway", strength: 70 },
      { tileset: "trees", tile_id: 5, style: "bend", strength: 30 },
      { tileset: "trees", tile_id: 6, style: "spin", strength: 30 },
      { tileset: "trees", tile_id: 7, style: "sway", strength: 0 },
    ]);
    expect(list).toEqual({ trees: { "4": { style: "sway", strength: 70 }, "5": { style: "bend", strength: 30 } } });
  });
});
