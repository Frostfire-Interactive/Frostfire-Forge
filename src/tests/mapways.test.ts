import { describe, expect, test } from "bun:test";
import { partySpots, waysIn } from "../systems/mapways";

const at = (x: number, y: number) => ({ position: { x, y }, size: { width: 32, height: 32 } });
const warp = (map: string, x: number, y: number) => ({ name: map, map, x: 0, y: 0, layer: null, ...at(x, y) });
const portal = (dungeonId: number | null, x: number, y: number, kind = "dungeon", target: any = null) => ({ name: `p${x}`, kind, dungeonId, mirror: true, target, layer: null, ...at(x, y) }) as any;
const outdoors = (map: string) => map === "over" || map === "under";
const dungeons: Record<number, string> = { 1: "kiln.json", 2: "vault" };
const ways = waysIn([
  { name: "inn.json", warps: [warp("over", 5, 5), warp("inn_upstairs", 9, 9)] },
  { name: "over.json", warps: [warp("inn", 100, 200), warp("under", 1, 1)], dungeonPortals: [portal(1, 1000, 2000)] },
  { name: "under.json", warps: { up: warp("over", 3, 3) }, dungeonPortals: [portal(2, 50, 60), portal(9, 0, 0), portal(null, 7, 7, "teleport", { map: "hall", x: 1, y: 1 })] },
  { name: "vault~a1.json", warps: [warp("nowhere", 1, 1)], dungeonPortals: [portal(null, 3, 3)] },
], outdoors, (id) => dungeons[id] ?? null);

describe("the way into each map from the world it is in", () => {
  test("a dungeon by its portal, in whichever world that is", () => {
    expect(ways.get("kiln")).toEqual({ map: "over", x: 1016, y: 2016 });
    expect(ways.get("vault")).toEqual({ map: "under", x: 66, y: 76 });
    expect(ways.get("hall")).toEqual({ map: "under", x: 23, y: 23 });
  });

  test("a building by its warp, and a floor above it by the same one", () => {
    expect(ways.get("inn")).toEqual({ map: "over", x: 116, y: 216 });
    expect(ways.get("inn_upstairs")).toEqual({ map: "over", x: 116, y: 216 });
  });

  test("a world has none, nor has what only a dungeon copy leads to", () => {
    expect([...ways.keys()].sort()).toEqual(["hall", "inn", "inn_upstairs", "kiln", "vault"]);
  });
});

describe("where a party member is shown", () => {
  const into = (map: string) => ways.get(map) ?? null;
  test("on the map they are on, and at the way into it", () => {
    expect(partySpots({ map: "over" }, { map: "over.json", x: 10.4, y: 20 }, into)).toEqual([{ map: "over", x: 10, y: 20 }]);
    expect(partySpots({ map: "over" }, { map: "vault~a1", x: 1, y: 2 }, into)).toEqual([{ map: "vault", x: 1, y: 2 }, { map: "under", x: 66, y: 76 }]);
  });

  test("in the same copy of a dungeon, but not in another copy of it", () => {
    expect(partySpots({ map: "vault~a1" }, { map: "vault~a1", x: 1, y: 2 }, into)).toHaveLength(2);
    expect(partySpots({ map: "vault~a1" }, { map: "vault~b2", x: 1, y: 2 }, into)).toEqual([{ map: "under", x: 66, y: 76 }]);
  });
});
