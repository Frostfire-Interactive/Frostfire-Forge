import { describe, expect, test } from "bun:test";
import { fromRows, MAX_CHANGES, mayEditTileReflect, readReflectChanges } from "../systems/tilereflectrules";

describe("reflective tiles", () => {
  test("only map savers may change them", () => {
    expect(mayEditTileReflect(["server.admin"])).toBe(true);
    expect(mayEditTileReflect(["server.*"])).toBe(true);
    expect(mayEditTileReflect(["tools.tile_editor"])).toBe(false);
  });

  test("a save is made tidy: tileset in lower case, each tile once and in order", () => {
    expect(readReflectChanges({ changes: [{ tileset: " Grass ", ids: [9, 2, 9], reflect: true }] }))
      .toEqual({ changes: [{ tileset: "grass", ids: [2, 9], reflect: true }] });
    expect(readReflectChanges({ changes: [{ tileset: "grass", ids: [1], reflect: false }] }))
      .toEqual({ changes: [{ tileset: "grass", ids: [1], reflect: false }] });
  });

  test("a save must say whether they reflect, and bad tilesets, tile ids and too many changes are refused", () => {
    const bad = (raw: unknown) => "error" in readReflectChanges(raw);
    expect(bad({ changes: [{ tileset: "grass", ids: [1] }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [1], reflect: "yes" }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "", ids: [1], reflect: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "a/b", ids: [1], reflect: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [], reflect: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [-1], reflect: true }] })).toBe(true);
    expect(bad({ changes: [{ tileset: "grass", ids: [1.5], reflect: true }] })).toBe(true);
    expect(bad({ changes: [] })).toBe(true);
    expect(bad({ changes: Array.from({ length: MAX_CHANGES + 1 }, () => ({ tileset: "grass", ids: [1], reflect: true })) })).toBe(true);
  });

  test("the rows read as one list per tileset, each tile once and in order", () => {
    expect(fromRows([
      { tileset: "Grass", tile_id: 5 }, { tileset: "grass", tile_id: 1 }, { tileset: "grass", tile_id: 5 }, { tileset: "town", tile_id: 0 },
    ])).toEqual({ grass: [1, 5], town: [0] });
  });
});
