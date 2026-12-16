import { describe, expect, test } from "bun:test";

// How fishing played when its catches were kept on tiles and in fishing grounds: what came of a cast, by where it fell and
// who cast it. Written before fishing became an activity, and run on it since (tile-today.test.ts says how each is played).

export const ROD = "Wooden Fishing Rod";
/** Village Pond: Fishing 1, Trout. Deep Lake: Fishing 75, Trout 80 % and from 150 Bluefin 20 %, and 40 % get away until 150. */
export const POND = 1, LAKE = 2;

export interface Spot { tileGround: number | null; tileCatches: { item: string; chance: number }[]; tools: string[]; zoneGround: number | null }
/** `skill`: in Fishing, or null for one without it. `bags`: when they fill up. */
export interface Who { weapon: string | null; skill: number | null; bags: "room" | "full" | "fill meanwhile" }
export interface Rolls { away: number; pick: number }
export type Play = (at: Spot, who: Who, rolls: Rolls) => Promise<{ item: string | null; said: string }>;

export function today(play: Play): void {
  const creek: Spot = { tileGround: null, tileCatches: [{ item: "Trout", chance: 80 }, { item: "Old Boot", chance: 20 }], tools: [ROD], zoneGround: null };
  const angler: Who = { weapon: ROD, skill: 75, bags: "room" };
  const cast = (at: Partial<Spot> = {}, who: Partial<Who> = {}, rolls: Partial<Rolls> = {}) =>
    play({ ...creek, ...at }, { ...angler, ...who }, { away: 0.99, pick: 0.5, ...rolls });
  const caught = (item: string) => ({ item, said: "" }), told = (said: string) => ({ item: null, said });

  describe("what bites", () => {
    test("one of the tile's own catches, by its share, for anyone", async () => {
      expect(await cast({}, { skill: null }, { pick: 0.79 })).toEqual(caught("Trout"));
      expect(await cast({}, { skill: null }, { pick: 0.81, away: 0 })).toEqual(caught("Old Boot"));
    });

    test("in a zone with a ground, what the ground has", async () => {
      expect(await cast({ zoneGround: POND }, {}, { pick: 0.9 })).toEqual(caught("Trout"));
    });

    test("on a tile with a ground of its own that one, whatever zone it is in", async () => {
      expect(await cast({ tileGround: LAKE, tileCatches: [], zoneGround: POND }, { skill: 150 }, { pick: 0.9 })).toEqual(caught("Bluefin"));
    });

    test("a catch that needs more skill not before one has it", async () => {
      expect(await cast({ tileGround: LAKE, tileCatches: [] }, { skill: 149 }, { pick: 0.99 })).toEqual(caught("Trout"));
      expect(await cast({ tileGround: LAKE, tileCatches: [] }, { skill: 150 }, { pick: 0.81 })).toEqual(caught("Bluefin"));
    });

    test("fewer get away the further the skill is past the one needed", async () => {
      const lake = { tileGround: LAKE, tileCatches: [] };
      expect(await cast(lake, { skill: 75 }, { away: 0.39 })).toEqual(told("The fish got away."));
      expect(await cast(lake, { skill: 75 }, { away: 0.41 })).toEqual(caught("Trout"));
      expect(await cast(lake, { skill: 100 }, { away: 0.39 })).toEqual(caught("Trout"));
      expect(await cast(lake, { skill: 150 }, { away: 0 })).toEqual(caught("Trout"));
    });
  });

  describe("what it takes", () => {
    test("one of the tile's tools in the hand, in a zone's ground too", async () => {
      expect(await cast({}, { weapon: null })).toEqual(told("Equip Wooden Fishing Rod to fish here."));
      expect(await cast({}, { weapon: "Steel Sword" })).toEqual(told("Equip Wooden Fishing Rod to fish here."));
      expect(await cast({ tools: ["Steel Rod", ROD], zoneGround: POND }, { weapon: null })).toEqual(told("Equip Steel Rod or Wooden Fishing Rod to fish here."));
      expect(await cast({ tools: ["Steel Rod", ROD], zoneGround: POND })).toEqual(caught("Trout"));
      expect(await cast({ tools: [] })).toEqual(told("You can't fish there yet."));
    });

    test("the profession of a ground, and its skill", async () => {
      expect(await cast({ zoneGround: LAKE }, { skill: null })).toEqual(told("You need Fishing to fish here."));
      expect(await cast({ zoneGround: LAKE }, { skill: 74 })).toEqual(told("Your Fishing must be 75 to fish here."));
    });

    test("room in the bags, before the cast and at the landing", async () => {
      expect(await cast({}, { bags: "full" })).toEqual(told("Your bags are full."));
      expect(await cast({}, { bags: "fill meanwhile" })).toEqual(told("Your bags are full. The fish got away."));
    });
  });
}
