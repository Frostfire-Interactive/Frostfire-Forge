import { expect, test } from "bun:test";
import "./setup";
import { PEER_NEWS, peerNews } from "../cluster/peernews";
import { LIMITS } from "../systems/activities/model";
import { isBare, useUp } from "../systems/activities/spots";

// Spots on tiles a player has used up. Told to the region's other servers.

const RULES = { rests: 60_000, around: 48 };

test("a spot is bare to whoever used it, for its activity, on its map, as far as it says, until it is over", () => {
  useUp("Hero", 1, "Vale.json", 100, 100, RULES, 1000);
  const bare = (over: { who?: string; activity?: number; map?: string; x?: number; now?: number } = {}) =>
    isBare(over.who ?? "hero", over.activity ?? 1, over.map ?? "vale", over.x ?? 100, 100, over.now ?? 1000);
  expect([bare(), bare({ x: 148 }), bare({ now: 60_999 })]).toEqual([true, true, true]);
  expect([bare({ who: "rita" }), bare({ activity: 2 }), bare({ map: "cave" }), bare({ x: 149 }), bare({ now: 61_000 })]).toEqual([false, false, false, false, false]);
});

test("one that rests for no time is never bare", () => {
  useUp("hero", 3, "vale", 100, 100, { rests: 0, around: 48 }, 1000);
  expect(isBare("hero", 3, "vale", 100, 100, 1000)).toBe(false);
});

test("the region's other servers are told of it, and heed theirs", async () => {
  const sent: any[] = [];
  let heard: any;
  const bus: any = { on: (kind: string, handler: any) => { if (kind === PEER_NEWS) heard = handler; }, toWorld: async (_kind: string, data: any) => void sent.push(data) };
  peerNews.attach(bus, "a", "eu");
  try {
    useUp("Hero", 4, "vale", 10, 20, RULES);
    const data = { username: "hero", activity: 4, map: "vale", x: 10, y: 20, ...RULES };
    expect(sent).toEqual([{ name: "activity-spot", region: "eu", data }]);
    await heard({ name: "activity-spot", region: "eu", data: { ...data, username: "newcomer" } }, "b");
    expect(isBare("newcomer", 4, "vale", 10, 20)).toBe(true);
    expect(sent.length).toBe(1);
    for (const over of [{ rests: "long" }, { rests: LIMITS.rests + 1 }, { around: -1 }, { x: null, y: "here" }]) await heard({ name: "activity-spot", region: "eu", data: { ...data, username: "other", ...over } }, "b");
    expect(isBare("other", 4, "vale", 10, 20)).toBe(false);
  } finally {
    peerNews.detach();
  }
});
