import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { characterDatabaseModule } from "./setup";
import { auctionItems, db, mine, resetAuctionDb, run, storedAuction, transaction, type Row } from "./auction-db";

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
  default: {
    onChange: () => () => {},
    get: async (key: string) => assets.get(key) ?? null,
    set: async (key: string, value: any) => assets.set(key, value),
    add: async (key: string, value: any) => assets.set(key, value),
  },
}));

// The systems compare names the way the configured database does: these tests are of MySQL, the default.
const configuredEngine = process.env.DATABASE_ENGINE;
delete process.env.DATABASE_ENGINE;

const { clearCaches } = await import("../services/datacache");
const { default: log } = await import("../modules/logger");
const { coinsOf, coinsWorth } = await import("../systems/currency");
const { depositFor, payoutOf } = await import("../systems/auctionrules");
const { loadGameSettings } = await import("../systems/gamesettings/store");
const { Events, listener } = await import("../systems/events");
const { default: auctions, AUCTION_TABLE, ensureAuctionPermission, ensureAuctionSchema } = await import("../systems/auctions");

let logged: Array<ReturnType<typeof spyOn>>;
beforeAll(() => {
  logged = [spyOn(log, "info"), spyOn(log, "warn"), spyOn(log, "error")].map((spy) => spy.mockImplementation(() => {}));
});
afterAll(async () => {
  for (const spy of logged) spy.mockRestore();
  if (configuredEngine !== undefined) process.env.DATABASE_ENGINE = configuredEngine;
  else delete process.env.DATABASE_ENGINE;
  await loadGameSettings({ read: async () => [] });
  await clearCaches();
});
const warned = (): string[] => logged[1].mock.calls.map((call: unknown[]) => String(call[0]));
const errors = (): string[] => logged[2].mock.calls.map((call: unknown[]) => String(call[0]));

// ------------------------------------------------------------------ fixtures

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
const DAY = 86_400_000;
const coins = (gold = 0, silver = 0, copper = 0) => ({ gold, silver, copper });
const START = coinsWorth(coins(1, 2, 50));
const holds = (username: string) => Object.fromEntries(db.tables.inventory.filter(mine(username)).map((row) => [row.item, row.quantity]));
const purse = (username: string) => {
  const row = db.tables.currency.find(mine(username));
  return row ? coinsWorth({ copper: row.copper, silver: row.silver, gold: row.gold }) : 0;
};
const mailOf = (recipient: string) => db.tables.mail.filter((row) => row.recipient === recipient);
const subjects = (recipient: string) => mailOf(recipient).map((row) => row.subject);
const listing = (over: Row = {}) => ({ item: "Iron Ore", quantity: 4, price: coins(0, 50, 0), hours: 12, ...over });
/** A listing already in the table. */
const stored = (over: Row = {}) => storedAuction(NOW, over);
const setting = (setting_key: string, value: string) => ({ setting_key, value, updated_by: "tester", updated_at: 1 });

beforeEach(async () => {
  resetAuctionDb();
  delete process.env.DATABASE_ENGINE;
  for (const spy of logged) spy.mockClear();
  await clearCaches();
});
afterEach(() => {
  delete process.env.DATABASE_ENGINE;
});

// -------------------------------------------------------------------- schema

describe("auction schema", () => {
  test("makes the auctions table, its cut column and settled index, and npcs.auctioneer when they are missing", async () => {
    expect(await ensureAuctionSchema()).toBe(true);
    expect(db.sent.some((text) => text.includes("CREATE TABLE IF NOT EXISTS auctions"))).toBe(true);
    expect(db.sent).toContain("ALTER TABLE auctions ADD COLUMN cut INT NOT NULL DEFAULT 5");
    expect(db.sent).toContain("CREATE INDEX idx_auctions_settled ON auctions (settled_at)");
    expect(db.sent).toContain("ALTER TABLE npcs ADD COLUMN auctioneer INT NOT NULL DEFAULT 0");
  });

  test("adds nothing that is already there", async () => {
    db.columns = new Set(["npcs.auctioneer", "auctions.cut"]);
    db.indexes = new Set(["idx_auctions_settled"]);
    expect(await ensureAuctionSchema()).toBe(true);
    expect(db.sent.some((text) => text.startsWith("ALTER TABLE"))).toBe(false);
    expect(db.sent.some((text) => text.startsWith("CREATE INDEX"))).toBe(false);
  });

  test("a column or index another realm made first is taken as made", async () => {
    db.failing = (text) => {
      if (text.startsWith("ALTER TABLE auctions")) { db.columns.add("auctions.cut"); return true; }
      if (text.startsWith("CREATE INDEX")) { db.indexes.add("idx_auctions_settled"); return true; }
      return false;
    };
    expect(await ensureAuctionSchema()).toBe(true);
  });

  test("SQLite: makes the table and its indexes, and adds the columns as integers", async () => {
    process.env.DATABASE_ENGINE = "sqlite";
    expect(await ensureAuctionSchema()).toBe(true);
    expect(db.sent.some((text) => text.includes("CREATE TABLE IF NOT EXISTS auctions") && text.includes("INTEGER PRIMARY KEY AUTOINCREMENT"))).toBe(true);
    for (const index of ["(state, item)", "(state, expires_at)", "(seller, state)", "(settled_at)"]) {
      expect(db.sent.some((text) => text.startsWith("CREATE INDEX IF NOT EXISTS") && text.endsWith(`ON auctions ${index}`))).toBe(true);
    }
    expect(db.sent).toContain("ALTER TABLE auctions ADD COLUMN cut INTEGER NOT NULL DEFAULT 5");
    expect(db.sent).toContain("ALTER TABLE npcs ADD COLUMN auctioneer INTEGER NOT NULL DEFAULT 0");
  });

  test("the table holds the columns of the design, no foreign key", () => {
    for (const sql of [AUCTION_TABLE.mysql, AUCTION_TABLE.sqlite]) {
      for (const column of ["seller", "seller_id", "item", "quantity", "price", "deposit", "cut", "listed_at", "expires_at", "state", "buyer", "settled_at"]) {
        expect(sql).toMatch(new RegExp(`\\b${column}\\b`));
      }
      expect(sql).not.toMatch(/FOREIGN KEY|REFERENCES/);
    }
    expect(AUCTION_TABLE.mysql).toContain("INDEX idx_auctions_state_item (state, item)");
    expect(AUCTION_TABLE.mysql).toContain("INDEX idx_auctions_state_expires (state, expires_at)");
    expect(AUCTION_TABLE.mysql).toContain("INDEX idx_auctions_seller_state (seller, state)");
    expect(AUCTION_TABLE.mysql).toContain("INDEX idx_auctions_settled (settled_at)");
    expect(AUCTION_TABLE.mysql).toContain("cut INT NOT NULL DEFAULT 5");
    expect(AUCTION_TABLE.sqlite).toContain("cut INTEGER NOT NULL DEFAULT 5");
    expect(AUCTION_TABLE.mysql).toContain("state VARCHAR(16) NOT NULL DEFAULT 'active'");
  });

  test("a database that refuses is logged as a warning and reported, not thrown", async () => {
    db.failing = (text) => text.includes("CREATE TABLE");
    expect(await ensureAuctionSchema()).toBe(false);
    expect(warned().some((message) => message.includes("[Auctions] The auction tables could not be made"))).toBe(true);
  });

  test("the admin.auction permission is put in the list once, on MySQL and SQLite", async () => {
    await ensureAuctionPermission();
    await ensureAuctionPermission();
    expect(db.sent.filter((text) => text === "INSERT IGNORE INTO permission_types (name) VALUES ('admin.auction')")).toHaveLength(2);
    expect([...db.permissions]).toEqual(["admin.auction"]);
    process.env.DATABASE_ENGINE = "sqlite";
    await ensureAuctionPermission();
    expect(db.sent.at(-1)).toBe("INSERT OR IGNORE INTO permission_types (name) VALUES ('admin.auction')");
    expect([...db.permissions]).toEqual(["admin.auction"]);
  });

  test("with no permission_types table nothing is thrown", async () => {
    db.failing = (text) => text.includes("permission_types");
    await ensureAuctionPermission();
    expect(db.permissions.size).toBe(0);
  });
});

// ------------------------------------------------------------------- posting

describe("posting", () => {
  test("the item and the deposit leave the seller, and the listing is active", async () => {
    const answer = await auctions.post("Hero", listing(), NOW);
    expect(answer).toMatchObject({ ok: true, message: "Listed 4 Iron Ore." });
    expect(holds("hero")["Iron Ore"]).toBe(6);
    expect(purse("hero")).toBe(START - depositFor(5000, 12));
    expect(db.tables.auctions).toHaveLength(1);
    expect(db.tables.auctions[0]).toMatchObject({
      seller: "hero", item: "Iron Ore", quantity: 4, price: 5000, deposit: depositFor(5000, 12), cut: 5,
      listed_at: NOW, expires_at: NOW + 12 * HOUR, state: "active", buyer: null, settled_at: null,
    });
    expect(Number(db.tables.auctions[0].seller_id)).toBeGreaterThan(0);
  });

  test("the answer carries the listing as stored: the item as the bags name it, the quantity listed", async () => {
    const answer = await auctions.post("hero", listing({ item: "iron ore", quantity: 3 }), NOW);
    expect(answer.ok).toBe(true);
    const row = db.tables.auctions[0];
    expect((answer as any).auction).toEqual({
      id: row.id, seller: "hero", item: "Iron Ore", quantity: 3, price: 5000, deposit: depositFor(5000, 12), cut: 5,
      listed_at: NOW, expires_at: NOW + 12 * HOUR, state: "active", buyer: null, settled_at: null,
    });
  });

  test("the deposit grows with the hours", async () => {
    await auctions.post("hero", listing({ hours: 24 }), NOW);
    expect(db.tables.auctions[0]).toMatchObject({ deposit: depositFor(5000, 24), expires_at: NOW + 24 * HOUR });
    expect(purse("hero")).toBe(START - depositFor(5000, 24));
  });

  test("refusals take nothing", async () => {
    const refused = async (raw: Row, message: string) => {
      expect(await auctions.post("hero", listing(raw), NOW)).toEqual({ ok: false, message });
    };
    await refused({ item: "Sealed Letter", quantity: 1 }, "Sealed Letter is a quest item and cannot be listed.");
    await refused({ item: "Home Stone", quantity: 1 }, "Home Stone cannot be listed.");
    await refused({ item: "Bound Ring", quantity: 1 }, "Bound Ring is soulbound and cannot be listed.");
    await refused({ item: "Iron Helmet", quantity: 1 }, "Iron Helmet is in use and cannot be listed.");
    await refused({ quantity: 11 }, "You do not have 11 Iron Ore.");
    await refused({ price: coins(100001) }, "That price is too high.");
    await refused({ price: coins() }, "The price must be more than nothing.");
    await refused({ hours: 48 }, "Choose 2, 6, 12 or 24 hours.");
    await refused({ price: coins(200), hours: 24 }, "You cannot afford the deposit.");
    expect(db.tables.auctions).toEqual([]);
    expect(holds("hero")["Iron Ore"]).toBe(10);
    expect(purse("hero")).toBe(START);
  });

  test("only the spare part of a stack can be listed", async () => {
    db.tables.inventory[0].quantity = 4;
    db.tables.inventory[0].equipped = 1;
    await clearCaches();
    expect(await auctions.post("hero", listing({ quantity: 4 }), NOW)).toEqual({ ok: false, message: "Only 3 Iron Ore can be listed: the rest is in use." });
    expect(await auctions.post("hero", listing({ quantity: 3 }), NOW)).toMatchObject({ ok: true });
    expect(holds("hero")["Iron Ore"]).toBe(1);
  });

  test("a seller has 20 listings at most", async () => {
    for (let index = 0; index < 20; index++) stored();
    expect(await auctions.post("hero", listing(), NOW)).toEqual({ ok: false, message: "You already have 20 auctions listed." });
    expect(db.tables.auctions).toHaveLength(20);
    expect(holds("hero")["Iron Ore"]).toBe(10);
    expect(purse("hero")).toBe(START);
  });

  test("a failed write leaves everything as it was", async () => {
    db.failing = (sql) => sql.startsWith("INSERT INTO auctions");
    expect(await auctions.post("hero", listing(), NOW)).toEqual({ ok: false, message: "The auction could not be posted." });
    db.failing = null;
    expect(db.tables.auctions).toEqual([]);
    expect(holds("hero")["Iron Ore"]).toBe(10);
    expect(purse("hero")).toBe(START);
  });

  test("items that left the bags while posting are told as the item, not as a gone auction", async () => {
    db.guardOn = (sql) => sql.startsWith("UPDATE inventory");
    expect(await auctions.post("hero", listing(), NOW)).toEqual({ ok: false, message: "You no longer have that item." });
    expect(db.guarded).toEqual([0]);
    expect(db.tables.auctions).toEqual([]);
    expect(purse("hero")).toBe(START);
  });
});

// ------------------------------------------------------------------- buying

describe("buying", () => {
  test("the buyer pays, the item and the payout go by mail, and the listing is sold", async () => {
    const row = stored();
    expect(await auctions.buy("Ally", row.id, NOW)).toEqual({ ok: true, message: "Bought 4 Iron Ore. It is in your mail." });
    expect(purse("ally")).toBe(coinsWorth(coins(5)) - 5000);
    expect(db.tables.auctions[0]).toMatchObject({ state: "sold", buyer: "ally", settled_at: NOW });
    const [won] = mailOf("ally");
    expect(won).toMatchObject({ subject: "Auction won: Iron Ore x4", items: JSON.stringify([{ name: "Iron Ore", quantity: 4 }]), gold: 0, silver: 0, copper: 0 });
    const [sold] = mailOf("hero");
    expect(sold).toMatchObject({ subject: "Auction sold: Iron Ore x4", items: "[]", ...coinsOf(payoutOf(5000)) });
    expect(purse("hero")).toBe(START);
  });

  test("a listing keeps the cut it was listed with when staff change the cut", async () => {
    await loadGameSettings({ read: async () => [] });
    expect((await auctions.post("hero", listing(), NOW)).ok).toBe(true);
    await loadGameSettings({ read: async () => [setting("auctionCutPercent", "10")] });
    try {
      expect((await auctions.buy("ally", db.tables.auctions[0].id, NOW)).ok).toBe(true);
      // 5% of 5000 is 250: the seller is paid 4750, not the 4500 a 10% cut would leave.
      expect(mailOf("hero")[0]).toMatchObject({ subject: "Auction sold: Iron Ore x4", ...coinsOf(4750) });
      expect(db.tables.auctions[0].cut).toBe(5);
      expect(payoutOf(5000)).toBe(4500);
    } finally {
      await loadGameSettings({ read: async () => [] });
    }
  });

  test("a listing posted while the cut is 10% pays out at 10%", async () => {
    await loadGameSettings({ read: async () => [setting("auctionCutPercent", "10")] });
    try {
      expect((await auctions.post("hero", listing(), NOW)).ok).toBe(true);
    } finally {
      await loadGameSettings({ read: async () => [] });
    }
    expect(db.tables.auctions[0].cut).toBe(10);
    expect((await auctions.buy("ally", db.tables.auctions[0].id, NOW)).ok).toBe(true);
    expect(mailOf("hero")[0]).toMatchObject(coinsOf(4500));
  });

  test("a seller cannot buy their own listing", async () => {
    const row = stored();
    expect(await auctions.buy("hero", row.id, NOW)).toEqual({ ok: false, message: "You cannot buy your own auction." });
    expect(db.tables.auctions[0].state).toBe("active");
  });

  test("a buyer short of coins is refused and the listing stays", async () => {
    const row = stored({ price: coinsWorth(coins(6)) });
    expect(await auctions.buy("ally", row.id, NOW)).toEqual({ ok: false, message: "You cannot afford that." });
    expect(db.tables.auctions[0].state).toBe("active");
    expect(purse("ally")).toBe(coinsWorth(coins(5)));
    expect(db.tables.mail).toEqual([]);
  });

  test("a listing that is not there, or not active, is gone", async () => {
    expect(await auctions.buy("ally", 999, NOW)).toEqual({ ok: false, message: "That auction is gone." });
    const sold = stored({ state: "sold", buyer: "cara", settled_at: NOW - 1 });
    expect(await auctions.buy("ally", sold.id, NOW)).toEqual({ ok: false, message: "That auction is gone." });
  });

  test("a listing whose seller no longer exists cannot be bought", async () => {
    const row = stored({ seller: "ghost" });
    expect(await auctions.buy("ally", row.id, NOW)).toEqual({ ok: false, message: "That auction is gone." });
    expect(purse("ally")).toBe(coinsWorth(coins(5)));
    expect(db.tables.auctions[0].state).toBe("active");
  });

  test("two buyers at once: one sale, one refusal, one item mailed", async () => {
    const row = stored();
    const answers = await Promise.all([auctions.buy("ally", row.id, NOW), auctions.buy("cara", row.id, NOW)]);
    expect(answers.filter((answer) => answer.ok)).toHaveLength(1);
    expect(answers.filter((answer) => !answer.ok)).toEqual([{ ok: false, message: "That auction is gone." }]);
    // Both read the listing as active: the guarded update is what stopped the second.
    expect(db.guarded).toEqual([0]);
    const won = db.tables.mail.filter((mail) => mail.subject.startsWith("Auction won"));
    expect(won).toHaveLength(1);
    expect(subjects("hero")).toEqual(["Auction sold: Iron Ore x4"]);
    expect(purse("ally") + purse("cara")).toBe(2 * coinsWorth(coins(5)) - 5000);
  });

  test("a buy racing a cancel: exactly one goes through", async () => {
    const row = stored();
    const [bought, cancelled] = await Promise.all([auctions.buy("ally", row.id, NOW), auctions.cancel("hero", row.id, {}, NOW)]);
    expect([bought.ok, cancelled.ok].filter(Boolean)).toHaveLength(1);
    expect(db.guarded).toEqual([0]);
    const itemMails = db.tables.mail.filter((mail) => mail.items !== "[]");
    expect(itemMails).toHaveLength(1);
    if (bought.ok) {
      expect(db.tables.auctions[0].state).toBe("sold");
      expect(purse("ally")).toBe(coinsWorth(coins(5)) - 5000);
    } else {
      expect(db.tables.auctions[0].state).toBe("cancelled");
      expect(purse("ally")).toBe(coinsWorth(coins(5)));
    }
  });

  test("past its time a listing cannot be bought; the sweep mails the item back once", async () => {
    const row = stored({ expires_at: NOW });
    expect(await auctions.buy("ally", row.id, NOW + 1)).toEqual({ ok: false, message: "That auction is gone." });
    expect(purse("ally")).toBe(coinsWorth(coins(5)));
    expect(await auctions.expireDue(NOW + 1)).toBe(1);
    expect(db.tables.auctions[0]).toMatchObject({ state: "expired", settled_at: NOW + 1 });
    expect(subjects("hero")).toEqual(["Auction expired: Iron Ore x4"]);
    expect(mailOf("hero")[0].items).toBe(JSON.stringify([{ name: "Iron Ore", quantity: 4 }]));
    expect(await auctions.expireDue(NOW + 2)).toBe(0);
    expect(mailOf("hero")).toHaveLength(1);
  });
});

// ---------------------------------------------------------------- cancelling

describe("cancelling", () => {
  test("a seller's cancel mails the item back and keeps the deposit", async () => {
    const row = stored();
    expect(await auctions.cancel("Hero", row.id, {}, NOW)).toEqual({ ok: true, message: "Auction cancelled. The item is in your mail." });
    expect(db.tables.auctions[0]).toMatchObject({ state: "cancelled", settled_at: NOW });
    const [back] = mailOf("hero");
    expect(back).toMatchObject({ subject: "Auction cancelled: Iron Ore x4", items: JSON.stringify([{ name: "Iron Ore", quantity: 4 }]), gold: 0, silver: 0, copper: 0 });
  });

  test("staff cancel refunds the deposit in the mail", async () => {
    const row = stored({ deposit: 250 });
    expect(await auctions.cancel("boss", row.id, { staff: true }, NOW)).toMatchObject({ ok: true });
    expect(mailOf("hero")[0]).toMatchObject({ subject: "Auction cancelled: Iron Ore x4", ...coinsOf(250) });
  });

  test("nobody else may cancel it, and a settled one is gone", async () => {
    const row = stored();
    expect(await auctions.cancel("ally", row.id, {}, NOW)).toEqual({ ok: false, message: "That is not your auction." });
    expect(db.tables.auctions[0].state).toBe("active");
    const sold = stored({ state: "sold" });
    expect(await auctions.cancel("hero", sold.id, {}, NOW)).toEqual({ ok: false, message: "That auction is gone." });
    expect(db.tables.mail).toEqual([]);
  });
});

// ------------------------------------------------------------------ the sweep

describe("the sweep", () => {
  /** The listings AUCTION_EXPIRED is fired for while `work` runs. */
  const expiredDuring = async (work: () => Promise<unknown>): Promise<number[]> => {
    const fired: number[] = [];
    const heard = (event: { auction: { id: number } }) => fired.push(event.auction.id);
    listener.on(Events.AUCTION_EXPIRED, heard);
    try {
      await work();
    } finally {
      listener.off(Events.AUCTION_EXPIRED, heard);
    }
    return fired;
  };

  test("the listing of a seller who no longer exists, past its time, is cancelled with no mail and no AUCTION_EXPIRED", async () => {
    stored({ seller: "ghost", expires_at: NOW - 1 });
    expect(await expiredDuring(() => auctions.expireDue(NOW))).toEqual([]);
    expect(db.tables.auctions[0]).toMatchObject({ state: "cancelled", settled_at: NOW });
    expect(db.tables.mail).toEqual([]);
  });

  test("the sweep cancels a deleted seller's listing past its time, and fires no AUCTION_EXPIRED for it", async () => {
    const gone = stored({ seller: "ghost", expires_at: NOW - 1 });
    const due = stored({ expires_at: NOW - 1 });
    expect(await expiredDuring(() => auctions.sweep(NOW))).toEqual([due.id]);
    expect(db.tables.auctions.find((row) => row.id === gone.id)).toMatchObject({ state: "cancelled", settled_at: NOW });
    expect(db.tables.auctions.find((row) => row.id === due.id)).toMatchObject({ state: "expired" });
    expect(subjects("hero")).toEqual(["Auction expired: Iron Ore x4"]);
    expect(subjects("ghost")).toEqual([]);
  });

  test("a deleted seller's listings are cancelled and dropped at once, not at their time, with no mail", async () => {
    const gone = stored({ seller: "ghost" });
    const kept = stored();
    await auctions.sweep(NOW);
    expect(db.tables.auctions.find((row) => row.id === gone.id)).toMatchObject({ state: "cancelled", settled_at: NOW });
    expect(db.tables.auctions.find((row) => row.id === kept.id)).toMatchObject({ state: "active" });
    expect(db.tables.mail).toEqual([]);
  });

  test("rows that keep failing do not stop the rows after them, a run takes 200 at most, and each failure is logged once", async () => {
    db.nextId = 1000;
    const broken = new Set<number>();
    for (let index = 0; index < 250; index++) broken.add(stored({ expires_at: NOW - 10 * HOUR + index }).id);
    const good = stored({ expires_at: NOW - 1 });
    db.failing = (sql, params) => sql.startsWith("UPDATE auctions SET state = 'expired'") && broken.has(Number(params[1]));
    const tried = () => db.sent.filter((text) => text.startsWith("UPDATE auctions SET state = 'expired'")).length;
    const ended = () => errors().filter((message) => message.includes("could not be ended"));

    // The first run takes 200 of the failing rows and no more.
    expect(await auctions.expireDue(NOW)).toBe(0);
    expect(tried()).toBe(200);
    expect(db.tables.auctions.find((row) => row.id === good.id)).toMatchObject({ state: "active" });
    // The next takes up after them and reaches the good row.
    expect(await auctions.expireDue(NOW)).toBe(1);
    expect(tried()).toBe(251);
    expect(db.tables.auctions.find((row) => row.id === good.id)).toMatchObject({ state: "expired", settled_at: NOW });
    expect(ended()).toHaveLength(250);
    // From the start again: the same failures are not logged twice.
    expect(await auctions.expireDue(NOW + 1)).toBe(0);
    expect(tried()).toBe(451);
    expect(ended()).toHaveLength(250);
    // Once the rows work again, later runs settle them.
    db.failing = null;
    await auctions.expireDue(NOW + 2);
    await auctions.expireDue(NOW + 2);
    expect(db.tables.auctions.filter((row) => row.state === "active")).toEqual([]);
  });

  test("a failing row that another change then settles is forgotten, so a new failure of it is logged again", async () => {
    db.nextId = 2000;
    const row = stored({ expires_at: NOW - 1 });
    const ended = () => errors().filter((message) => message.includes(`Auction ${row.id} could not be ended`));
    db.failing = (sql) => sql.startsWith("UPDATE auctions SET state = 'expired'");
    await auctions.expireDue(NOW);
    expect(ended()).toHaveLength(1);
    // A buyer or another server settles it first.
    db.failing = null;
    db.guardOn = (sql) => sql.startsWith("UPDATE auctions SET state = 'expired'");
    expect(await auctions.expireDue(NOW)).toBe(0);
    db.guardOn = null;
    db.failing = (sql) => sql.startsWith("UPDATE auctions SET state = 'expired'");
    await auctions.expireDue(NOW);
    expect(ended()).toHaveLength(2);
  });

  test("a failing row settled where the sweep does not see it is forgotten once the sweep has been through every due row", async () => {
    db.nextId = 3000;
    const row = stored({ expires_at: NOW - 1 });
    const ended = () => errors().filter((message) => message.includes(`Auction ${row.id} could not be ended`));
    db.failing = (sql) => sql.startsWith("UPDATE auctions SET state = 'expired'");
    await auctions.expireDue(NOW);
    expect(ended()).toHaveLength(1);
    // Settled by a buyer: no longer due, so the next run does not meet it.
    db.tables.auctions[0].state = "sold";
    await auctions.expireDue(NOW);
    // (made active again only to show that it was forgotten)
    db.tables.auctions[0].state = "active";
    await auctions.expireDue(NOW);
    expect(ended()).toHaveLength(2);
  });

  test("a listener that throws on AUCTION_EXPIRED does not count the listing as failed", async () => {
    stored({ expires_at: NOW - 1 });
    const loud = () => { throw new Error("listener broke"); };
    listener.on(Events.AUCTION_EXPIRED, loud);
    try {
      expect(await auctions.expireDue(NOW)).toBe(1);
    } finally {
      listener.off(Events.AUCTION_EXPIRED, loud);
    }
    expect(db.tables.auctions[0].state).toBe("expired");
    expect(errors().filter((message) => message.includes("could not be ended"))).toEqual([]);
  });

  test("settled listings are deleted 30 days after by the sweep, at most once an hour, a limited number at a time", async () => {
    const at = NOW + 100 * DAY;
    storedAuction(at, { state: "sold", settled_at: at - 31 * DAY });
    const recent = storedAuction(at, { state: "cancelled", settled_at: at - 29 * DAY });
    const live = storedAuction(at, { expires_at: at + HOUR });
    expect(await auctions.sweep(at)).toBe(0);
    expect(db.tables.auctions.map((row) => row.id)).toEqual([recent.id, live.id]);
    expect(db.sent).toContain("DELETE FROM auctions WHERE state <> 'active' AND settled_at < ? LIMIT 1000");

    // Within the hour nothing more is deleted; after it, the next sweep deletes again.
    const later = storedAuction(at, { state: "sold", settled_at: at - 40 * DAY });
    await auctions.sweep(at + 30 * 60_000);
    expect(db.tables.auctions.some((row) => row.id === later.id)).toBe(true);
    await auctions.sweep(at + HOUR);
    expect(db.tables.auctions.some((row) => row.id === later.id)).toBe(false);
  });

  test("SQLite deletes through a limited list of ids", async () => {
    process.env.DATABASE_ENGINE = "sqlite";
    const at = NOW + 200 * DAY;
    storedAuction(at, { state: "sold", settled_at: at - 31 * DAY });
    await auctions.sweep(at);
    expect(db.sent).toContain("DELETE FROM auctions WHERE id IN (SELECT id FROM auctions WHERE state <> 'active' AND settled_at < ? LIMIT 1000)");
    expect(db.tables.auctions).toEqual([]);
  });

  test("a sweep still running is not started again", async () => {
    stored({ expires_at: NOW - 1 });
    const first = auctions.sweep(NOW + 300 * DAY);
    const second = auctions.sweep(NOW + 300 * DAY);
    expect(second).toBe(first);
    expect(await first).toBe(1);
    expect(subjects("hero")).toEqual(["Auction expired: Iron Ore x4"]);
  });
});

// ----------------------------------------------------------------- searching

describe("searching", () => {
  test("looking through the listings asks the database once; what is listed, bought or cancelled here shows at once", async () => {
    const one = stored({ price: 1000 }), two = stored({ price: 2000 });
    const ids = async (sort: any = "price") => (await auctions.search({ sort, page: 1 }, NOW)).rows.map((row) => row.id);
    expect(await ids()).toEqual([one.id, two.id]);
    db.sent.length = 0;
    for (const sort of ["price", "unit", "time", "name"]) expect(await ids(sort)).toHaveLength(2);
    expect(await auctions.mine("hero")).toHaveLength(2);
    expect(db.sent).toEqual([]);

    const posted = await auctions.post("hero", listing({ quantity: 1, price: coins(0, 0, 90) }), NOW);
    if (!posted.ok) throw new Error(posted.message);
    expect(await ids()).toEqual([posted.auction!.id, one.id, two.id]);
    expect((await auctions.buy("ally", one.id, NOW)).ok).toBe(true);
    expect((await auctions.cancel("hero", two.id, {}, NOW)).ok).toBe(true);
    expect(await ids()).toEqual([posted.auction!.id]);
  });

  test("what another server changed: a listing sold there cannot be bought and is no longer shown; its new ones show after the sweep", async () => {
    const row = stored();
    expect((await auctions.search({ page: 1 }, NOW)).rows).toHaveLength(1);
    Object.assign(row, { state: "sold", buyer: "someone", settled_at: NOW });
    const other = stored({ price: 700 });
    expect(await auctions.buy("ally", row.id, NOW)).toMatchObject({ ok: false });
    expect(subjects("ally")).toEqual([]);
    expect((await auctions.search({ page: 1 }, NOW)).rows).toEqual([]);
    await auctions.sweep(NOW);
    expect((await auctions.search({ page: 1 }, NOW)).rows.map((found) => found.id)).toEqual([other.id]);
  });

  test("only active listings in time are found, and the lazy sweep runs first", async () => {
    const live = stored();
    stored({ state: "sold" });
    stored({ expires_at: NOW - 1 });
    const found = await auctions.search({ sort: "price", page: 1 }, NOW);
    expect(found).toMatchObject({ page: 1, pages: 1 });
    expect(found.rows.map((row) => row.id)).toEqual([live.id]);
    expect(subjects("hero")).toEqual(["Auction expired: Iron Ore x4"]);
  });

  test("a search deletes nothing, however old the settled listings", async () => {
    const old = stored({ state: "sold", settled_at: NOW - 400 * DAY });
    await auctions.search({ sort: "price", page: 1 }, NOW);
    expect(db.tables.auctions.map((row) => row.id)).toEqual([old.id]);
    expect(db.sent.some((text) => text.startsWith("DELETE FROM auctions"))).toBe(false);
  });

  test("the text is matched as written: % and _ are not wildcards", async () => {
    const half = stored({ item: "Tonic 50% Strong" });
    stored({ item: "Tonic 500 Strong" });
    stored({ item: "Tonic 5_ Strong" });
    expect((await auctions.search({ text: "50%", sort: "price", page: 1 }, NOW)).rows.map((row) => row.id)).toEqual([half.id]);
    expect((await auctions.search({ text: "5_", sort: "price", page: 1 }, NOW)).rows.map((row) => row.item)).toEqual(["Tonic 5_ Strong"]);
    expect((await auctions.search({ text: "tonic", sort: "price", page: 1 }, NOW)).rows).toHaveLength(3);
  });

  test("50 to a page: page 2 of 51 has one", async () => {
    for (let index = 0; index < 51; index++) stored({ price: 100 + index });
    const second = await auctions.search({ sort: "price", page: 2 }, NOW);
    expect(second).toMatchObject({ page: 2, pages: 2 });
    expect(second.rows.map((row) => row.price)).toEqual([150]);
    expect((await auctions.search({ sort: "price", page: 1 }, NOW)).rows).toHaveLength(50);
  });

  test("sorts by price, unit price, time left and name", async () => {
    const a = stored({ item: "Rat Tail", price: 300, quantity: 1, expires_at: NOW + 3 * HOUR });
    const b = stored({ item: "Iron Ore", price: 400, quantity: 4, expires_at: NOW + 1 * HOUR });
    const c = stored({ item: "Bound Ring", price: 200, quantity: 1, expires_at: NOW + 2 * HOUR });
    const ids = async (sort: any) => (await auctions.search({ sort, page: 1 }, NOW)).rows.map((row) => row.id);
    expect(await ids("price")).toEqual([c.id, a.id, b.id]);
    expect(await ids("unit")).toEqual([b.id, c.id, a.id]);
    expect(await ids("time")).toEqual([b.id, c.id, a.id]);
    expect(await ids("name")).toEqual([c.id, b.id, a.id]);
  });

  test("a sort that is a name every object has falls back to price", async () => {
    const a = stored({ price: 300 });
    const b = stored({ price: 200 });
    for (const sort of ["constructor", "toString", "__proto__", "hasOwnProperty"]) {
      expect((await auctions.search({ sort, page: 1 }, NOW)).rows.map((row) => row.id)).toEqual([b.id, a.id]);
    }
  });

  test("type and quality are those of the item", async () => {
    const helmet = stored({ item: "Iron Helmet" });
    stored({ item: "Iron Ore" });
    expect((await auctions.search({ type: "equipment", sort: "price", page: 1 }, NOW)).rows.map((row) => row.id)).toEqual([helmet.id]);
    expect((await auctions.search({ quality: "rare", sort: "price", page: 1 }, NOW)).rows.map((row) => row.id)).toEqual([helmet.id]);
    expect(await auctions.search({ type: "quest", quality: "rare", sort: "price", page: 1 }, NOW)).toEqual({ rows: [], page: 1, pages: 1 });
  });

  test("a deleted seller's listings are left out of the search and of their own list", async () => {
    const live = stored();
    stored({ seller: "ghost" });
    expect((await auctions.search({ sort: "price", page: 1 }, NOW)).rows.map((row) => row.id)).toEqual([live.id]);
    expect(await auctions.mine("ghost")).toEqual([]);
  });

  test("a deleted seller's listings are left out before the paging: a page holds 50 and the pages count only what can be bought", async () => {
    for (let index = 0; index < 10; index++) stored({ seller: "ghost", price: 10 + index });
    for (let index = 0; index < 50; index++) stored({ price: 100 + index });
    const first = await auctions.search({ sort: "price", page: 1 }, NOW);
    expect(first).toMatchObject({ page: 1, pages: 1 });
    expect(first.rows).toHaveLength(50);
    expect(first.rows.every((row) => row.seller === "hero")).toBe(true);
  });

  test("a seller's own listings, and every listing for staff", async () => {
    const own = stored();
    const other = stored({ seller: "ally" });
    const done = stored({ state: "sold", settled_at: NOW });
    expect((await auctions.mine("Hero")).map((row) => row.id)).toEqual([own.id]);
    const everything = await auctions.all({}, 1);
    expect(everything).toMatchObject({ page: 1, pages: 1 });
    expect(everything.rows.map((row) => row.id)).toEqual([done.id, other.id, own.id]);
    expect((await auctions.all({ state: "sold" }, 1)).rows.map((row) => row.id)).toEqual([done.id]);
    expect((await auctions.all({ text: "iron", seller: "Ally" }, 1)).rows.map((row) => row.id)).toEqual([other.id]);
  });
});
