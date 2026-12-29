import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { databaseModule } from "./setup";

// What one player can do to another in a few seconds, and what heals are worth in a fight with players (systems/hits.ts).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { loadGameSettings } = await import("../systems/gamesettings/store");
const { healingTaken, healPlayer, restoredOf, takeHit } = await import("../systems/hits");

const settings = (values: Record<string, string>) =>
  loadGameSettings({ read: async () => Object.entries(values).map(([setting_key, value]) => ({ setting_key, value, updated_by: null, updated_at: 0 })) });
const start = Date.now();
const at = (seconds: number) => setSystemTime(new Date(start + seconds * 1000));
const make = (): any => ({ id: "me", username: "me", stats: { level: 1, health: 1000, total_max_health: 1000 }, location: { map: "main", position: { x: 0, y: 0, direction: "down" } } });

beforeEach(() => at(0));
afterEach(async () => {
  setSystemTime();
  await settings({});
});

describe("the most one player can take from another", () => {
  test("no limit until a developer sets one", async () => {
    await settings({});
    expect(takeHit(make(), 900, { id: "foe" }).toHealth).toBe(900);
  });

  test("what goes beyond it is made smaller, over several hits too, and it frees up again", async () => {
    await settings({ pvpBurstPercent: "50", pvpBurstSeconds: "5", pvpBurstRestPercent: "10" });
    const me = make();
    expect(takeHit(me, 300, { id: "foe" })).toEqual({ damage: 300, absorbed: 0, toHealth: 300 });
    at(2);
    // 200 fit, 10% of the other 100
    expect(takeHit(me, 300, { id: "foe" }).toHealth).toBe(210);
    expect(takeHit(me, 100, { id: "foe", periodic: true }).toHealth).toBe(10);
    at(6);
    expect(takeHit(me, 200, { id: "foe" }).toHealth).toBe(200);
  });

  test("each enemy counts alone, and creatures and falls not at all", async () => {
    await settings({ pvpBurstPercent: "50" });
    const me = make();
    expect(takeHit(me, 500, { id: "foe" }).toHealth).toBe(500);
    expect(takeHit(me, 500, { id: "other" }).toHealth).toBe(500);
    for (const from of [{ id: "creature:7" }, { id: "me" }, null]) expect(takeHit(me, 900, from).toHealth).toBe(900);
  });
});

describe("healing in a fight with players", () => {
  test("is worth less for a while after damage from a player, not after a creature's", async () => {
    await settings({ pvpHealingPercent: "40", pvpHealingSeconds: "10" });
    const me = make();
    takeHit(me, 100, { id: "creature:7" });
    expect(healingTaken(me, 100)).toBe(100);
    takeHit(me, 100, { id: "foe" });
    expect(healingTaken(me, 100)).toBe(40);
    expect(takeHit(me, -100).toHealth).toBe(-40);
    me.stats.health = 500;
    expect(healPlayer(me, 100, me, "drain")).toBe(40);
    at(11);
    expect(healingTaken(me, 100)).toBe(100);
  });

  test("is whole until a developer says otherwise", async () => {
    await settings({});
    const me = make();
    takeHit(me, 100, { id: "foe" });
    expect(healingTaken(me, 100)).toBe(100);
  });
});

describe("Resilience", () => {
  const armored = (resilience: number) => { const me = make(); me.stats.stat_resilience = resilience; return me; };

  test("takes its percent off what other players do, up to the most a developer allows", async () => {
    await settings({ resiliencePerPercent: "10", resilienceMaxPercent: "30" });
    expect(takeHit(armored(200), 500, { id: "foe" }).toHealth).toBe(400);
    expect(takeHit(armored(200), 500, { id: "foe", periodic: true }).toHealth).toBe(400);
    expect(takeHit(armored(900), 500, { id: "foe" }).toHealth).toBe(350);
    expect(takeHit(armored(0), 500, { id: "foe" }).toHealth).toBe(500);
  });

  test("does nothing against creatures, falls and oneself, and nothing to heals", async () => {
    await settings({ resiliencePerPercent: "10", resilienceMaxPercent: "30" });
    for (const from of [{ id: "creature:7" }, { id: "me" }, null]) expect(takeHit(armored(200), 500, from).toHealth).toBe(500);
    expect(takeHit(armored(200), -100, { id: "foe" }).toHealth).toBe(-100);
  });
});

test("what a heal restored leaves out what goes past full health", () => {
  expect([restoredOf(500, 200), restoredOf(500, 900), restoredOf(500, 0), restoredOf(500, -20)]).toEqual([200, 500, 0, 0]);
});
