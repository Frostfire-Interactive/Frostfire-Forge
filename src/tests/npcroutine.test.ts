import { describe, expect, test } from "bun:test";
import { keepsRoutine, routineAt, routineClock, spreadOf, type RoutineHours, type RoutineTimes } from "../systems/npcroutine";
import { forgetAnchor, giveWay, npcPose, npcSpot, pathPose, pauseForTalk, walkOf, walkOnMaps, walkMaps, walkText } from "../systems/npcwalk";

const HOUR = 3_600_000, DAY = 24 * HOUR;
const HOURS: RoutineHours = { day: 6, night: 20, spread: 60, utcOffset: 0 };
/** Midnight of a day, UTC. */
const MIDNIGHT = 20_000 * DAY;

// Walks a square by day, and home through a door to a bed by night.
const stored = JSON.stringify({
  speed: 50,
  points: [[1000, 1000, 3000], [1400, 1000, 0], [1400, 1400, 5000], [1000, 1400, 0]],
  night: { way: [[1000, 600, 0], [1600, 600, 2000], [1600, 592, 0], [100, 300, 0, "house_1"]], points: [[200, 200, 0, "house_1"]], face: "left" },
});
const walk = walkOf(stored, "overworld")!;
const npc = { id: 7001, map: "overworld", position: { x: 1000, y: 1000, direction: "down" }, walk } as any;
const mapOf = (pose: { map?: string }) => pose.map ?? "overworld";

/** The furthest an NPC moves in `step` ms between two times, doors aside. */
function furthest(at: (now: number) => { x: number; y: number; map?: string }, from: number, to: number, step: number): number {
  let last = at(from), most = 0;
  for (let now = from + step; now <= to; now += step) {
    const here = at(now);
    if (mapOf(here) === mapOf(last)) most = Math.max(most, Math.hypot(here.x - last.x, here.y - last.y));
    last = here;
  }
  return most;
}

describe("NPC routines", () => {
  test("a path keeps its night: read, written and sent alike", () => {
    expect(walk.night!.points).toEqual([{ x: 200, y: 200, wait: 0, map: "house_1" }]);
    expect(walkOf(walkText(walk, "overworld"), "overworld")).toEqual(walk);
    expect(walkMaps(walk)).toEqual(["house_1"]);
    const sent = walkOnMaps(walk, "overworld.json")!;
    expect(sent.points[0]!.map).toBe("overworld");
    expect(sent.night!.way.map((p) => p.map)).toEqual(["overworld", "overworld", "overworld", "house_1"]);
    expect(sent.night!.face).toBe("left");
    // One place by day is enough when the night is spent at another; with neither there is nothing to walk.
    expect(walkOf({ speed: 50, points: [[1, 2, 0]], night: { way: [], points: [[5, 6, 0]] } }, "overworld")!.points).toHaveLength(1);
    expect(walkOf({ speed: 50, points: [[1, 2, 0]] }, "overworld")).toBeNull();
    expect(walkOf({ speed: 50, points: [[1, 2, 0], [3, 4, 0]], night: { way: [], points: [] } }, "overworld")).toEqual({ speed: 50, points: [{ x: 1, y: 2, wait: 0 }, { x: 3, y: 4, wait: 0 }] });
  });

  test("out by day, at home by night, facing as told there", () => {
    const at = (hour: number) => pathPose(walk, npc.id, MIDNIGHT + hour * HOUR, HOURS);
    for (const hour of [7.5, 12, 19.9]) expect(mapOf(at(hour))).toBe("overworld");
    for (const hour of [21.5, 23, 24, 28, 29.9]) {
      expect(at(hour)).toEqual({ x: 200, y: 200, direction: "left", moving: false, map: "house_1", resting: true });
    }
  });

  test("it never jumps: every step over two days is one it could walk", () => {
    for (const id of [7001, 7002, 7003, 7010]) {
      expect(furthest((now) => pathPose(walk, id, now, HOURS), MIDNIGHT, MIDNIGHT + 2 * DAY, 250)).toBeLessThanOrEqual(50 * 0.25 + 1e-6);
    }
  });

  test("a path walked by night too, and one with a night in the same place, do not jump either", () => {
    const patrol = walkOf({ speed: 60, points: [[0, 0, 1000], [500, 0, 0], [500, 500, 0]], night: { way: [[0, -300, 0]], points: [[600, -300, 0], [900, -300, 4000], [900, -700, 0]] } })!;
    const inn = walkOf({ speed: 60, points: [[0, 0, 40000], [500, 0, 0]], night: { way: [], points: [[0, 0, 0]] } })!;
    for (const path of [patrol, inn]) expect(furthest((now) => pathPose(path, 3, now, HOURS), MIDNIGHT, MIDNIGHT + 2 * DAY, 250)).toBeLessThanOrEqual(15 + 1e-6);
    expect(pathPose(inn, 3, MIDNIGHT + 2 * HOUR, HOURS)).toMatchObject({ x: 0, y: 0, moving: false, resting: true });
  });

  test("they go one after another, each at its own time within the spread", () => {
    const left = Array.from({ length: 40 }, (_, i) => spreadOf(2000 + i, 60));
    expect(Math.min(...left)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...left)).toBeLessThan(HOUR);
    for (let part = 0; part < 4; part++) expect(left.filter((ms) => Math.floor(ms / (HOUR / 4)) === part).length).toBeGreaterThan(5);
    expect(spreadOf(2000, 0)).toBe(0);
  });

  test("the hours are the place's own, and the same hour twice means always day", () => {
    const west: RoutineHours = { ...HOURS, utcOffset: -5 * 3600 };
    expect(mapOf(pathPose(walk, npc.id, MIDNIGHT + 23 * HOUR, west))).toBe("overworld");
    expect(mapOf(pathPose(walk, npc.id, MIDNIGHT + 28 * HOUR, west))).toBe("house_1");
    const always: RoutineHours = { ...HOURS, night: 6 };
    expect(keepsRoutine(always)).toBe(false);
    expect(keepsRoutine({ ...HOURS, day: 0, night: 24 })).toBe(false);
    for (let h = 0; h < 24; h++) expect(mapOf(pathPose(walk, npc.id, MIDNIGHT + h * HOUR, always))).toBe("overworld");
  });

  test("a night that begins after midnight, or before the day", () => {
    const late: RoutineHours = { ...HOURS, day: 9, night: 1 };
    expect(mapOf(pathPose(walk, npc.id, MIDNIGHT + 0.5 * HOUR, late))).toBe("overworld");
    expect(mapOf(pathPose(walk, npc.id, MIDNIGHT + 5 * HOUR, late))).toBe("house_1");
    expect(furthest((now) => pathPose(walk, 9, now, late), MIDNIGHT, MIDNIGHT + 2 * DAY, 250)).toBeLessThanOrEqual(12.5 + 1e-6);
  });

  test("the time lost to talks is made up at home, unseen, and it never jumps for it", () => {
    const times: RoutineTimes = { day: 100_000, night: 0, way: 30_000 };
    const noon = MIDNIGHT + 12 * HOUR, anchor = { progress: noon, at: noon + 90_000 };
    const clock = (now: number) => routineClock(7001, times, HOURS, anchor, now);
    expect(clock(noon + 50_000)).toBe(noon);
    expect(clock(noon + HOUR)).toBe(noon + HOUR - 90_000);
    expect(clock(MIDNIGHT + 23 * HOUR)).toBe(MIDNIGHT + 23 * HOUR);
    // And from then on, through the next days' ways home too.
    for (let h = 23; h < 96; h += 0.05) expect(clock(MIDNIGHT + h * HOUR)).toBe(MIDNIGHT + h * HOUR);
    let was = routineAt(7001, times, HOURS, clock(noon));
    for (let now = noon; now < noon + 30 * HOUR; now += 500) {
      const spot = routineAt(7001, times, HOURS, clock(now));
      if (spot.part === was.part && !spot.resting && !was.resting) {
        const on = spot.progress - was.progress;
        expect(on === 0 || Math.abs(on - 500) < 1e-3).toBe(true);
      }
      was = spot;
    }
  });

  test("talking to one at home stops it there, and it goes out on time all the same", () => {
    const night = { ...npc, id: 7050 };
    const now = Date.now(), pose = npcPose(night, now);
    const stopped = pauseForTalk(night, pose.x + 50, pose.y, now, 8000)!;
    expect(stopped.at).toBe(now + 8000);
    expect(npcPose(night, now + 4000)).toMatchObject({ x: pose.x, y: pose.y, direction: "right", moving: false });
    expect(npcSpot(night, now)).toEqual({ map: mapOf(pose), x: pose.x, y: pose.y });
    forgetAnchor(7050);
  });

  test("nobody gives way to one spending the day or the night where it stands", () => {
    const always = { speed: 50, points: [{ x: 60, y: 0, wait: 0 }], night: { way: [], points: [{ x: 60, y: 0, wait: 0 }] } };
    const passing = { id: 7101, map: "m", position: { x: 0, y: 0 }, walk: { speed: 50, points: [{ x: 0, y: 0, wait: 0 }, { x: 5000, y: 0, wait: 0 }] } } as any;
    const standing = { id: 7100, map: "m", position: { x: 60, y: 0 }, walk: always } as any;
    // 40 px along, heading for the one standing 20 px ahead.
    const cycle = 200_000, now = Math.ceil(Date.now() / cycle) * cycle + 800;
    expect(giveWay([passing, standing], now, 32)).toEqual([]);
    forgetAnchor(7101);
  });
});
