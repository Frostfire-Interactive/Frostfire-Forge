import { describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { npcPlaces, objectivePlaces, questPlaces, placeMapKey, withParts } = await import("../systems/quests/places");

const npc = (id: number | null, map: string, x: number, y: number) => ({ id, map, position: { x, y, direction: "down" } }) as unknown as Npc;

const npcs = [npc(1, "overworld.json", 100, 200), npc(2, "House_1", 30, 40), npc(null, "overworld", 5, 5), npc(1, "overworld", 100, 200)];

const spawns = [
  { template_id: 7, map: "overworld", x: 10, y: 20 },
  { template_id: 7, map: "overworld", x: 10, y: 20 },
  { template_id: 7, map: "Cave_1.json", x: 50, y: 60 },
  { template_id: 7, map: "overworld", x: 11, y: 21, pool_copy_of: 1 },
  { template_id: 8, map: "overworld", x: 90, y: 90 },
];

const objective = (o: Partial<QuestObjective>): QuestObjective => ({
  id: 1, quest_id: 1, sort_order: 0, type: "kill", target: "", required_count: 1,
  target_x: null, target_y: null, target_radius: null, target_map: null, description: null, ...o,
});

describe("quest places", () => {
  test("the NPCs that end a quest are where they stand, once each, their map in the form places use", () => {
    expect(npcPlaces(npcs, [1, 2, 1, 42])).toEqual([
      { map: "overworld", x: 100, y: 200, radius: null, npcId: 1 },
      { map: "house_1", x: 30, y: 40, radius: null, npcId: 2 },
    ]);
    expect(npcPlaces(npcs, [99])).toEqual([]);
  });

  test("a kill objective is every spawn point of its creature, once each, a pool's copies left out", () => {
    expect(objectivePlaces(objective({ type: "kill", target: "7" }), spawns)).toEqual([
      { map: "overworld", x: 10, y: 20, radius: null },
      { map: "cave_1", x: 50, y: 60, radius: null },
    ]);
    expect(objectivePlaces(objective({ type: "kill", target: "99" }), spawns)).toEqual([]);
  });

  test("an explore objective is its point and radius, or its whole map without a point", () => {
    expect(objectivePlaces(objective({ type: "explore", target: "overworld", target_x: 4, target_y: 5, target_radius: 60 }), spawns))
      .toEqual([{ map: "overworld", x: 4, y: 5, radius: 60 }]);
    expect(objectivePlaces(objective({ type: "explore", target: "Cave_1.json" }), spawns)).toEqual([{ map: "cave_1", x: null, y: null, radius: null }]);
  });

  test("talk objectives, and collect objectives without an area, are not marked", () => {
    expect(objectivePlaces(objective({ type: "talk", target: "1" }), spawns)).toEqual([]);
    expect(objectivePlaces(objective({ type: "collect", target: "Wolf Pelt" }), spawns)).toEqual([]);
  });

  test("a kill or collect objective with an area is that area alone, in place of its creature's spawns", () => {
    const area = { target_map: "Overworld.json", target_x: 400, target_y: 500, target_radius: 160 };
    expect(objectivePlaces(objective({ type: "kill", target: "7", ...area }), spawns)).toEqual([{ map: "overworld", x: 400, y: 500, radius: 160 }]);
    expect(objectivePlaces(objective({ type: "collect", target: "Wolf Pelt", ...area }), spawns)).toEqual([{ map: "overworld", x: 400, y: 500, radius: 160 }]);
  });

  test("an area missing its map, point or radius is no area: a kill objective falls back to its spawns", () => {
    const spawnsOf7 = [{ map: "overworld", x: 10, y: 20, radius: null }, { map: "cave_1", x: 50, y: 60, radius: null }];
    expect(objectivePlaces(objective({ type: "kill", target: "7", target_x: 400, target_y: 500, target_radius: 160 }), spawns)).toEqual(spawnsOf7);
    expect(objectivePlaces(objective({ type: "kill", target: "7", target_map: "overworld", target_x: 400, target_y: 500 }), spawns)).toEqual(spawnsOf7);
    expect(objectivePlaces(objective({ type: "collect", target: "Wolf Pelt", target_map: "overworld", target_radius: 160 }), spawns)).toEqual([]);
  });

  test("a quest's places hold each objective's and the NPCs that end it", () => {
    const quest = { id: 5, objectives: [objective({ id: 11, type: "kill", target: "8" }), objective({ id: 12, type: "talk", target: "2" })] } as unknown as Quest;
    expect(questPlaces(quest, [1], npcs, spawns)).toEqual({
      questId: 5,
      objectives: [
        { objectiveId: 11, places: [{ map: "overworld", x: 90, y: 90, radius: null }] },
        { objectiveId: 12, places: [] },
      ],
      turnIn: [{ map: "overworld", x: 100, y: 200, radius: null, npcId: 1 }],
    });
  });

  test("map names lose .json and case", () => {
    expect(placeMapKey("Overworld.json")).toBe("overworld");
    expect(placeMapKey(null)).toBe("");
  });

  test("each place says which part of its world it is in, where that is known", () => {
    const quest = { questId: 1, objectives: [{ objectiveId: 1, places: [{ map: "overworld", x: 10, y: 20, radius: null }, { map: "cave_1", x: null, y: null, radius: null }] }], turnIn: [{ map: "house_1", x: 1, y: 2, radius: null, npcId: 2 }] };
    expect(withParts(quest, (map, x) => (map === "overworld" ? x : null))).toEqual({
      ...quest,
      objectives: [{ objectiveId: 1, places: [{ map: "overworld", x: 10, y: 20, radius: null, part: 10 }, { map: "cave_1", x: null, y: null, radius: null }] }],
    });
  });
});
