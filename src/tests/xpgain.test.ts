import { afterEach, expect, spyOn, test } from "bun:test";
import "./setup";

// What follows experience: the stats held and sent, and the level reached.

const { gainXp, showXp } = await import("../systems/xpgain");
const { default: playerSystem } = await import("../systems/player");
const { default: playerCache } = await import("../services/playermanager");
const { listener } = await import("../modules/event_bus");
const { Events } = await import("../systems/events");

const spies: Array<{ mockRestore(): void }> = [];
const levels: any[] = [];
const hear = (event: any) => levels.push([event.player.username, event.level]);
listener.on(Events.PLAYER_LEVEL_UP, hear);
afterEach(() => {
  for (const spy of spies.splice(0)) spy.mockRestore();
  playerCache.remove("1");
  levels.length = 0;
});

function hero() {
  const sent: any[] = [];
  const p: any = { id: "1", username: "hero", location: { map: "m", position: { x: 0, y: 0 } }, stats: { level: 5, xp: 0, max_xp: 100 }, wt: { readyState: 1, send: (data: any) => sent.push(JSON.parse(new TextDecoder().decode(data))) } };
  playerCache.add(p.id, p);
  return { p, sent };
}
const answers = (result: unknown) => spies.push(
  spyOn(playerSystem, "increaseXp").mockImplementation((async () => result) as any),
  spyOn(playerSystem, "synchronizeStats").mockImplementation((async () => undefined) as any),
);

test("experience is added to what is held and sent, with how much over the player", async () => {
  const { p, sent } = hero();
  answers({ xp: 30, level: 5, max_xp: 100 });
  const gain = await gainXp("hero", 30, 5);
  expect(gain).toEqual({ amount: 30, before: 5, result: { xp: 30, level: 5, max_xp: 100 } });
  await showXp(p, gain!, { creatureId: null });
  expect(playerCache.get("1").stats).toMatchObject({ xp: 30, level: 5 });
  expect(sent.find((packet) => packet.type === "CREATURE_XP").data).toEqual({ creatureId: null, amount: 30 });
  expect(levels).toEqual([]);
});

test("a level reached is told once, with its health", async () => {
  const { p } = hero();
  answers({ xp: 0, level: 6, max_xp: 200 });
  await showXp(p, (await gainXp("hero", 100, 5))!, { creatureId: null });
  expect(levels).toEqual([["hero", 6]]);
  expect(playerCache.get("1").stats).toMatchObject({ level: 6, max_xp: 200, health: playerSystem.getMaxHealthForLevel(6) });
});

test("nothing for no amount, for one past what the stats table holds, and for a player with no stats", async () => {
  hero();
  answers([]);
  expect(await gainXp("hero", 0, 5)).toBeNull();
  expect(await gainXp("hero", 3_000_000_000, 5)).toBeNull();
  expect(await gainXp("hero", Number.NaN, 5)).toBeNull();
  expect(await gainXp("hero", 10, 5)).toBeNull();
});
