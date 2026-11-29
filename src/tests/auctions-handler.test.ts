import { describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

const INNER = process.env.AUCTION_HANDLER_INNER === "1";

if (!INNER) {
  test("the auction handler cases pass in a process of their own (the module stand-ins cannot be undone)", () => {
    const run = Bun.spawnSync([process.execPath, "test", import.meta.path], {
      env: { ...process.env, AUCTION_HANDLER_INNER: "1" },
      stdout: "pipe",
      stderr: "pipe",
    });
    const output = `${run.stdout.toString()}\n${run.stderr.toString()}`;
    const passed = Number(/(\d+) pass/.exec(output)?.[1] ?? 0);
    const failed = Number(/(\d+) fail/.exec(output)?.[1] ?? -1);
    if (run.exitCode !== 0 || failed !== 0) console.error(output);
    expect(run.exitCode).toBe(0);
    expect(failed).toBe(0);
    // Every case below ran: a filter or a load error would pass nothing.
    expect(passed).toBe(16);
  }, 120_000);
} else {
  mock.module("../controllers/sqldatabase", () => ({
    ...databaseModule({ default: async () => [] }),
    drainQueries: async () => {},
    setQueryTimeout: () => {},
  }));

  // The receiver and the server start a whole server when loaded: every name they export is stood in for, the ones used here for real.
  const anything: any = new Proxy(function () {}, {
    get: (_target, key) => (key === "then" ? undefined : key === Symbol.toPrimitive ? () => 0 : anything),
    apply: () => anything,
  });
  const exportsOf = async (path: string): Promise<Record<string, any>> => {
    const source = await Bun.file(new URL(path, import.meta.url)).text();
    const names = [
      ...[...source.matchAll(/^export (?:async function|function|const|let|class) ([A-Za-z_0-9]+)/gm)].map((m) => m[1]),
      ...[...source.matchAll(/^export \{([^}]+)\};/gm)].flatMap((m) => m[1].split(",").map((name) => name.trim())),
    ];
    return { ...Object.fromEntries(names.map((name) => [name, anything])), default: anything };
  };
  const serverStandIn = await exportsOf("../socket/server.ts");
  mock.module("../socket/server.ts", () => serverStandIn);
  mock.module("../socket/server", () => serverStandIn);
  const loaderStandIn = await exportsOf("../modules/assetloader.ts");
  mock.module("../modules/assetloader.ts", () => loaderStandIn);
  mock.module("../modules/assetloader", () => loaderStandIn);
  const noticed: string[] = [];
  const refreshed: string[] = [];
  let limited = false;
  const receiverStandIn: Record<string, any> = {
    ...(await exportsOf("../socket/receiver.ts")),
    default: async () => {},
    NPC_INTERACT_RADIUS: 120,
    isQuestRateLimited: () => limited,
    isTrading: () => false,
    subscriptionLocked: () => false,
    sendPacket: (wt: any, packets: any[]) => { for (const p of packets) wt.send(p); },
    sendBelongingsOf: async (who: any) => { refreshed.push(who?.username); },
    sendMailNoticeTo: async (name: string) => { noticed.push(name); },
    sendQuestMarkersFor: async () => {},
  };
  mock.module("../socket/receiver", () => receiverStandIn);

  const calls: Array<{ op: string; args: unknown[] }> = [];
  const HOUR = 3_600_000;
  const listing = (over: Record<string, unknown> = {}) => ({
    id: 5, seller: "selma", item: "Iron Ore", quantity: 4, price: 10_203, deposit: 102,
    listed_at: 0, expires_at: Date.now() + 30 * HOUR, state: "active", buyer: null, settled_at: null, ...over,
  });
  let answer: { ok: boolean; message: string; auction?: unknown } = { ok: true, message: "Done." };
  const auctionsStandIn = {
    post: async (...args: unknown[]) => { calls.push({ op: "post", args }); return answer; },
    buy: async (...args: unknown[]) => { calls.push({ op: "buy", args }); return answer; },
    cancel: async (...args: unknown[]) => { calls.push({ op: "cancel", args }); return answer; },
    expireDue: async () => 0,
    get: async (id: number) => (id === 5 ? listing() : null),
    search: async (...args: unknown[]) => { calls.push({ op: "search", args }); return { rows: [listing()], page: 1, pages: 1 }; },
    mine: async (...args: unknown[]) => { calls.push({ op: "mine", args }); return [listing()]; },
    all: async () => ({ rows: [], page: 1, pages: 1 }),
  };
  mock.module("../systems/auctions", () => ({
    default: auctionsStandIn,
    AUCTION_TABLE: { mysql: "", sqlite: "" },
    AUCTION_PAGE_SIZE: 50,
    ensureAuctionSchema: async () => true,
  }));

  const { default: assetCache } = await import("../services/assetCache");
  const { route } = await import("../socket/handlers/index");
  const auctionHandler = await import("../socket/handlers/auctions");
  const npcHandler = await import("../socket/handlers/npcs");
  const { Events, listener } = await import("../systems/events");

  const npc = (id: number, over: Record<string, unknown> = {}) => ({
    id, map: "town", position: { x: 100, y: 100, direction: "down" }, name: `NPC ${id}`, dialog: "Hello.", hidden: false,
    vendor_items: [], quest_giver: false, innkeeper: false, auctioneer: false, particles: "", sprite_type: "none", ...over,
  });
  await assetCache.add("npcs", [
    npc(1, { auctioneer: true, name: "Auctioneer" }),
    npc(2, { name: "Plain" }),
    npc(3, { auctioneer: true, position: { x: 900, y: 900, direction: "down" } }),
    npc(4, { auctioneer: true, hidden: true }),
  ]);
  await assetCache.add("items", [{ name: "Iron Ore", quality: "common", type: "material", icon: "ore.png" }]);

  const sent: any[] = [];
  const wt = { readyState: 1, data: { id: "conn-1" }, send: (p: Uint8Array) => { sent.push(JSON.parse(new TextDecoder().decode(p))); } };
  let seq = 0;
  const shopper = (over: Record<string, unknown> = {}) => ({
    id: `p${++seq}`, username: "bram", isGuest: false, isDead: false, isGhost: false, permissions: [],
    location: { map: "town", position: { x: 110, y: 100, direction: "down" } }, ...over,
  });
  /** A fresh connection id for each case: the rate limit is per connection. */
  const run = async (handler: { handle(ctx: any): Promise<unknown> }, type: string, data: unknown, who = shopper()) => {
    sent.length = 0;
    calls.length = 0;
    wt.data.id = `conn-${++seq}`;
    await handler.handle({ currentPlayer: who, data, type, wt, resolveNpcForClient: async (n: any) => n } as any);
    return sent;
  };
  const answers = () => sent.filter((p) => p.type === "AUCTION_ANSWER").map((p) => p.data);

  describe("routing", () => {
    test("every auction packet is routed to the auctions module", () => {
      for (const type of ["AUCTION_OPEN", "AUCTION_SEARCH", "AUCTION_POST", "AUCTION_BUY", "AUCTION_MINE", "AUCTION_CANCEL"]) {
        expect(route(type) === (auctionHandler as any) ? type : `${type} not routed`).toBe(type);
      }
    });
  });

  describe("the auctioneer is checked on every request", () => {
    test("an NPC that is not an auctioneer is refused, and nothing is bought", async () => {
      await run(auctionHandler, "AUCTION_BUY", { npcId: 2, id: 5 });
      expect(calls.filter((c) => c.op === "buy")).toEqual([]);
      expect(answers()).toEqual([{ ok: false, message: "They are not an auctioneer." }]);
    });

    test("a hidden auctioneer is refused", async () => {
      await run(auctionHandler, "AUCTION_BUY", { npcId: 4, id: 5 });
      expect(calls.filter((c) => c.op === "buy")).toEqual([]);
      expect(answers()).toEqual([{ ok: false, message: "They are not an auctioneer." }]);
    });

    test("an auctioneer out of reach is refused, and nothing is bought", async () => {
      await run(auctionHandler, "AUCTION_BUY", { npcId: 3, id: 5 });
      expect(calls.filter((c) => c.op === "buy")).toEqual([]);
      expect(answers()).toEqual([{ ok: false, message: "You are too far from the auctioneer." }]);
    });

    test("an auctioneer on another map is refused", async () => {
      await run(auctionHandler, "AUCTION_SEARCH", { npcId: 1, sort: "price", page: 1 }, shopper({ location: { map: "cave", position: { x: 100, y: 100 } } }));
      expect(calls).toEqual([]);
      expect(answers()).toEqual([{ ok: false, message: "You are too far from the auctioneer." }]);
    });

    test("a guest may browse but not buy, post or cancel", async () => {
      await run(auctionHandler, "AUCTION_OPEN", { npcId: 1 }, shopper({ isGuest: true }));
      expect(sent.map((p) => p.type)).toEqual(["AUCTION_LIST"]);
      for (const type of ["AUCTION_BUY", "AUCTION_POST", "AUCTION_CANCEL"]) {
        await run(auctionHandler, type, { npcId: 1, id: 5, item: "Iron Ore", quantity: 1, price: { gold: 1 }, hours: 12 }, shopper({ isGuest: true }));
        expect(calls).toEqual([]);
        expect(answers()).toEqual([{ ok: false, message: "Please create an account to use that feature." }]);
      }
    });
  });

  describe("requests at an auctioneer", () => {
    test("open sends the first page, each row as the client shows it", async () => {
      await run(auctionHandler, "AUCTION_OPEN", { npcId: 1 });
      expect(sent).toHaveLength(1);
      expect(sent[0]).toEqual({
        type: "AUCTION_LIST",
        data: {
          npcId: 1,
          page: 1,
          pages: 1,
          rules: { cutPercent: 5, depositPercent: 1, depositMinCopper: 10, priceMaxGold: 100000 },
          rows: [{
            id: 5,
            item: { name: "Iron Ore", quality: "common", type: "material", icon: "ore.png", quantity: 4 },
            quantity: 4,
            price: { gold: 1, silver: 2, copper: 3 },
            unit: { gold: 0, silver: 25, copper: 50 },
            seller: "Selma",
            band: "long",
            own: false,
          }],
        },
      });
    });

    test("search passes the filters on", async () => {
      await run(auctionHandler, "AUCTION_SEARCH", { npcId: 1, text: "ore", type: "material", quality: "common", sort: "unit", page: 2 });
      expect(calls).toEqual([{ op: "search", args: [{ text: "ore", type: "material", quality: "common", sort: "unit", page: 2 }] }]);
      expect(sent[0].type).toBe("AUCTION_LIST");
    });

    test("mine sends the player's own listings", async () => {
      await run(auctionHandler, "AUCTION_MINE", { npcId: 1 });
      expect(calls).toEqual([{ op: "mine", args: ["bram"] }]);
      expect(sent[0].type).toBe("AUCTION_MINE");
      expect(sent[0].data.rows[0].id).toBe(5);
    });

    test("a row says whether the player is its seller", async () => {
      await run(auctionHandler, "AUCTION_MINE", { npcId: 1 }, shopper({ username: "Selma" }));
      expect(sent[0].data.rows[0].own).toBe(true);
      await run(auctionHandler, "AUCTION_OPEN", { npcId: 1 }, shopper({ username: "Selma" }));
      expect(sent[0].data.rows[0].own).toBe(true);
      await run(auctionHandler, "AUCTION_OPEN", { npcId: 1 });
      expect(sent[0].data.rows[0].own).toBe(false);
    });

    test("a request sent too fast is answered, not dropped", async () => {
      limited = true;
      try {
        await run(auctionHandler, "AUCTION_BUY", { npcId: 1, id: 5 });
      } finally {
        limited = false;
      }
      expect(calls).toEqual([]);
      expect(answers()).toEqual([{ ok: false, message: "You are doing that too fast." }]);
    });

    test("AUCTION_POSTED tells of the listing as stored, not as the request named it", async () => {
      const fired: any[] = [];
      const hear = (event: any) => fired.push(event);
      listener.on(Events.AUCTION_POSTED, hear);
      const stored = listing({ id: 9, seller: "bram", item: "Iron Ore", quantity: 3, price: 5000, listed_at: 1_000, expires_at: 1_000 + 24 * HOUR });
      try {
        answer = { ok: true, message: "Listed 3 Iron Ore.", auction: stored };
        await run(auctionHandler, "AUCTION_POST", { npcId: 1, item: "iron ore", quantity: "3", price: { gold: 0, silver: 50, copper: 0 }, hours: 24 });
        expect(answers()).toEqual([{ ok: true, message: "Listed 3 Iron Ore." }]);
        expect(fired).toHaveLength(1);
        expect(fired[0]).toMatchObject({ npcId: 1, item: "Iron Ore", quantity: 3, price: 5000, hours: 24, auction: stored });
        expect(fired[0].player.username).toBe("bram");
      } finally {
        listener.off(Events.AUCTION_POSTED, hear);
        answer = { ok: true, message: "Done." };
      }
    });

    test("a buy is answered and fires AUCTION_SOLD; a refused buy fires nothing", async () => {
      const fired: any[] = [];
      const hear = (event: any) => fired.push(event);
      listener.on(Events.AUCTION_SOLD, hear);
      try {
        answer = { ok: true, message: "Bought 4 Iron Ore. It is in your mail." };
        await run(auctionHandler, "AUCTION_BUY", { npcId: 1, id: 5 });
        expect(calls.filter((c) => c.op === "buy").map((c) => c.args)).toEqual([["bram", 5]]);
        expect(answers()).toEqual([{ ok: true, message: "Bought 4 Iron Ore. It is in your mail." }]);
        expect(fired).toHaveLength(1);
        expect(fired[0].auction).toMatchObject({ id: 5, seller: "selma", item: "Iron Ore", quantity: 4 });
        expect(fired[0].player.username).toBe("bram");

        answer = { ok: false, message: "That auction is gone." };
        await run(auctionHandler, "AUCTION_BUY", { npcId: 1, id: 5 });
        expect(answers()).toEqual([{ ok: false, message: "That auction is gone." }]);
        expect(fired).toHaveLength(1);
      } finally {
        listener.off(Events.AUCTION_SOLD, hear);
        answer = { ok: true, message: "Done." };
      }
    });

    test("a player cancel is never a staff cancel", async () => {
      await run(auctionHandler, "AUCTION_CANCEL", { npcId: 1, id: 5 }, shopper({ permissions: ["admin.*"] }));
      expect(calls.filter((c) => c.op === "cancel").map((c) => c.args)).toEqual([["bram", 5]]);
    });
  });

  describe("talking", () => {
    test("talking to an auctioneer opens the auction house, with no gossip", async () => {
      await run(npcHandler, "NPC_INTERACT", { npcId: 1 });
      expect(sent.find((p) => p.type === "NPC_GOSSIP")).toBeUndefined();
      const list = sent.find((p) => p.type === "AUCTION_LIST");
      expect(list?.data).toMatchObject({ npcId: 1, page: 1 });
      expect(calls.filter((c) => c.op === "search").length).toBe(1);
    });

    test("talking to an NPC that is not an auctioneer opens no auction house", async () => {
      await run(npcHandler, "NPC_INTERACT", { npcId: 2 });
      expect(sent.find((p) => p.type === "AUCTION_LIST")).toBeUndefined();
      expect(calls.filter((c) => c.op === "search").length).toBe(0);
    });
  });
}
