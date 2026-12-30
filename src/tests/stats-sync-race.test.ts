import { expect, mock, test } from "bun:test";
import { databaseModule, mockQuery } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: mockQuery }));
const { default: player } = await import("../systems/player");
const { default: playerCache } = await import("../services/playermanager");

test("a hit that lands while the stats are worked out anew is not undone", async () => {
  const stats = { health: 100, max_health: 100, total_max_health: 100, mana: 50, max_mana: 50, total_max_mana: 50 };
  playerCache.add("race-1", { id: "race-1", username: "racer", stats, equipment: {}, inventory: [] } as any);
  const getStats = player.getStats;
  player.getStats = (async () => {
    Object.assign(playerCache.get("race-1").stats, { health: 40, mana: 20 });
    return { ...stats, stat_armor: 7 };
  }) as any;
  try {
    const synced: any = await player.synchronizeStats("racer");
    expect([synced.stat_armor, synced.health, synced.mana, synced.total_max_health]).toEqual([7, 40, 20, 100]);
  } finally {
    player.getStats = getStats;
    playerCache.remove("race-1");
  }
});
