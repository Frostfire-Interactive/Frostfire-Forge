import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { seal, sealingKey, unseal } from "../modules/secretbox";
import { tableCache } from "../services/datacache";
import { Events, listener } from "./events";

/** What a locked player is told. */
export const REFUSAL = "A subscription is needed for this.";

/** Every lock, in the order the control panel lists them. The id is what the table and the commands hold. */
export const LOCKS: ReadonlyArray<{ id: string; label: string }> = [
  { id: "login", label: "Log In" },
  { id: "chat", label: "Chat" },
  { id: "whisper", label: "Whisper" },
  { id: "party_chat", label: "Party Chat" },
  { id: "guild_chat", label: "Guild Chat" },
  { id: "trade", label: "Trade" },
  { id: "party", label: "Parties" },
  { id: "guild", label: "Guilds" },
  { id: "friends", label: "Friends" },
  { id: "mount", label: "Mounts" },
  { id: "combat", label: "Combat" },
  { id: "equip", label: "Equip Items" },
  { id: "use_item", label: "Use Items" },
  { id: "loot", label: "Loot" },
  { id: "quests", label: "Quests" },
  { id: "vendor", label: "Vendors" },
  { id: "auction", label: "Auction House" },
  { id: "mail", label: "Mail" },
];

const KNOWN = new Set(LOCKS.map((lock) => lock.id));

/** Whether `id` is one of the locks above. */
export const isLockId = (id: unknown): id is string => typeof id === "string" && KNOWN.has(id);

// ----------------------------------------------------------------- schema

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** The columns of `accounts` this feature adds, as the setup scripts declare them. */
const COLUMNS: Record<"mysql" | "sqlite", Array<{ name: string; type: string }>> = {
  mysql: [
    { name: "subscribed", type: "INT NOT NULL DEFAULT 0" },
    { name: "stripe_customer_id", type: "VARCHAR(64) DEFAULT NULL" },
    { name: "subscription_ends", type: "BIGINT DEFAULT NULL" },
  ],
  sqlite: [
    { name: "subscribed", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "stripe_customer_id", type: "TEXT DEFAULT NULL" },
    { name: "subscription_ends", type: "INTEGER DEFAULT NULL" },
  ],
};

/**
 * The Stripe settings saved from the control panel: one row (id 1), the two secrets sealed (modules/secretbox.ts). The
 * Gateway reads it and, while it is there, uses it in place of its STRIPE_ settings. The setup scripts declare the same.
 */
export const SETTINGS_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: "CREATE TABLE IF NOT EXISTS subscription_settings (id INT NOT NULL PRIMARY KEY, secret_key TEXT NOT NULL, webhook_secret TEXT NOT NULL, price_id VARCHAR(255) NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
  sqlite: "CREATE TABLE IF NOT EXISTS subscription_settings (id INTEGER NOT NULL PRIMARY KEY, secret_key TEXT NOT NULL, webhook_secret TEXT NOT NULL, price_id TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
};

/** Each change of an account's subscription the Gateway writes (Stripe), for the realms to apply to the player online. */
const CHANGES_TABLE = {
  mysql: "CREATE TABLE IF NOT EXISTS subscription_changes (id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY, account_id INT NOT NULL, subscribed INT NOT NULL, created_at BIGINT NOT NULL DEFAULT 0, INDEX (created_at))",
  sqlite: "CREATE TABLE IF NOT EXISTS subscription_changes (id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, subscribed INTEGER NOT NULL, created_at INTEGER NOT NULL DEFAULT 0)",
};

/** False until the columns and tables are known to be there: until then nothing is read, written or locked. */
let ready = false;

/** Whether the subscription columns and tables are in the database (the start-time step succeeded). */
export const subscriptionsReady = (): boolean => ready;

async function hasColumn(name: string, table = "accounts"): Promise<boolean> {
  if (sqlite()) {
    const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [table])) as any[];
    return new RegExp(`\\b${name}\\b`).test(String(rows?.[0]?.sql || ""));
  }
  const rows = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, name]
  )) as any[];
  return Number(rows?.[0]?.count) > 0;
}

export async function ensureSubscriptionSchema(): Promise<boolean> {
  ready = false;
  try {
    const lite = sqlite();
    for (const column of COLUMNS[lite ? "sqlite" : "mysql"]) {
      if (await hasColumn(column.name)) continue;
      try {
        await query(`ALTER TABLE accounts ADD COLUMN ${column.name} ${column.type}`);
      } catch (error) {
        // Another realm starting at the same moment may have added it first.
        if (!(await hasColumn(column.name))) throw error;
      }
    }
    await query(`CREATE TABLE IF NOT EXISTS subscription_locks (name ${lite ? "TEXT" : "VARCHAR(64)"} NOT NULL PRIMARY KEY)`);
    await query(
      lite
        ? `CREATE TABLE IF NOT EXISTS subscription_status (id INTEGER NOT NULL PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, active INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL DEFAULT 0)`
        : `CREATE TABLE IF NOT EXISTS subscription_status (id INT NOT NULL PRIMARY KEY, enabled INT NOT NULL DEFAULT 0, active INT NOT NULL DEFAULT 1, updated_at BIGINT NOT NULL DEFAULT 0)`
    );
    // The control panel's subscription mode switch (on unless an admin turned it off), on a table made before it.
    if (!(await hasColumn("active", "subscription_status"))) {
      try {
        await query(`ALTER TABLE subscription_status ADD COLUMN active ${lite ? "INTEGER" : "INT"} NOT NULL DEFAULT 1`);
      } catch (error) {
        if (!(await hasColumn("active", "subscription_status"))) throw error;
      }
    }
    await query(`INSERT ${lite ? "OR IGNORE" : "IGNORE"} INTO subscription_status (id, enabled, updated_at) VALUES (1, 0, 0)`);
    await query(SETTINGS_TABLE[lite ? "sqlite" : "mysql"]);
    await query(CHANGES_TABLE[lite ? "sqlite" : "mysql"]);
    try {
      // The permission for the Stripe keys, so it can be given out on a database set up before it existed.
      await query(`INSERT ${lite ? "OR IGNORE" : "IGNORE"} INTO permission_types (name) VALUES ('admin.stripe')`);
    } catch {
      // No permission_types table here: nothing to add it to.
    }
    ready = true;
  } catch (error) {
    log.warn(`[Subscriptions] The subscription columns and tables could not be added to the database, so subscriptions stay off (everyone counts as subscribed, nothing is locked): ${error}`);
  }
  return ready;
}

// ------------------------------------------------------------------ caches

const lockRows = tableCache<{ name: string }>("subscription_locks", async () =>
  ready ? (((await query("SELECT name FROM subscription_locks")) as { name: string }[]) || []) : []
);

const statusRows = tableCache<{ id: number; enabled: number; active: number; updated_at: number }>("subscription_status", async () =>
  ready ? (((await query("SELECT id, enabled, active, updated_at FROM subscription_status")) as any[]) || []) : []
);

/** What a check reads: kept in step with the two caches, so a check is synchronous and cannot throw. `enabled`: the
 *  Gateway has Stripe set up. `active`: an admin has not switched subscription mode off. The locks bite only with both. */
let enabled = false;
let active = true;
let locked = new Set<string>();

/** Takes what the two caches hold as the state the checks read. A failure leaves the state as it was. */
export async function refreshSubscriptions(): Promise<void> {
  try {
    const [names, status] = await Promise.all([lockRows.all(), statusRows.all()]);
    locked = new Set(names.map((row) => String(row.name)).filter((name) => KNOWN.has(name)));
    const row = status.find((entry) => Number(entry.id) === 1);
    enabled = Number(row?.enabled) === 1;
    // (a row read before the column existed has none: on, as the column's default)
    active = row?.active === undefined || row?.active === null || Number(row.active) !== 0;
  } catch (error) {
    log.error(`[Subscriptions] The locks could not be read: ${error}`);
  }
}

/** Once a minute: read both tables again, for a change made by another realm or the Gateway. */
const RELOAD_MS = 60 * 1000;
let reloadedAt = Date.now();

if (Bun.isMainThread) {
  listener.on(Events.SERVER_TICK, async function reloadSubscriptions() {
    if (!ready) return;
    const since = Date.now() - reloadedAt;
    // Less than nothing: the clock was set back, and how long it has been is not known.
    if (since >= 0 && since < RELOAD_MS) return;
    reloadedAt = Date.now();
    try {
      await Promise.all([lockRows.reload(), statusRows.reload()]);
    } catch (error) {
      log.error(`[Subscriptions] The locks could not be read again: ${error}`);
      return;
    }
    await refreshSubscriptions();
  });
}

// ------------------------------------------------------------------- rules

/** Who a lock applies to: the fields of a live player it reads. */
export interface SubscriptionSubject {
  isAdmin?: boolean | null;
  isGuest?: boolean | null;
  isSubscribed?: boolean | null;
}

export function isLocked(subject: SubscriptionSubject | null | undefined, id: string): boolean {
  if (!subject || !enabled || !active || !locked.has(id)) return false;
  if (subject.isAdmin) return false;
  // A player whose flag was never set is not locked: only an account read as unpaid is.
  return !!subject.isGuest || subject.isSubscribed === false;
}

/** The words for a player locked out of `id`, or null when they may. */
export function refusal(subject: SubscriptionSubject | null | undefined, id: string): string | null {
  return isLocked(subject, id) ? REFUSAL : null;
}

/**
 * Whether a subscription that ends now logs the player out: it was (or was taken as) theirs, and subscriptions are
 * on (Stripe set up, mode on). Anyone: an admin, whom no lock stops, and whether Log In is locked or not.
 */
export function subscriptionEndLogsOut(wasSubscribed: boolean | null | undefined, subscribed: boolean): boolean {
  return enabled && active && wasSubscribed !== false && !subscribed;
}

/** What the control panel shows: whether Stripe is set up, whether subscription mode is on, which locks are ticked,
 *  and what can be ticked. The locks bite with both on. */
export function subscriptionState(): { enabled: boolean; active: boolean; locks: string[]; options: Array<{ id: string; label: string }> } {
  return {
    enabled,
    active,
    locks: LOCKS.filter((lock) => locked.has(lock.id)).map((lock) => lock.id),
    options: LOCKS.map((lock) => ({ ...lock })),
  };
}

let turn: Promise<unknown> = Promise.resolve();

export function setLock(id: string, on: boolean): Promise<{ success: boolean; message: string }> {
  // One change at a time, so two admins cannot leave the cache different from the table.
  const mine = turn.then(() => change(id, on));
  turn = mine.catch(() => {});
  return mine;
}

async function change(id: string, on: boolean): Promise<{ success: boolean; message: string }> {
  const label = LOCKS.find((lock) => lock.id === id)?.label;
  if (!label) return { success: false, message: `Unknown lock "${id}". Use /subscription list to see them.` };
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was changed." };
  if (locked.has(id) === on) return { success: true, message: `${label} is already ${on ? "locked" : "unlocked"} for players who are not subscribed.` };
  try {
    if (on) await query(`INSERT ${sqlite() ? "OR IGNORE" : "IGNORE"} INTO subscription_locks (name) VALUES (?)`, [id]);
    else await query("DELETE FROM subscription_locks WHERE name = ?", [id]);
  } catch (error) {
    log.error(`[Subscriptions] Failed to ${on ? "lock" : "unlock"} ${id}: ${error}`);
    // The write may have been applied: read the table again on the next look.
    await lockRows.drop();
    return { success: false, message: "The change could not be saved, so nothing was changed." };
  }
  if (on) await lockRows.put({ name: id }, (row) => row.name === id);
  else await lockRows.remove((row) => row.name === id);
  await refreshSubscriptions();
  log.info(`[Subscriptions] ${label} is now ${on ? "locked" : "unlocked"} for players who are not subscribed`);
  return {
    success: true,
    message: `${label} is now ${on ? "locked" : "unlocked"} for players who are not subscribed.${!enabled ? " Locks only apply once subscriptions are set up on the Gateway." : !active ? " Locks only apply once subscription mode is switched on." : ""}`,
  };
}

/**
 * Switches subscription mode on or off, leaving the Stripe settings and the locks as they are. Off, nobody is locked,
 * and the Gateway takes no new subscriptions (players already subscribed can still manage theirs).
 */
export function setSubscriptionMode(on: boolean, by: string): Promise<{ success: boolean; message: string }> {
  // (in turn with the locks' changes, as they share the cache)
  const mine = turn.then(() => switchMode(on, by));
  turn = mine.catch(() => {});
  return mine;
}

async function switchMode(on: boolean, by: string): Promise<{ success: boolean; message: string }> {
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was changed." };
  if (active === on) return { success: true, message: `Subscription mode is already ${on ? "on" : "off"}.` };
  try {
    await query("UPDATE subscription_status SET active = ?, updated_at = ? WHERE id = 1", [on ? 1 : 0, Date.now()]);
  } catch (error) {
    log.error(`[Subscriptions] Subscription mode could not be switched ${on ? "on" : "off"}: ${error}`);
    await statusRows.drop();
    return { success: false, message: "The change could not be saved, so nothing was changed." };
  }
  await statusRows.reload();
  await refreshSubscriptions();
  log.info(`[Subscriptions] ${by} switched subscription mode ${on ? "on" : "off"}`);
  return {
    success: true,
    message: on
      ? `Subscription mode is on.${enabled ? " The locks apply again, and players can subscribe." : " It takes effect once Stripe is set up."}`
      : "Subscription mode is off. Nobody is locked and nobody can start a subscription; players already subscribed can still manage theirs. The Stripe settings are kept.",
  };
}

// ------------------------------------------------------- player accounts

/** The subscription columns of one account, as read from the table. */
export interface SubscriptionRow {
  subscribed?: unknown;
  subscription_ends?: unknown;
  stripe_customer_id?: unknown;
}

const endsOf = (row: SubscriptionRow): number | null => {
  const ends = row.subscription_ends === null || row.subscription_ends === undefined ? NaN : Number(row.subscription_ends);
  return Number.isFinite(ends) ? ends : null;
};

/** Whether an account pays through Stripe: it has a customer there. Its flag then follows Stripe's webhooks. */
export const paysThroughStripe = (row: SubscriptionRow): boolean => typeof row.stripe_customer_id === "string" && row.stripe_customer_id.trim() !== "";

/**
 * Whether an account counts as subscribed now. One paying through Stripe goes by its flag alone: the Gateway keeps it
 * in step with Stripe, and a renewal's webhook may come after the old period ended. One granted from the control panel
 * also needs its end date not to have passed (none: it never ends).
 */
export function countsAsSubscribed(row: SubscriptionRow | null | undefined, now = Date.now()): boolean {
  if (!row || Number(row.subscribed) !== 1) return false;
  if (paysThroughStripe(row)) return true;
  const ends = endsOf(row);
  return ends === null || ends > now;
}

/** What the control panel shows of one account's subscription. */
export interface AccountSubscription {
  /** Counts as subscribed now (countsAsSubscribed). */
  subscribed: boolean;
  /** The end of the period paid or granted, ms; null for none. */
  ends: number | null;
  /** Paid through Stripe (else granted from the control panel, or never had one). */
  stripe: boolean;
  /** A guest: never subscribed, whatever the columns say. */
  guest: boolean;
}

const SUBSCRIPTION_COLUMNS = "subscribed, subscription_ends, stripe_customer_id";

/** One account's subscription, or null when there is no such account or subscriptions are not set up. */
export async function readAccountSubscription(username: string, now = Date.now()): Promise<AccountSubscription | null> {
  if (!ready) return null;
  const rows = (await query(`SELECT ${SUBSCRIPTION_COLUMNS}, guest_mode FROM accounts WHERE username = ?`, [username.toLowerCase()])) as any[];
  const row = rows?.[0];
  if (!row) return null;
  const guest = Number(row.guest_mode) === 1 || username.toLowerCase().startsWith("guest_");
  return { subscribed: !guest && countsAsSubscribed(row, now), ends: endsOf(row), stripe: paysThroughStripe(row), guest };
}

/** The flag a live player is given at login and on each save: false for a guest. */
export async function readSubscribedFlag(username: string, now = Date.now()): Promise<boolean> {
  const rows = (await query(`SELECT ${SUBSCRIPTION_COLUMNS} FROM accounts WHERE username = ?`, [username.toLowerCase()])) as any[];
  return countsAsSubscribed(rows?.[0], now);
}

/** Who is told of a change to a subscription (the socket layer sets it: this module does not load it). */
let liveChange: ((username: string, subscribed: boolean) => void) | null = null;
export function onSubscriptionChanged(handler: ((username: string, subscribed: boolean) => void) | null): void {
  liveChange = handler;
}

/** Who is told the Stripe settings were saved, so the other nodes read whether the locks bite again. */
let settingsChange: (() => void) | null = null;
export function onSubscriptionSettingsChanged(handler: (() => void) | null): void {
  settingsChange = handler;
}

const dayOf = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

/** The longest a grant may run: past this, leave it with no end date. */
export const GRANT_MAX_MS = 10 * 365 * 24 * 60 * 60 * 1000;

/**
 * Gives `username` a subscription until `ends` (ms), or with no end date (null). An account paying through Stripe keeps
 * its customer: Stripe's next webhook sets its flag and end date again.
 */
export async function grantSubscription(username: string, ends: number | null, now = Date.now()): Promise<{ success: boolean; message: string }> {
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was changed." };
  if (ends !== null && (!Number.isFinite(ends) || ends <= now)) return { success: false, message: "Pick an end date in the future, or no end date." };
  if (ends !== null && ends - now > GRANT_MAX_MS) return { success: false, message: "That is more than ten years away. Leave the end date empty for one that never ends." };
  const account = await readAccountSubscription(username, now);
  if (!account) return { success: false, message: "There is no such account." };
  if (account.guest) return { success: false, message: "A guest account cannot have a subscription." };
  await query("UPDATE accounts SET subscribed = 1, subscription_ends = ? WHERE username = ?", [ends, username.toLowerCase()]);
  liveChange?.(username, true);
  log.info(`[Subscriptions] ${username} was given a subscription ${ends === null ? "with no end date" : `until ${dayOf(ends)}`}`);
  const note = account.stripe ? " They also pay through Stripe, so its next renewal or cancellation sets this again." : "";
  return { success: true, message: `${username} is subscribed ${ends === null ? "with no end date" : `until ${dayOf(ends)}`}.${note}` };
}

/** Takes `username`'s subscription away. One paying through Stripe gets it back with Stripe's next renewal. */
export async function revokeSubscription(username: string, now = Date.now()): Promise<{ success: boolean; message: string }> {
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was changed." };
  const account = await readAccountSubscription(username, now);
  if (!account) return { success: false, message: "There is no such account." };
  if (!account.subscribed) return { success: true, message: `${username} is not subscribed.` };
  await query("UPDATE accounts SET subscribed = 0 WHERE username = ?", [username.toLowerCase()]);
  liveChange?.(username, false);
  log.info(`[Subscriptions] ${username}'s subscription was taken away`);
  const note = account.stripe ? " They still pay through Stripe: their next renewal subscribes them again. Cancel it in the Stripe dashboard to stop it." : "";
  return { success: true, message: `${username} is no longer subscribed.${note}` };
}

// -------------------------------------------------------- stripe settings

/** What a secret key, a webhook secret and a price id look like. */
const SECRET_KEY = /^(sk|rk)_(live|test)_[A-Za-z0-9]{8,240}$/;
const WEBHOOK_SECRET = /^whsec_[A-Za-z0-9+/=]{8,240}$/;
const PRICE_ID = /^price_[A-Za-z0-9]{4,240}$/;

export interface StripeInput {
  secretKey?: unknown;
  webhookSecret?: unknown;
  priceId?: unknown;
}

/** What the control panel shows of the Stripe settings: never a secret, only enough to tell which one is in. */
export interface StripeSettingsView {
  /** Settings were saved from the control panel; else the Gateway uses its STRIPE_ settings, if it has them. */
  saved: boolean;
  /** The saved settings could not be opened here (GATEWAY_GAME_SERVER_SECRET is not the one they were sealed with). */
  unreadable: boolean;
  /** This server can seal settings: it has GATEWAY_GAME_SERVER_SECRET. */
  canSave: boolean;
  secretKey: { mode: "live" | "test"; ends: string } | null;
  webhookSecret: { ends: string } | null;
  priceId: string | null;
  updatedAt: number | null;
  updatedBy: string | null;
  /** The Gateway has a full set of settings (from here or its own), so the locks bite. */
  enabled: boolean;
}

type SettingsRow = { secret_key: string; webhook_secret: string; price_id: string; updated_at: unknown; updated_by: unknown };

async function readSettingsRow(): Promise<SettingsRow | null> {
  const rows = (await query("SELECT secret_key, webhook_secret, price_id, updated_at, updated_by FROM subscription_settings WHERE id = 1")) as SettingsRow[];
  return rows?.[0] ?? null;
}

const lastFour = (secret: string): string => secret.slice(-4);

export async function stripeSettingsView(key: Buffer | null = sealingKey()): Promise<StripeSettingsView> {
  const view: StripeSettingsView = {
    saved: false, unreadable: false, canSave: !!key, secretKey: null, webhookSecret: null, priceId: null, updatedAt: null, updatedBy: null, enabled,
  };
  if (!ready) return view;
  const row = await readSettingsRow();
  if (!row) return view;
  view.saved = true;
  view.priceId = String(row.price_id);
  view.updatedAt = Number(row.updated_at) || null;
  view.updatedBy = row.updated_by ? String(row.updated_by) : null;
  const secret = key ? unseal(row.secret_key, key) : null;
  const webhook = key ? unseal(row.webhook_secret, key) : null;
  if (!secret || !webhook) {
    view.unreadable = true;
    return view;
  }
  view.secretKey = { mode: secret.includes("_live_") ? "live" : "test", ends: lastFour(secret) };
  view.webhookSecret = { ends: lastFour(webhook) };
  return view;
}

/** Asks Stripe for the price with the secret key: null when both are good, else what is wrong. */
export type StripeCheck = (secretKey: string, priceId: string) => Promise<string | null>;

export const checkWithStripe: StripeCheck = async (secretKey, priceId) => {
  let response: Response;
  try {
    response = await fetch(`https://api.stripe.com/v1/prices/${encodeURIComponent(priceId)}`, {
      headers: { Authorization: `Bearer ${secretKey}` },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    return "Stripe could not be reached, so the settings were not saved. Try again in a moment.";
  }
  if (response.status === 401) return "Stripe refused that secret key.";
  if (response.status === 404) return "Stripe has no price with that id for this account.";
  if (!response.ok) return `Stripe answered ${response.status}, so the settings were not saved.`;
  const price = (await response.json().catch(() => null)) as any;
  if (price?.type !== "recurring") return "That price is not a recurring one. Players subscribe to a monthly (or other recurring) price.";
  if (price?.active === false) return "That price is archived in Stripe.";
  return null;
};

const clean = (value: unknown): string => (typeof value === "string" ? value.trim() : "");

/**
 * Saves the Stripe settings for the Gateway to use in place of its own. A secret left empty keeps the one saved before;
 * the first save needs all three. Stripe is asked about the key and price first: nothing is saved when it refuses.
 */
export async function saveStripeSettings(
  input: StripeInput,
  by: string,
  check: StripeCheck = checkWithStripe,
  key: Buffer | null = sealingKey(),
  now = Date.now(),
): Promise<{ success: boolean; message: string }> {
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was saved." };
  if (!key) return { success: false, message: "GATEWAY_GAME_SERVER_SECRET is not set on this server, so the keys cannot be stored safely." };
  const typed = { secretKey: clean(input.secretKey), webhookSecret: clean(input.webhookSecret), priceId: clean(input.priceId) };
  const errors: string[] = [];
  if (typed.secretKey && !SECRET_KEY.test(typed.secretKey)) errors.push("The secret key should start with sk_live_ or sk_test_ (or rk_ for a restricted key).");
  if (typed.webhookSecret && !WEBHOOK_SECRET.test(typed.webhookSecret)) errors.push("The webhook secret should start with whsec_.");
  if (typed.priceId && !PRICE_ID.test(typed.priceId)) errors.push("The price id should start with price_.");
  if (errors.length) return { success: false, message: errors.join(" ") };

  const row = await readSettingsRow();
  const stored = row ? { secretKey: unseal(row.secret_key, key), webhookSecret: unseal(row.webhook_secret, key), priceId: String(row.price_id) } : null;
  const secretKey = typed.secretKey || stored?.secretKey || "";
  const webhookSecret = typed.webhookSecret || stored?.webhookSecret || "";
  const priceId = typed.priceId || stored?.priceId || "";
  if (!secretKey || !webhookSecret || !priceId) {
    return { success: false, message: row ? "The saved keys could not be opened here, so type all three again." : "Type the secret key, the webhook secret and the price id." };
  }
  if (secretKey === stored?.secretKey && webhookSecret === stored?.webhookSecret && priceId === stored?.priceId) {
    return { success: true, message: "Those are the settings already saved." };
  }

  const refused = await check(secretKey, priceId);
  if (refused) return { success: false, message: refused };

  const values = [seal(secretKey, key), seal(webhookSecret, key), priceId, now, by];
  if (row) await query("UPDATE subscription_settings SET secret_key = ?, webhook_secret = ?, price_id = ?, updated_at = ?, updated_by = ? WHERE id = 1", values);
  else await query("INSERT INTO subscription_settings (id, secret_key, webhook_secret, price_id, updated_at, updated_by) VALUES (1, ?, ?, ?, ?, ?)", values);
  // A full set, and Stripe took it: the locks bite now, without waiting for the Gateway to say so.
  await setEnabled(true, now);
  settingsChange?.();
  log.info(`[Subscriptions] ${by} saved the Stripe settings (${secretKey.includes("_live_") ? "live" : "test"} mode, ${priceId})`);
  return { success: true, message: `The Stripe settings are saved (${secretKey.includes("_live_") ? "live" : "test"} mode). The Gateway uses them within 15 seconds, without a restart.` };
}

/** Removes the saved settings: the Gateway goes back to its own STRIPE_ settings (or none) within 15 seconds. */
export async function clearStripeSettings(by: string): Promise<{ success: boolean; message: string }> {
  if (!ready) return { success: false, message: "Subscriptions are not set up on this database, so nothing was changed." };
  if (!(await readSettingsRow())) return { success: true, message: "No Stripe settings are saved here. The Gateway uses its own." };
  await query("DELETE FROM subscription_settings WHERE id = 1");
  log.info(`[Subscriptions] ${by} removed the saved Stripe settings`);
  return { success: true, message: "The saved Stripe settings are removed. Within 15 seconds the Gateway goes back to the STRIPE_ settings of its .env, or turns subscriptions off if it has none." };
}

async function setEnabled(on: boolean, now: number): Promise<void> {
  await query("UPDATE subscription_status SET enabled = ?, updated_at = ? WHERE id = 1", [on ? 1 : 0, now]);
  await statusRows.reload();
  await refreshSubscriptions();
}

/*
 * A subscription changed at the Gateway (paid, cancelled, ended in Stripe) reaches the players online at once: the
 * Gateway notes each change in subscription_changes, and every realm reads the list every few seconds. Without it a
 * running realm read the change only at its next save, and kept a player whose subscription had ended in meanwhile.
 */

/** How often the list of subscription changes is read. */
export const SUBSCRIPTION_CHANGES_EVERY_MS = 5000;
const CHANGES_PER_READ = 500;

/** The last change read (null: not read yet, the first read only marks where to start). */
let changesSeen: number | null = null;
let changesTimer: ReturnType<typeof setInterval> | null = null;

/** Starts the next read over: its first read only marks where to start (tests). */
export function forgetSubscriptionChangesRead(): void {
  changesSeen = null;
}

/** The changes noted since the last read, oldest first, by account name. The first read only marks where to start:
 *  a player who logs in after a change is read as they are. */
export async function readSubscriptionChanges(): Promise<Array<{ username: string; subscribed: boolean }>> {
  if (!ready) return [];
  if (changesSeen === null) {
    const last = (await query("SELECT MAX(id) AS id FROM subscription_changes")) as any[];
    changesSeen = Number(last?.[0]?.id) || 0;
    return [];
  }
  const rows = (await query(
    `SELECT c.id, c.subscribed, a.username FROM subscription_changes c JOIN accounts a ON a.id = c.account_id WHERE c.id > ? ORDER BY c.id LIMIT ${CHANGES_PER_READ}`,
    [changesSeen]
  )) as any[];
  const changes: Array<{ username: string; subscribed: boolean }> = [];
  for (const row of rows ?? []) {
    changesSeen = Math.max(changesSeen ?? 0, Number(row.id) || 0);
    if (typeof row.username === "string" && row.username) changes.push({ username: row.username, subscribed: Number(row.subscribed) === 1 });
  }
  return changes;
}

/** Reads the list every SUBSCRIPTION_CHANGES_EVERY_MS and hands each change on (applyLiveSubscription). */
export function followSubscriptionChanges(apply: (username: string, subscribed: boolean) => void): void {
  if (changesTimer) clearInterval(changesTimer);
  let reading = false;
  changesTimer = setInterval(async () => {
    if (reading) return;
    reading = true;
    try {
      for (const change of await readSubscriptionChanges()) apply(change.username, change.subscribed);
    } catch (error) {
      log.debug(`[Subscriptions] The subscription changes could not be read: ${error}`);
    } finally {
      reading = false;
    }
  }, SUBSCRIPTION_CHANGES_EVERY_MS);
  (changesTimer as any).unref?.();
}
