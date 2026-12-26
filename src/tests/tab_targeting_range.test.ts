import { beforeEach, expect, mock, test, describe } from "bun:test";
import { databaseModule } from "./setup";
import { receiverSource } from "./receiver-source";

let rows: any[] = [];
mock.module("../controllers/sqldatabase", () => databaseModule({ default: async (sql: string) => (/game_settings/i.test(sql) ? rows : []) }));

const { loadGameSettings } = await import("../systems/gamesettings/store");
const { forgetTabTurns, nextTabTarget, readTabView, withinAngle } = await import("../systems/tabtargets");

const self = { x: 0, y: 0, direction: "right" };
const at = (key: string, x: number, y: number, fighting = false) => ({ key, x, y, fighting });
const RANGE = 1000;
/** Presses Tab `times` times, each from the target before. */
function press(times: number, them: ReturnType<typeof at>[], from: string | null = null, now = 1000): (string | null)[] {
  const got: (string | null)[] = [];
  for (let i = 0; i < times; i++) { const next = nextTabTarget("p", self, them, from, RANGE, null, now + i * 500); got.push(next); from = next ?? from; }
  return got;
}

beforeEach(async () => { rows = []; await loadGameSettings(); forgetTabTurns("p"); });

describe("tab targeting", () => {
  test("enemies beside and behind the player are reached, the nearest first", () => {
    expect(press(4, [at("c:1", 400, 0), at("c:2", 0, 100), at("c:3", 0, -200), at("c:4", -300, 0)])).toEqual(["c:2", "c:3", "c:4", "c:1"]);
  });

  test("everyone gets a turn before anyone has a second one, though they move and the player turns", () => {
    expect(nextTabTarget("p", self, [at("c:1", 100, 0), at("c:2", 0, 110), at("c:3", -120, 0)], null, RANGE, null, 1000)).toBe("c:1");
    // c:2 comes closest of all, then c:1 again: the third press still goes to c:3
    expect(nextTabTarget("p", { ...self, direction: "down" }, [at("c:1", 90, 0), at("c:2", 0, 60), at("c:3", -120, 0)], "c:1", RANGE, null, 1500)).toBe("c:2");
    expect(nextTabTarget("p", { ...self, direction: "up" }, [at("c:1", 30, 0), at("c:2", 0, 60), at("c:3", -120, 0)], "c:2", RANGE, null, 2000)).toBe("c:3");
    // then it goes around again
    expect(nextTabTarget("p", self, [at("c:1", 30, 0), at("c:2", 0, 60), at("c:3", -120, 0)], "c:3", RANGE, null, 2500)).toBe("c:1");
  });

  test("those already fighting the player come before nearer ones that are not", () => {
    expect(press(3, [at("c:1", 50, 0), at("c:2", 0, 300, true), at("9", -200, 0, true)])).toEqual(["9", "c:2", "c:1"]);
  });

  test("the only one there stays targeted, and nobody there gives nothing", () => {
    expect(press(1, [at("c:1", 0, 100)], "c:1")).toEqual([null]);
    expect(press(1, [])).toEqual([null]);
  });

  test("after a while, or without a target, it starts over with the nearest", () => {
    const them = [at("c:1", 100, 0), at("c:2", 200, 0), at("c:3", 300, 0)];
    expect(press(2, them)).toEqual(["c:1", "c:2"]);
    expect(nextTabTarget("p", self, them, "c:2", RANGE, null, 60_000)).toBe("c:1");
    expect(nextTabTarget("p", self, them, null, RANGE, null, 60_500)).toBe("c:1");
  });

  test("a target clicked by hand counts as one that had its turn", () => {
    expect(press(2, [at("c:1", 100, 0), at("c:2", 200, 0), at("c:3", 300, 0)], "c:1")).toEqual(["c:2", "c:3"]);
  });

  test("beyond the range or off the screen nobody is picked", () => {
    expect(press(1, [at("c:1", RANGE + 1, 0)])).toEqual([null]);
    expect(nextTabTarget("p", self, [at("c:1", 0, 600), at("c:2", 700, 0)], null, RANGE, { left: -800, top: -450, right: 800, bottom: 450 }, 1000)).toBe("c:2");
  });

  test("a view that cannot be right is not used", () => {
    expect(readTabView([-10, -10, 10, 10])).toEqual({ left: -10, top: -10, right: 10, bottom: 10 });
    for (const raw of [undefined, null, "x", [1, 2, 3], [0, 0, NaN, 5], [0, 0, "9", 5], [10, 0, 0, 5]]) expect(readTabView(raw)).toBeNull();
  });

  test("the angle setting keeps Tab to those before the player", async () => {
    rows = [{ name: "tabTargetAngle", setting_key: "tabTargetAngle", key: "tabTargetAngle", value: "90" }];
    await loadGameSettings();
    expect(press(1, [at("c:1", 0, 100), at("c:2", 700, 400)])).toEqual(["c:2"]);
    expect(withinAngle(self, { x: 100, y: 100 }, 90)).toBe(true);
    expect(withinAngle({ x: 0, y: 0, direction: "left" }, { x: -100, y: -40 }, 90)).toBe(true);
    expect(withinAngle(self, { x: -100, y: 0 }, 90)).toBe(false);
  });
});

describe("TARGETCLOSEST handler wiring", () => {
  const src = receiverSource();
  const handler = src.slice(src.indexOf('case "TARGETCLOSEST"'));
  const block = handler.slice(0, handler.indexOf("break;"));

  test("TARGETING_RANGE is derived from the AOI radius, not a literal", () => {
    const line = block.split("\n").find((l) => l.includes("TARGETING_RANGE ="));
    expect(line).toBeDefined();
    expect(line).toContain("DEFAULT_RADIUS");
    expect(line).not.toMatch(/TARGETING_RANGE\s*=\s*\d/);
  });

  test("Tab cycles on from the target the client names, and leaves the only one there targeted", () => {
    expect(block).toContain("const told = (data as any)?.current;");
    expect(block).toContain("const currentTargetId = clientSaid ? told || null : currentTargetMap.get(currentPlayer.id) || null;");
    // One current target for both the player and the creature cycles.
    expect(block.match(/const currentTargetId =/g)).toHaveLength(1);
  });

  test("only players who could be attacked are candidates: PvP off or a no-PvP zone leaves creatures only", () => {
    expect(block).toContain("const fightable = await fightablePlayers(currentPlayer.location.position, playersInRange,");
    expect(block).toContain("for (const p of fightable as any[]) candidates.push(");
  });
});
