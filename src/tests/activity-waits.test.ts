import { expect, test } from "bun:test";
import "./setup";
import { PEER_NEWS, peerNews } from "../cluster/peernews";
import { startWait, timeWords, waitLeft } from "../systems/activities/waits";

// How long a player waits before they may try an activity again. Told to the region's other servers.

test("a wait is one player's and one activity's, however their name is spelled, and runs out", () => {
  startWait("Hero", 901, 60_000, 1000);
  expect([waitLeft("hero", 901, 1000), waitLeft("HERO", 901, 31_000), waitLeft("hero", 901, 61_000), waitLeft("hero", 901, 1000)]).toEqual([60_000, 30_000, 0, 0]);
  startWait("hero", 901, 60_000, 1000);
  expect([waitLeft("hero", 902, 1000), waitLeft("rita", 901, 1000)]).toEqual([0, 0]);
});

test("none is started by no time, and a shorter one does not end one under way", () => {
  startWait("hero", 903, 0, 1000);
  expect(waitLeft("hero", 903, 1000)).toBe(0);
  startWait("hero", 903, 60_000, 1000);
  startWait("hero", 903, 0, 2000);
  startWait("hero", 903, 5000, 2000);
  expect(waitLeft("hero", 903, 2000)).toBe(59_000);
});

test("its time is said in whole words, never less than is left", () => {
  expect([1, 1000, 45_000, 60_000, 89_001, 90_001, 120_000, 3_600_000, 3 * 3_600_000, 3 * 86_400_000].map(timeWords))
    .toEqual(["1 second", "1 second", "45 seconds", "60 seconds", "90 seconds", "2 minutes", "2 minutes", "60 minutes", "3 hours", "3 days"]);
});

test("the region's other servers are told of it, and heed theirs also before the player is there", async () => {
  const sent: any[] = [];
  let heard: any;
  const bus: any = { on: (kind: string, handler: any) => { if (kind === PEER_NEWS) heard = handler; }, toWorld: async (_kind: string, data: any) => void sent.push(data) };
  peerNews.attach(bus, "a", "eu");
  try {
    startWait("Hero", 904, 60_000);
    expect(sent).toEqual([{ name: "activity-wait", region: "eu", data: { username: "hero", activity: 904, ms: 60_000 } }]);
    await heard({ name: "activity-wait", region: "eu", data: { username: "newcomer", activity: 904, ms: 30_000 } }, "b");
    expect(waitLeft("Newcomer", 904)).toBeGreaterThan(29_000);
    // heeding it tells nobody again, and what is no wait is left out
    expect(sent.length).toBe(1);
    await heard({ name: "activity-wait", region: "eu", data: { username: "newcomer", activity: 905, ms: "soon" } }, "b");
    expect(waitLeft("newcomer", 905)).toBe(0);
  } finally {
    peerNews.detach();
  }
});
