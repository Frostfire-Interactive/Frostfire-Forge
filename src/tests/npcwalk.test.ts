import { describe, expect, test } from "bun:test";
import { anchorOf, cycleMs, directionOf, forgetAnchor, giveWay, GIVE_WAY_MS, npcPose, pauseForTalk, progressAt, walkOf, walkPose, walkText } from "../systems/npcwalk";

// A square loop, 100 px a side at 50 px a second (2 s a side), waiting 1 s at the first corner.
const square: NpcWalk = { speed: 50, points: [{ x: 0, y: 0, wait: 1000 }, { x: 100, y: 0, wait: 0 }, { x: 100, y: 100, wait: 0 }, { x: 0, y: 100, wait: 0 }] };
const npc = (id: number, walk: NpcWalk | null = square): Pick<Npc, "id" | "position" | "walk"> => ({ id, position: { x: 7, y: 9, direction: "left" }, walk });

describe("a walking NPC's path", () => {
  test("is read from the column and written back the same, and is none with fewer than two places", () => {
    const text = '{"speed":50,"points":[[0,0,1000],[100,0,0],[100,100,0],[0,100,0]]}';
    expect(walkOf(text)).toEqual(square);
    expect(walkText(walkOf(text))).toBe(text);
    expect(walkOf('{"speed":50,"points":[[0,0,0]]}')).toBeNull();
    expect(walkOf("not json")).toBeNull();
    expect(walkOf(null)).toBeNull();
    expect(walkOf({ speed: 99999, points: [[0, 0], [10, 0]] })!.speed).toBe(1000);
  });

  test("takes its waits and its legs to go round once", () => {
    expect(cycleMs(square)).toBe(1000 + 4 * 2000);
  });

  test("waits at a point facing the way it came, then walks each leg facing along it", () => {
    expect(walkPose(square, 500)).toEqual({ x: 0, y: 0, direction: "up", moving: false });
    expect(walkPose(square, 2000)).toEqual({ x: 50, y: 0, direction: "right", moving: true });
    expect(walkPose(square, 4000)).toEqual({ x: 100, y: 50, direction: "down", moving: true });
    expect(walkPose(square, 8000)).toEqual({ x: 0, y: 50, direction: "up", moving: true });
    // round again
    expect(walkPose(square, 9000 + 2000)).toEqual(walkPose(square, 2000));
  });

  test("turns its eight ways by the step it takes", () => {
    expect(directionOf(1, 1)).toBe("downright");
    expect(directionOf(-1, -1)).toBe("upleft");
    expect(directionOf(0, -3)).toBe("up");
    expect(directionOf(0, 0, "left")).toBe("left");
  });
});

describe("talking to a walking NPC", () => {
  test("stops it where it stands, facing the player, and it walks on from there after the pause", () => {
    forgetAnchor(1);
    const now = 9000 * 10 + 2000; // 2 s into a round: halfway along the top
    expect(npcPose(npc(1), now)).toMatchObject({ x: 50, y: 0, moving: true });
    const anchor = pauseForTalk(npc(1), 50, 80, now, 5000)!;
    expect(anchor).toEqual({ progress: now, at: now + 5000, face: "down" });
    expect(npcPose(npc(1), now + 4999)).toEqual({ x: 50, y: 0, direction: "down", moving: false });
    expect(npcPose(npc(1), now + 5000 + 500)).toMatchObject({ x: 75, y: 0, direction: "right", moving: true });
  });

  test("a second talk while it is stopped keeps it where it is for the pause from then", () => {
    forgetAnchor(2);
    pauseForTalk(npc(2), 0, -50, 2000, 5000);
    const again = pauseForTalk(npc(2), 0, -50, 4000, 5000)!;
    expect(again.progress).toBe(2000);
    expect(again.at).toBe(9000);
    expect(progressAt(anchorOf(2), 8999)).toBe(2000);
  });

  test("leaves an NPC that does not walk, or a pause of nothing, as it is", () => {
    expect(pauseForTalk(npc(3, null), 0, 0, 1000, 5000)).toBeNull();
    expect(pauseForTalk(npc(4), 0, 0, 1000, 0)).toBeNull();
    expect(npcPose(npc(3, null), 1000)).toEqual({ x: 7, y: 9, direction: "left", moving: false });
  });
});

describe("walking NPCs giving way", () => {
  const walker = (id: number, points: Array<[number, number, number]>, map = "overworld", hidden = false) =>
    ({ id, map, hidden, position: { x: 0, y: 0, direction: "down" }, walk: { speed: 50, points: points.map(([x, y, wait]) => ({ x, y, wait })) } }) as unknown as Npc;
  // A walks right from 0,0; B stands a long while at 40,0, right in its way; C walks left from 40,0, into A.
  const a = () => walker(10, [[0, 0, 0], [200, 0, 0]]);
  const b = (map = "overworld", hidden = false) => walker(20, [[40, 0, 60_000], [40, 100, 0]], map, hidden);
  const c = () => walker(30, [[40, 0, 0], [-200, 0, 0]]);
  const clear = () => [10, 20, 30].forEach(forgetAnchor);

  test("one about to walk into another stops where it stands, facing on, and walks on after a moment", () => {
    clear();
    const stops = giveWay([a(), b()], 0, 24);
    expect(stops).toEqual([{ id: 10, map: "overworld", x: 0, y: 0, anchor: { progress: 0, at: GIVE_WAY_MS, face: "right" } }]);
    expect(anchorOf(10)).toEqual({ progress: 0, at: GIVE_WAY_MS, face: "right" });
    expect(anchorOf(20)).toEqual({ progress: 0, at: 0 });
    clear();
  });

  test("two heading into each other do not both stop: the lower id keeps its way", () => {
    clear();
    expect(giveWay([a(), c()], 0, 24).map((s) => s.id)).toEqual([30]);
    clear();
  });

  test("nothing gives way with no distance, nor to a hidden NPC or one on another map", () => {
    clear();
    expect(giveWay([a(), b()], 0, 0)).toEqual([]);
    expect(giveWay([a(), b("house_1")], 0, 24)).toEqual([]);
    expect(giveWay([a(), b("overworld", true)], 0, 24)).toEqual([]);
    clear();
  });

  test("one already stopped (talking) is not stopped again", () => {
    clear();
    pauseForTalk(a(), 0, 50, 0, 8000);
    expect(giveWay([a(), b()], 100, 24)).toEqual([]);
    clear();
  });
});
