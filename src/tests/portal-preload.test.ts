import { expect, test } from "bun:test";
import { arrivalChunks, waysNear } from "../systems/portalpreload";

// Nearing any way to another place, the map round where it leads is sent ahead (PRELOAD_MAP_CHUNKS): on the far side the
// ground is there at once.

const portal = (over: any) => ({
  name: "P", kind: "teleport", dungeonId: null, mirror: true, target: { map: "cave", x: 640, y: 320 },
  position: { x: 1000, y: 1000 }, size: { width: 64, height: 96 }, layer: null, ...over,
}) as any;
const warp = (over: any = {}) => ({ name: "door", map: "house.json", x: 200, y: 300, position: { x: 1000, y: 1000 }, size: { width: 32, height: 16 }, ...over });

test("a warp leads to where it comes out, not to where its entrance stands", () => {
  expect(waysNear([warp()], null, "town", { x: 1010, y: 1100 }, 100)).toEqual([
    { key: "warp:house:200:300", distance: 84, leads: { map: "house", x: 200, y: 300 } },
  ]);
  expect(waysNear({ door: warp() }, null, "town", { x: 1010, y: 1100 }, 100)).toHaveLength(1);
});

test("near is measured from the edge", () => {
  const at = (y: number) => waysNear([], [portal({})], "town", { x: 1032, y }, 100).map((w) => w.distance);
  expect(at(1150)).toEqual([54]);
  expect(at(1200)).toEqual([]);
});

test("two doors to the same map are two ways, nearest first", () => {
  const ways = waysNear([warp({ x: 5000, position: { x: 1300, y: 1000 } }), warp()], null, "town", { x: 1010, y: 1010 }, 500);
  expect(ways.map((w) => w.key)).toEqual(["warp:house:200:300", "warp:house:5000:300"]);
});

test("a dungeon's portal leads to the dungeon, and inside a copy to the outside", () => {
  const dungeon = portal({ kind: "dungeon", dungeonId: 3, target: null });
  expect(waysNear(null, [dungeon], "town", { x: 1032, y: 1050 }, 100).map((w) => w.leads)).toEqual([{ dungeonId: 3 }]);
  expect(waysNear(null, [portal({ kind: "dungeon", target: null })], "crypt~a", { x: 1032, y: 1050 }, 100).map((w) => w.leads)).toEqual(["outside"]);
});

test("a way leading nowhere is left out", () => {
  const ways = waysNear([warp({ map: null }), warp({ x: undefined })], [portal({ target: null }), portal({ kind: "dungeon", target: null })], "town", { x: 1010, y: 1010 }, 500);
  expect(ways).toEqual([]);
});

test("the chunks round the arrival point, inside the map, the nearest first", () => {
  // 32px tiles: chunks of 32 tiles (1024px); a 100 x 100 tile map has 4 x 4 chunks
  const chunks = arrivalChunks({ width: 100, height: 100, tilewidth: 32 }, 2200, 1100);
  expect(chunks[0]).toEqual({ x: 2, y: 1 });
  expect(chunks).toContainEqual({ x: 0, y: 0 });
  expect(chunks.every((c) => c.x >= 0 && c.y >= 0 && c.x < 4 && c.y < 4)).toBe(true);
});
