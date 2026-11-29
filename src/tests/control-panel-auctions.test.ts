import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { characterDatabaseModule } from "./setup";
import { auctionItems, db, resetAuctionDb, run, storedAuction, transaction } from "./auction-db";

// The control panel's auction section against the auction house itself: control-panel.test.ts stands in for the auction house.

mock.module("../config/settings.json", () => ({
  default: { creatures: {} },
  creatures: {},
}));

mock.module("../controllers/sqldatabase", () => characterDatabaseModule({
  default: async (sql: string, params: any[] = []) => run(sql, params),
  transaction,
}));

const assets = new Map<string, any>([["items", auctionItems()]]);
mock.module("../services/assetCache", () => ({
  onWrite: () => () => {},
  changedElsewhere: () => {},
  default: {
    onChange: () => () => {},
    get: async (key: string) => assets.get(key) ?? null,
    set: async (key: string, value: any) => assets.set(key, value),
    add: async (key: string, value: any) => assets.set(key, value),
  },
}));

const configuredEngine = process.env.DATABASE_ENGINE;
delete process.env.DATABASE_ENGINE;

const { clearCaches } = await import("../services/datacache");
const { default: playerCache } = await import("../services/playermanager");
const { coinsOf } = await import("../systems/currency");
const panel = await import("../systems/controlpanel");

const NOW = Date.now();
const SESSION = "7301";
const noticed: string[] = [];
const staff = () => {
  const live = {
    id: SESSION, userid: 9301, username: "cpa_staff", isAdmin: true, isGuest: false, isStealth: false, isNoclip: false, isDead: false, isGhost: false,
    permissions: ["admin.auction"], stats: { level: 3 }, location: { map: "overworld.json", position: { x: 10, y: 20, direction: "down" } },
  };
  playerCache.add(SESSION, live);
  return live;
};
const noCommands = async () => { throw new Error("The auction section runs no chat command"); };

let quiet: Array<ReturnType<typeof spyOn>>;
beforeAll(() => {
  quiet = [spyOn(console, "log"), spyOn(console, "warn"), spyOn(console, "error")].map((spy) => spy.mockImplementation(() => {}));
  panel.setControlPanelBridge({
    restartScheduled: () => false,
    status: () => ({ eventLoopLagMs: 0, whitelistEnabled: false, whitelisted: 0, creatures: {} }),
    worlds: async () => [],
    mailNotice: async (username: string) => { noticed.push(username); },
  });
});
afterAll(async () => {
  for (const spy of quiet) spy.mockRestore();
  panel.setControlPanelBridge(null);
  playerCache.remove(SESSION);
  if (configuredEngine !== undefined) process.env.DATABASE_ENGINE = configuredEngine;
  await clearCaches();
});
beforeEach(async () => {
  resetAuctionDb();
  noticed.length = 0;
  await clearCaches();
});

describe("the control panel's auction section, with the auction house itself", () => {
  test("the list finds a seller's listings, settled ones too, the newest first", async () => {
    const own = storedAuction(NOW);
    const other = storedAuction(NOW, { seller: "ally", item: "Rat Tail" });
    const sold = storedAuction(NOW, { state: "sold", buyer: "ally", settled_at: NOW });
    const actor = staff();
    const listed = await panel.handlePanelPacket(actor, "CONTROL_PANEL_QUERY", { kind: "auction_list", seller: " Hero ", page: 1 }, noCommands);
    expect(listed).toMatchObject({ kind: "results", data: { kind: "auction_list", seller: "Hero", page: 1, pages: 1 } });
    expect((listed.data as any).rows.map((row: any) => row.id)).toEqual([sold.id, own.id]);

    const ore = await panel.handlePanelPacket(actor, "CONTROL_PANEL_QUERY", { kind: "auction_list", text: "  rat ", state: "active" }, noCommands);
    expect((ore.data as any).rows.map((row: any) => row.id)).toEqual([other.id]);
  });

  test("a staff cancel mails the item back with the deposit refunded, and tells the seller", async () => {
    const row = storedAuction(NOW, { deposit: 250 });
    const done = await panel.handlePanelPacket(staff(), "CONTROL_PANEL_ACTION", { action: "auction_cancel", requestId: "a1", id: row.id, confirm: true }, noCommands);
    expect(done).toMatchObject({ kind: "result", data: { ok: true, replies: ["Auction cancelled. The item was mailed to Hero."] } });
    expect(db.tables.auctions[0]).toMatchObject({ state: "cancelled" });
    const [back] = db.tables.mail.filter((mail) => mail.recipient === "hero");
    expect(back).toMatchObject({
      sender: "Auction House", subject: "Auction cancelled: Iron Ore x4", items: JSON.stringify([{ name: "Iron Ore", quantity: 4 }]), ...coinsOf(250),
    });
    expect(noticed).toEqual(["hero"]);
  });

  test("a listing already settled is not cancelled, and nobody is told", async () => {
    const row = storedAuction(NOW, { state: "sold", buyer: "ally", settled_at: NOW });
    const refused = await panel.handlePanelPacket(staff(), "CONTROL_PANEL_ACTION", { action: "auction_cancel", requestId: "a2", id: row.id, confirm: true }, noCommands);
    expect(refused).toMatchObject({ kind: "result", data: { ok: false, errors: ["That auction is gone."] } });
    expect(db.tables.mail).toEqual([]);
    expect(noticed).toEqual([]);
  });
});
