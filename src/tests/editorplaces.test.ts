import { expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string) => (/FROM dungeons/i.test(sql)
    ? [{ id: 1, name: "The Deep One", map: "deep_one", type: "raid", sizes: "10", multipliers: "{}", entrance_x: 0, entrance_y: 0, enabled: 1, portal_color: null }]
    : []),
}));

const { editorPlaces } = await import("../systems/editorplaces");
const { default: assetCache } = await import("../services/assetCache");

test("editorPlaces names dungeons, gives other maps their zones, and lists each map once", async () => {
  const outline = [[[0, 0], [4, 0], [4, 4]]];
  await assetCache.add("maps", [{ name: "attic.json", data: { tilewidth: 32, tileheight: 24, zones: [{ name: "Loft", kind: "house", bbox: { x: 0, y: 0, w: 4, h: 4 }, outline, music: "calm" }] } }]);
  const places = await editorPlaces(["attic", "attic.json", "deep_one", "gone"]);
  expect(places).toEqual([
    { map: "attic", tile: [32, 24], zones: [{ name: "Loft", bbox: { x: 0, y: 0, w: 4, h: 4 }, outline }] },
    { map: "deep_one", name: "The Deep One", type: "raid", tile: [16, 16], zones: [] },
    { map: "gone", tile: [16, 16], zones: [] },
  ] as any);
});
