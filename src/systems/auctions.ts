import query, { GuardError } from "../controllers/sqldatabase";
import log from "../modules/logger";
import { byAnyCase } from "../modules/lookup";
import assetCache from "../services/assetCache";
import { atomically } from "../services/batch";
import { tableCache } from "../services/datacache";
import { depositFor, payoutOf, readHours, readPrice } from "./auctionrules";
import { currentNames } from "./characterids";
import { characterByName, nameKey } from "./characterstore";
import currency, { coinsOf, coinsWorth } from "./currency";
import { Events, listener } from "./events";
import { setting } from "./gamesettings/store";
import inventory from "./inventory";
import mail from "./mail";
import { inUse } from "./spare";
import { readGift } from "./trades";

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

// ------------------------------------------------------------------- schema

/** A listing as the table keeps it. Prices are in copper worth. No foreign key: the staff log keeps rows of deleted characters. */
export const AUCTION_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `
    CREATE TABLE IF NOT EXISTS auctions (
      id INT AUTO_INCREMENT PRIMARY KEY,
      seller VARCHAR(255) NOT NULL,
      seller_id BIGINT NULL DEFAULT NULL,
      item VARCHAR(255) NOT NULL,
      quantity INT NOT NULL,
      price BIGINT NOT NULL,
      deposit BIGINT NOT NULL DEFAULT 0,
      listed_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      state VARCHAR(16) NOT NULL DEFAULT 'active',
      buyer VARCHAR(255) NULL DEFAULT NULL,
      settled_at BIGINT NULL DEFAULT NULL,
      cut INT NOT NULL DEFAULT 5,
      INDEX idx_auctions_state_item (state, item),
      INDEX idx_auctions_state_expires (state, expires_at),
      INDEX idx_auctions_seller_state (seller, state),
      INDEX idx_auctions_settled (settled_at)
    )
  `,
  sqlite: `
    CREATE TABLE IF NOT EXISTS auctions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      seller TEXT NOT NULL,
      seller_id INTEGER DEFAULT NULL,
      item TEXT NOT NULL,
      quantity INTEGER NOT NULL,
      price INTEGER NOT NULL,
      deposit INTEGER NOT NULL DEFAULT 0,
      listed_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      buyer TEXT DEFAULT NULL,
      settled_at INTEGER DEFAULT NULL,
      cut INTEGER NOT NULL DEFAULT 5
    )
  `,
};

/** Whether `table` has `column`. */
async function hasColumn(table: string, column: string): Promise<boolean> {
  if (sqlite()) {
    const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [table])) as any[];
    return new RegExp(`\\b${column}\\b`).test(String(rows?.[0]?.sql || ""));
  }
  const rows = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  )) as any[];
  return Number(rows?.[0]?.count) > 0;
}

/** Adds a column unless it is there. */
async function addColumn(table: string, column: string, type: string): Promise<void> {
  if (await hasColumn(table, column)) return;
  try {
    await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  } catch (error) {
    // another realm starting at the same moment may have added it first
    if (!(await hasColumn(table, column))) throw error;
  }
}

/** Whether the auctions table has the MySQL index `name`. */
async function hasIndex(name: string): Promise<boolean> {
  const rows = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'auctions' AND INDEX_NAME = ?`,
    [name]
  )) as any[];
  return Number(rows?.[0]?.count) > 0;
}

/** The auctions table with its cut column and indexes, and npcs.auctioneer, unless they are there. Whether all are in place. */
export async function ensureAuctionSchema(): Promise<boolean> {
  try {
    await query(AUCTION_TABLE[sqlite() ? "sqlite" : "mysql"]);
    // A table made before listings kept their cut: those listings are taken to have the usual 5%.
    await addColumn("auctions", "cut", `${sqlite() ? "INTEGER" : "INT"} NOT NULL DEFAULT 5`);
    if (sqlite()) {
      await query("CREATE INDEX IF NOT EXISTS idx_auctions_state_item ON auctions (state, item)");
      await query("CREATE INDEX IF NOT EXISTS idx_auctions_state_expires ON auctions (state, expires_at)");
      await query("CREATE INDEX IF NOT EXISTS idx_auctions_seller_state ON auctions (seller, state)");
      await query("CREATE INDEX IF NOT EXISTS idx_auctions_settled ON auctions (settled_at)");
    } else if (!(await hasIndex("idx_auctions_settled"))) {
      try {
        await query("CREATE INDEX idx_auctions_settled ON auctions (settled_at)");
      } catch (error) {
        // another realm starting at the same moment may have made it first
        if (!(await hasIndex("idx_auctions_settled"))) throw error;
      }
    }
    await addColumn("npcs", "auctioneer", `${sqlite() ? "INTEGER" : "INT"} NOT NULL DEFAULT 0`);
    return true;
  } catch (error) {
    log.warn(`[Auctions] The auction tables could not be made: ${error}`);
    return false;
  }
}

/** The admin.auction permission, so it can be granted from the list of permissions. */
export async function ensureAuctionPermission(): Promise<void> {
  try {
    await query(`INSERT ${sqlite() ? "OR IGNORE" : "IGNORE"} INTO permission_types (name) VALUES ('admin.auction')`);
  } catch {
    // no permission_types table: nothing lists them
  }
}

// ---------------------------------------------------------------- listings

export type AuctionAnswer = { ok: true; message: string; auction?: AuctionRow } | { ok: false; message: string };
export type AuctionState = "active" | "sold" | "cancelled" | "expired";
export type AuctionSort = "price" | "unit" | "time" | "name";

/** A row of the auctions table. Prices are in copper worth; times are milliseconds since the epoch. */
export interface AuctionRow {
  id: number;
  seller: string;
  item: string;
  quantity: number;
  price: number;
  deposit: number;
  /** The cut, in percent, taken from the price when it sells: the setting in force when it was listed. */
  cut: number;
  listed_at: number;
  expires_at: number;
  state: AuctionState;
  buyer: string | null;
  settled_at: number | null;
}

export interface AuctionPage {
  rows: AuctionRow[];
  page: number;
  pages: number;
}

export const AUCTION_PAGE_SIZE = 50;
/** How many due listings one sweep settles. */
const SWEEP_MOST = 200;
const HOUR_MS = 3_600_000;
const DAY_MS = 86_400_000;
/** Settled listings are kept this long for the staff log. */
const KEPT_DAYS = 30;
const HOUSE = "Auction House";
const GONE = "That auction is gone.";
const STATES: readonly AuctionState[] = ["active", "sold", "cancelled", "expired"];
const COLUMNS = "id, seller, item, quantity, price, deposit, cut, listed_at, expires_at, state, buyer, settled_at";
/** How many settled listings one statement deletes, and how many statements one sweep sends. */
const PURGE_MOST = 1000;
const PURGE_ROUNDS = 10;
const cheapest = (a: AuctionRow, b: AuctionRow) => a.price - b.price || a.id - b.id;
const byItem = (a: AuctionRow, b: AuctionRow) => { const x = lower(a.item), y = lower(b.item); return x < y ? -1 : x > y ? 1 : cheapest(a, b); };
const ORDERS: Record<AuctionSort, (a: AuctionRow, b: AuctionRow) => number> = {
  price: cheapest,
  unit: (a, b) => a.price / a.quantity - b.price / b.quantity || a.id - b.id,
  time: (a, b) => a.expires_at - b.expires_at || a.id - b.id,
  name: byItem,
};

/** A change that is not made, for a reason the player is told. */
class Refused extends Error {}

const lower = (name: unknown) => String(name ?? "").toLowerCase();
/** A name as players read it. */
const named = (name: string) => name.charAt(0).toUpperCase() + name.slice(1);
const orNull = (value: unknown) => (value === null || value === undefined ? null : Number(value));

const fromRow = (row: any): AuctionRow => ({
  id: Number(row.id),
  seller: lower(row.seller),
  item: String(row.item ?? ""),
  quantity: Number(row.quantity),
  price: Number(row.price),
  deposit: Number(row.deposit),
  cut: row.cut === null || row.cut === undefined ? 5 : Number(row.cut),
  listed_at: Number(row.listed_at),
  expires_at: Number(row.expires_at),
  state: String(row.state) as AuctionState,
  buyer: row.buyer === null || row.buyer === undefined ? null : lower(row.buyer),
  settled_at: orNull(row.settled_at),
});

const what = (row: Pick<AuctionRow, "item" | "quantity">) => `${row.item} x${row.quantity}`;

/** Keeps the listings of sellers whose characters are still there: a deleted seller's listings are not shown. */
const SELLER_THERE = "seller IN (SELECT name_key FROM characters WHERE deleted_at IS NULL)";

/**
 * The listings on sale, for looking through them. Every change made here is made to them too, and each sweep reads them
 * again, for what another server sold or a seller deleted at the gateway. A listing shown here may be gone by then: what
 * is bought or cancelled is settled by the database alone (see settling).
 */
const onSale = tableCache<AuctionRow>("auctions_on_sale", async () =>
  (((await query(`SELECT ${COLUMNS} FROM auctions WHERE state = 'active' AND ${SELLER_THERE}`)) as any[]) || []).map(fromRow));
/** Them in each order, sorted once until one of them changes. */
const ordered = Object.fromEntries((Object.keys(ORDERS) as AuctionSort[]).map((sort) => [sort, onSale.view((rows) => [...rows].sort(ORDERS[sort]))])) as Record<AuctionSort, () => Promise<AuctionRow[]>>;
const offSale = (id: number): Promise<void> => onSale.remove((row) => row.id === id);

/** One listing as the table keeps it, in any state. */
async function listingOf(id: unknown): Promise<AuctionRow | null> {
  if (!Number.isSafeInteger(Number(id))) return null;
  const held = await onSale.find((row) => row.id === Number(id));
  if (held) return held;
  const rows = (await query(`SELECT ${COLUMNS} FROM auctions WHERE id = ?`, [Number(id)])) as any[];
  return Array.isArray(rows) && rows[0] ? fromRow(rows[0]) : null;
}

/** Whether the listing's guard (the first statement of its batch) is what stopped it: another change settled it first. */
const raced = (error: unknown) => error instanceof GuardError && error.statement === 0;

/**
 * Runs a change, and answers a refusal or a failure in words: nothing was written when it is not `ok`. `gone` is told when
 * the first statement's guard stopped it. `ends` is the listing it takes off sale: it is then no longer shown, whoever ended it.
 */
async function settle(doing: string, work: () => Promise<string>, gone = GONE, ends: number | null = null): Promise<AuctionAnswer> {
  try {
    const message = await work();
    if (ends !== null) await offSale(ends);
    return { ok: true, message };
  } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    if (raced(error)) {
      if (ends !== null) await offSale(ends);
      return { ok: false, message: gone };
    }
    log.error(`[Auctions] An auction could not be ${doing}: ${error}`);
    return { ok: false, message: `The auction could not be ${doing}.` };
  }
}

/** Text for LIKE, matched as written: `!` is its escape, as both databases read it. */
const likeText = (text: string) => `%${text.replace(/[!%_]/g, "!$&")}%`;

const wholePage = (page: unknown) => (Number.isSafeInteger(page) && (page as number) >= 1 ? (page as number) : 1);

/** One page of the listings `conditions` keep, in `order`. */
async function paged(conditions: string[], values: unknown[], order: string, page: unknown): Promise<AuctionPage> {
  const clause = conditions.length ? ` WHERE ${conditions.join(" AND ")}` : "";
  const counted = (await query(`SELECT COUNT(*) AS count FROM auctions${clause}`, values)) as any[];
  const pages = Math.max(1, Math.ceil((Number(counted?.[0]?.count) || 0) / AUCTION_PAGE_SIZE));
  const at = Math.min(pages, wholePage(page));
  const rows = (await query(
    `SELECT ${COLUMNS} FROM auctions${clause} ORDER BY ${order} LIMIT ${AUCTION_PAGE_SIZE} OFFSET ${(at - 1) * AUCTION_PAGE_SIZE}`,
    values,
  )) as any[];
  return { rows: (Array.isArray(rows) ? rows : []).map(fromRow), page: at, pages };
}

/** The guarded change that settles a listing: it changes no row once another change has settled it. */
const settling = (id: number, state: Exclude<AuctionState, "active">, now: number) => ({
  sql: `UPDATE auctions SET state = '${state}', settled_at = ? WHERE id = ? AND state = 'active'`,
  values: [now, id],
  mustChange: true,
});

/** The ids of due listings whose failure was logged: each is logged once, not on every sweep. */
const failedOnce = new Set<number>();
/** The due listings that failed since the sweep last went through every due listing: the others in failedOnce were settled elsewhere. */
const failedThisRound = new Set<number>();
/** The id the next sweep run takes up after: each run settles one page, and the next starts where it stopped. */
let dueAfter = 0;
/** The sweep running now, if one is. */
let sweeping: Promise<number> | null = null;
/** When the sweep last deleted settled listings. */
let purgedAt = -Infinity;

/** Deletes settled listings past the staff log, a limited number at a time. */
async function purgeSettled(now: number): Promise<void> {
  const sql = sqlite()
    ? `DELETE FROM auctions WHERE id IN (SELECT id FROM auctions WHERE state <> 'active' AND settled_at < ? LIMIT ${PURGE_MOST})`
    : `DELETE FROM auctions WHERE state <> 'active' AND settled_at < ? LIMIT ${PURGE_MOST}`;
  for (let round = 0; round < PURGE_ROUNDS; round++) {
    const result = (await query(sql, [now - KEPT_DAYS * DAY_MS])) as any;
    const deleted = typeof result?.affectedRows === "number" ? result.affectedRows : Number(result?.count ?? 0);
    if (deleted < PURGE_MOST) return;
  }
}

/** Ends the listings of sellers whose characters were deleted: the item went with the character, so nothing is mailed. */
async function dropDeletedSellers(now: number): Promise<void> {
  const rows = ((await query("SELECT DISTINCT seller FROM auctions WHERE state = 'active'", [])) as any[]) || [];
  const sellers = rows.map((row) => lower(row.seller)).filter(Boolean);
  for (let at = 0; at < sellers.length; at += 500) {
    const part = sellers.slice(at, at + 500);
    const there = await currentNames(part);
    for (const seller of part) {
      if (there.has(nameKey(seller))) continue;
      await query("UPDATE auctions SET state = 'cancelled', settled_at = ? WHERE seller = ? AND state = 'active'", [now, seller]);
      await onSale.remove((row) => row.seller === seller);
    }
  }
}

const auctions = {
  get: listingOf,

  /** Lists part or all of a held stack: the deposit and the items leave the seller in the same transaction as the row is made. */
  async post(seller: string, raw: { item?: unknown; quantity?: unknown; price?: unknown; hours?: unknown }, now = Date.now()): Promise<AuctionAnswer> {
    const name = lower(seller);
    const price = readPrice(raw?.price);
    if (typeof price === "string") return { ok: false, message: price };
    const hours = readHours(raw?.hours);
    if (typeof hours === "string") return { ok: false, message: hours };
    const character = await characterByName(name);
    if (!character) return { ok: false, message: "The auction could not be posted." };

    const gift = await readGift(name, { items: [{ name: raw?.item, quantity: raw?.quantity }] }, { most: 1, holder: "A listing", verb: "listed" });
    if (typeof gift === "string") return { ok: false, message: gift };
    const [listed] = gift.items;
    const deposit = depositFor(price, hours);
    if (coinsWorth(await currency.get(name)) < deposit) return { ok: false, message: "You cannot afford the deposit." };
    // The listing keeps the cut in force now, whatever staff set later.
    const cut = setting("auctionCutPercent");
    const expires = now + hours * HOUR_MS;
    let id = 0;

    const answer = await settle("posted", () => atomically([name], async (batch) => {
      const most = setting("auctionListingsMax");
      const counted = (await query("SELECT COUNT(*) AS count FROM auctions WHERE seller = ? AND state = 'active' AND expires_at > ?", [name, now])) as any[];
      if ((Number(counted?.[0]?.count) || 0) >= most) throw new Refused(`You already have ${most} auctions listed.`);

      const held = await inventory.heldIn(batch, name, listed.name);
      if (!held || (held.giveable ?? held.quantity - (await inUse(name, listed.name, held.equipped))) < listed.quantity) {
        throw new Refused(`You no longer have ${listed.quantity} ${listed.name}.`);
      }
      if (coinsWorth(await currency.heldIn(batch, name)) < deposit) throw new Refused("You cannot afford the deposit.");

      if (!(await inventory.remove(name, listed, batch))) throw new Refused(`You no longer have ${listed.quantity} ${listed.name}.`);
      await currency.remove(name, coinsOf(deposit), batch);
      batch.add({
        sql: "INSERT INTO auctions (seller, seller_id, item, quantity, price, deposit, cut, listed_at, expires_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active')",
        values: [name, character.id, listed.name, listed.quantity, price, deposit, cut, now, expires],
        mustChange: true,
      }, (result) => { id = Number(result?.lastInsertRowid ?? result?.insertId) || 0; });
      return `Listed ${listed.quantity} ${listed.name}.`;
    }), "You no longer have that item.");
    if (!answer.ok) return answer;
    const auction: AuctionRow = { id, seller: name, item: listed.name, quantity: listed.quantity, price, deposit, cut, listed_at: now, expires_at: expires, state: "active", buyer: null, settled_at: null };
    if (id > 0) await onSale.put(auction, (row) => row.id === id);
    else await onSale.drop();
    return { ...answer, auction };
  },

  /** Buys a whole listing. The row is settled, the buyer pays and both are mailed in one transaction, or none of it happens. */
  async buy(buyer: string, id: number, now = Date.now()): Promise<AuctionAnswer> {
    const name = lower(buyer);
    const row = await listingOf(id);
    if (!row || row.state !== "active" || row.expires_at <= now) return { ok: false, message: GONE };
    if (row.seller === name) return { ok: false, message: "You cannot buy your own auction." };
    // The item went with a deleted seller's character: the sweep ends the listing.
    if (!(await characterByName(row.seller))) return { ok: false, message: GONE };
    if (coinsWorth(await currency.get(name)) < row.price) return { ok: false, message: "You cannot afford that." };

    return settle("bought", () => atomically([name, row.seller], async (batch) => {
      // First in the batch: a listing another change settled stops it here (see raced).
      batch.add({
        sql: "UPDATE auctions SET state = 'sold', buyer = ?, settled_at = ? WHERE id = ? AND state = 'active' AND expires_at > ?",
        values: [name, now, row.id, now],
        mustChange: true,
      });
      if (coinsWorth(await currency.heldIn(batch, name)) < row.price) throw new Refused("You cannot afford that.");
      await currency.remove(name, coinsOf(row.price), batch);
      await mail.deliverIn(batch, name, { sender: HOUSE, subject: `Auction won: ${what(row)}`, body: "", items: [{ name: row.item, quantity: row.quantity }] }, now);
      await mail.deliverIn(batch, row.seller, { sender: HOUSE, subject: `Auction sold: ${what(row)}`, body: "", items: [], coins: coinsOf(payoutOf(row.price, row.cut)) }, now);
      return `Bought ${row.quantity} ${row.item}. It is in your mail.`;
    }), GONE, row.id);
  },

  /** Ends a listing early and mails the item back. The seller's deposit is kept; staff refund it. */
  async cancel(actor: string, id: number, opts: { staff?: boolean } = {}, now = Date.now()): Promise<AuctionAnswer> {
    const name = lower(actor);
    const staff = opts?.staff === true;
    const row = await listingOf(id);
    if (!row || row.state !== "active") return { ok: false, message: GONE };
    if (!staff && row.seller !== name) return { ok: false, message: "That is not your auction." };
    const sellerThere = (await characterByName(row.seller)) !== null;

    return settle("cancelled", () => atomically([row.seller], async (batch) => {
      batch.add(settling(row.id, "cancelled", now));
      if (!sellerThere) return "Auction cancelled.";
      await mail.deliverIn(batch, row.seller, {
        sender: HOUSE, subject: `Auction cancelled: ${what(row)}`, body: "", items: [{ name: row.item, quantity: row.quantity }],
        ...(staff ? { coins: coinsOf(row.deposit) } : {}),
      }, now);
      return row.seller === name ? "Auction cancelled. The item is in your mail." : `Auction cancelled. The item was mailed to ${named(row.seller)}.`;
    }), GONE, row.id);
  },

  /** Settles up to SWEEP_MOST listings past their time (the item is mailed back), by id from where the last run stopped, so rows that keep failing do not hold back the rows after them. A deleted seller's listing is cancelled instead, with no mail. How many it settled. */
  async expireDue(now = Date.now()): Promise<number> {
    let settled = 0;
    try {
      const due = (((await query(
        `SELECT ${COLUMNS} FROM auctions WHERE state = 'active' AND expires_at <= ? AND id > ? ORDER BY id ASC LIMIT ${SWEEP_MOST}`,
        [now, dueAfter],
      )) as any[]) || []).map(fromRow);
      // The end of the due listings: the next run starts again from the first, and failures not met on the way were settled elsewhere.
      const end = due.length < SWEEP_MOST;
      dueAfter = end ? 0 : due[due.length - 1].id;
      for (const row of due) {
        let sellerThere = true;
        try {
          sellerThere = (await characterByName(row.seller)) !== null;
          await atomically([row.seller], async (batch) => {
            // A deleted seller's item went with their character: the listing is cancelled and dropped, as the sweep does.
            batch.add(settling(row.id, sellerThere ? "expired" : "cancelled", now));
            if (sellerThere) {
              await mail.deliverIn(batch, row.seller, { sender: HOUSE, subject: `Auction expired: ${what(row)}`, body: "", items: [{ name: row.item, quantity: row.quantity }] }, now);
            }
          });
          await offSale(row.id);
          failedOnce.delete(row.id);
        } catch (error) {
          // Another sweep or a buyer settled it first.
          if (raced(error)) {
            await offSale(row.id);
            failedOnce.delete(row.id);
          } else {
            failedThisRound.add(row.id);
            if (!failedOnce.has(row.id)) {
              failedOnce.add(row.id);
              log.error(`[Auctions] Auction ${row.id} could not be ended: ${error}`);
            }
          }
          continue;
        }
        settled++;
        if (!sellerThere) continue;
        try {
          listener.emit(Events.AUCTION_EXPIRED, { auction: row });
        } catch (error) {
          log.error(`[Auctions] A listener of an ended auction failed: ${error}`);
        }
      }
      if (end) {
        for (const id of failedOnce) if (!failedThisRound.has(id)) failedOnce.delete(id);
        failedThisRound.clear();
      }
    } catch (error) {
      log.error(`[Auctions] The auction sweep failed: ${error}`);
    }
    return settled;
  },

  /** The timed sweep: ends deleted sellers' listings, settles due listings, and at most once an hour deletes settled ones past the staff log. One runs at a time. */
  sweep(now = Date.now()): Promise<number> {
    if (sweeping) return sweeping;
    sweeping = (async () => {
      // First, so a deleted seller's listing past its time is cancelled, not expired.
      try {
        await dropDeletedSellers(now);
      } catch (error) {
        log.error(`[Auctions] The listings of deleted sellers could not be ended: ${error}`);
      }
      const settled = await auctions.expireDue(now);
      try {
        await onSale.reload();
      } catch (error) {
        log.error(`[Auctions] The listings could not be read again: ${error}`);
      }
      if (now - purgedAt >= HOUR_MS) {
        purgedAt = now;
        try {
          await purgeSettled(now);
        } catch (error) {
          log.error(`[Auctions] Old auctions could not be deleted: ${error}`);
        }
      }
      return settled;
    })().finally(() => { sweeping = null; });
    return sweeping;
  },

  /** A page of the listings on sale. Listings past their time are settled first. */
  async search(q: { text?: unknown; type?: unknown; quality?: unknown; sort?: unknown; page?: unknown }, now = Date.now()): Promise<AuctionPage> {
    const sort = typeof q?.sort === "string" && Object.hasOwn(ORDERS, q.sort) ? (q.sort as AuctionSort) : "price";
    if ((await ordered.time())[0]?.expires_at <= now) await auctions.expireDue(now);
    const text = typeof q?.text === "string" ? lower(q.text.trim().slice(0, 64)) : "";
    const type = typeof q?.type === "string" && q.type && q.type !== "all" ? lower(q.type) : null;
    const quality = typeof q?.quality === "string" && q.quality && q.quality !== "all" ? lower(q.quality) : null;
    const definitions = type || quality ? (await assetCache.get("items")) as Item[] | null : null;
    const wanted = (name: string): boolean => {
      const item = byAnyCase(definitions, name) as Item | undefined;
      return !!item && (!type || lower(item.type) === type) && (!quality || lower(item.quality) === quality);
    };
    const found = (await ordered[sort]()).filter((row) => row.expires_at > now && (!text || lower(row.item).includes(text)) && (!(type || quality) || wanted(row.item)));
    const pages = Math.max(1, Math.ceil(found.length / AUCTION_PAGE_SIZE)), at = Math.min(pages, wholePage(q?.page));
    return { rows: found.slice((at - 1) * AUCTION_PAGE_SIZE, at * AUCTION_PAGE_SIZE).map((row) => ({ ...row })), page: at, pages };
  },

  /** A seller's listings still on sale, those ending soonest first. */
  async mine(seller: string): Promise<AuctionRow[]> {
    return (await ordered.time()).filter((row) => row.seller === lower(seller)).map((row) => ({ ...row }));
  },

  /** For staff: a page of every listing, settled ones too, the newest first. */
  async all(q: { text?: unknown; seller?: unknown; state?: unknown }, page: unknown): Promise<AuctionPage> {
    const conditions: string[] = [];
    const values: unknown[] = [];
    const text = typeof q?.text === "string" ? q.text.trim().slice(0, 64) : "";
    if (text) {
      conditions.push("item LIKE ? ESCAPE '!'");
      values.push(likeText(text));
    }
    const seller = typeof q?.seller === "string" ? lower(q.seller.trim()) : "";
    if (seller) {
      conditions.push("seller = ?");
      values.push(seller);
    }
    if (typeof q?.state === "string" && (STATES as readonly string[]).includes(q.state)) {
      conditions.push("state = ?");
      values.push(q.state);
    }
    return paged(conditions, values, "id DESC", page);
  },
};

export default auctions;
