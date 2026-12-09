import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

let db: Database;
const queries: string[] = [];

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, params: any[] = []) => {
    queries.push(sql);
    try {
      const statement = db.query(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return statement.all(...params);
      statement.run(...params);
      return { affectedRows: 1 };
    } catch (error: any) {
      if (/no such table/.test(String(error?.message))) return [];
      throw error;
    }
  },
}));

const { clearCaches, reloadTable } = await import("../services/datacache");
const subs = await import("../systems/subscriptions");
const { default: player } = await import("../systems/player");

/** accounts as a database set up before this feature has it: no subscription column. */
const OLD_ACCOUNTS = `CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  map TEXT DEFAULT 'overworld', position TEXT DEFAULT '0,0', direction TEXT DEFAULT 'down',
  role INTEGER DEFAULT 0, guest_mode INTEGER DEFAULT 0, stealth INTEGER DEFAULT 0, noclip INTEGER DEFAULT 0,
  party_id INTEGER, guild_id INTEGER, is_dead INTEGER DEFAULT 0, corpse_map TEXT, corpse_x INTEGER, corpse_y INTEGER
)`;

/** One character per account, named after it, as the character migration makes them. */
const CHARACTERS = `CREATE TABLE characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
  class_id INTEGER, map TEXT DEFAULT 'overworld', position TEXT DEFAULT '0,0', direction TEXT DEFAULT 'down',
  is_dead INTEGER DEFAULT 0, corpse_map TEXT, corpse_x INTEGER, corpse_y INTEGER, stealth INTEGER DEFAULT 0,
  noclip INTEGER DEFAULT 0, party_id INTEGER, guild_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER
)`;
/** The login read of an account's character. */
const loginOf = async (username: string) => {
  const account = db.query("SELECT id FROM accounts WHERE username = ?").get(username) as { id: number };
  const character = db.query("SELECT id FROM characters WHERE account_id = ?").get(account.id) as { id: number };
  return player.GetPlayerLoginData(account.id, character.id);
};

const columns = () => (db.query("PRAGMA table_info(accounts)").all() as Array<{ name: string }>).map((c) => c.name);
const tick = async (enabled: number) => {
  db.run("UPDATE subscription_status SET enabled = ? WHERE id = 1", [enabled]);
  await reloadTable("subscription_status");
  await subs.refreshSubscriptions();
};

let engineBefore: string | undefined;
let consoleLog: ReturnType<typeof spyOn>;
beforeAll(() => {
  engineBefore = process.env.DATABASE_ENGINE;
  process.env.DATABASE_ENGINE = "sqlite";
  consoleLog = spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(async () => {
  db = new Database(":memory:");
  db.run(OLD_ACCOUNTS);
  queries.length = 0;
  await clearCaches();
});
afterAll(async () => {
  // Leave the module as found: no schema, so nothing is read or locked for the files that follow.
  db.close();
  await subs.ensureSubscriptionSchema();
  await clearCaches();
  await subs.refreshSubscriptions();
  // The stand-in outlives this file (see setup.ts): leave it answering with empty tables, not with a closed database.
  db = new Database(":memory:");
  if (engineBefore === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = engineBefore;
  consoleLog.mockRestore();
});

const paid = { isAdmin: false, isGuest: false, isSubscribed: true };
const unpaid = { isAdmin: false, isGuest: false, isSubscribed: false };

describe("the start-time schema step", () => {
  test("adds what is missing, changes nothing when run again, and never throws", async () => {
    expect(await subs.ensureSubscriptionSchema()).toBe(true);
    expect(columns()).toEqual(expect.arrayContaining(["subscribed", "stripe_customer_id", "subscription_ends"]));
    db.run("INSERT INTO accounts (username) VALUES ('early')");
    expect(db.query("SELECT subscribed FROM accounts").get()).toEqual({ subscribed: 0 });
    expect(db.query("SELECT id, enabled FROM subscription_status").all()).toEqual([{ id: 1, enabled: 0 }]);
    db.run("INSERT INTO subscription_locks (name) VALUES ('chat')");

    // Run again (the next start): the columns, the lock and the status row are as they were.
    expect(await subs.ensureSubscriptionSchema()).toBe(true);
    expect(columns().filter((name) => name === "subscribed")).toHaveLength(1);
    expect(db.query("SELECT name FROM subscription_locks").all()).toEqual([{ name: "chat" }]);
    expect(db.query("SELECT COUNT(*) AS n FROM subscription_status").get()).toEqual({ n: 1 });

    // A database that cannot be changed: one warning, subscriptions stay off, the start goes on.
    db.close();
    expect(await subs.ensureSubscriptionSchema()).toBe(false);
    expect(subs.subscriptionsReady()).toBe(false);
  });
});

describe("the lock rule", () => {
  test("locks bite only while the Gateway has subscriptions switched on", async () => {
    await subs.ensureSubscriptionSchema();
    expect((await subs.setLock("chat", true)).success).toBe(true);
    // Ticked, but the status row says off: nobody is locked.
    expect(subs.refusal(unpaid, "chat")).toBeNull();
    expect(subs.subscriptionState().enabled).toBe(false);

    await tick(1);
    expect(subs.refusal(unpaid, "chat")).toBe("A subscription is needed for this.");
    // Only what is ticked, and only for the id asked.
    expect(subs.refusal(unpaid, "whisper")).toBeNull();
    expect(subs.subscriptionState().locks).toEqual(["chat"]);

    await tick(0);
    expect(subs.refusal(unpaid, "chat")).toBeNull();
  });

  test("an admin and a subscribed player are never locked", async () => {
    await subs.ensureSubscriptionSchema();
    await subs.setLock("login", true);
    await subs.setLock("trade", true);
    await tick(1);
    expect(subs.refusal(unpaid, "login")).not.toBeNull();
    expect(subs.refusal({ ...unpaid, isAdmin: true }, "login")).toBeNull();
    expect(subs.refusal({ ...unpaid, isAdmin: true }, "trade")).toBeNull();
    expect(subs.refusal(paid, "login")).toBeNull();
    expect(subs.refusal(paid, "trade")).toBeNull();
    // Nobody to ask about is nobody to lock.
    expect(subs.refusal(undefined, "login")).toBeNull();
  });

  test("a guest counts as not subscribed", async () => {
    await subs.ensureSubscriptionSchema();
    await subs.setLock("mount", true);
    await tick(1);
    expect(subs.refusal({ isAdmin: false, isGuest: true, isSubscribed: false }, "mount")).not.toBeNull();
    // Even a flag that somehow reads as paid does not unlock a guest.
    expect(subs.refusal({ isAdmin: false, isGuest: true, isSubscribed: true }, "mount")).not.toBeNull();
  });

  test("a change is written to the database first, then the checks follow", async () => {
    await subs.ensureSubscriptionSchema();
    await tick(1);
    expect((await subs.setLock("loot", true)).success).toBe(true);
    expect(db.query("SELECT name FROM subscription_locks").all()).toEqual([{ name: "loot" }]);
    expect(subs.refusal(unpaid, "loot")).not.toBeNull();
    expect((await subs.setLock("loot", false)).success).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM subscription_locks").get()).toEqual({ n: 0 });
    expect(subs.refusal(unpaid, "loot")).toBeNull();
    // An id that is not one of the locks is refused and writes nothing.
    queries.length = 0;
    expect((await subs.setLock("flying", true)).success).toBe(false);
    expect(queries).toEqual([]);
  });
});

describe("the flag at login", () => {
  test("is read from accounts.subscribed, and a database without it counts everyone as subscribed", async () => {
    db.run("INSERT INTO accounts (username) VALUES ('login_paid'), ('login_free')");
    db.run(CHARACTERS);
    db.run("INSERT INTO characters (account_id, name, name_key) SELECT id, username, username FROM accounts");
    // Before the column exists: the login still works, and nobody is locked by it.
    expect(((await loginOf("login_free")) as any).isSubscribed).toBe(true);

    await subs.ensureSubscriptionSchema();
    db.run("UPDATE accounts SET subscribed = 1 WHERE username = 'login_paid'");
    expect(((await loginOf("login_paid")) as any).isSubscribed).toBe(true);
    expect(((await loginOf("login_free")) as any).isSubscribed).toBe(false);
  });
});

describe("subscription mode, switched apart from the Stripe settings", () => {
  test("a status table from before the switch gets it, switched on, so nothing changes until an admin turns it off", async () => {
    db.run("CREATE TABLE subscription_status (id INTEGER NOT NULL PRIMARY KEY, enabled INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0)");
    db.run("INSERT INTO subscription_status (id, enabled, updated_at) VALUES (1, 1, 5)");
    expect(await subs.ensureSubscriptionSchema()).toBe(true);
    expect(db.query("SELECT id, enabled, active FROM subscription_status").all()).toEqual([{ id: 1, enabled: 1, active: 1 }]);
    // Run again: still the one column, and the row as it was.
    expect(await subs.ensureSubscriptionSchema()).toBe(true);
    expect(db.query("SELECT id, enabled, active FROM subscription_status").all()).toEqual([{ id: 1, enabled: 1, active: 1 }]);
  });

  test("a new status table has it, switched on", async () => {
    await subs.ensureSubscriptionSchema();
    expect(db.query("SELECT id, enabled, active FROM subscription_status").all()).toEqual([{ id: 1, enabled: 0, active: 1 }]);
  });

  test("switched off, nobody is locked though Stripe is set up; switched on again, the locks bite", async () => {
    await subs.ensureSubscriptionSchema();
    await subs.setLock("chat", true);
    await tick(1);
    expect(subs.refusal(unpaid, "chat")).not.toBeNull();
    expect(subs.subscriptionState().active).toBe(true);

    const off = await subs.setSubscriptionMode(false, "ann");
    expect(off.success).toBe(true);
    expect(off.message).toContain("off");
    expect(subs.refusal(unpaid, "chat")).toBeNull();
    // Stripe stays set up, and the locks stay ticked: only the switch moved.
    expect(subs.subscriptionState()).toMatchObject({ enabled: true, active: false, locks: ["chat"] });
    expect(db.query("SELECT enabled, active FROM subscription_status WHERE id = 1").get()).toEqual({ enabled: 1, active: 0 });

    expect((await subs.setSubscriptionMode(true, "ann")).success).toBe(true);
    expect(subs.refusal(unpaid, "chat")).not.toBeNull();
    expect(db.query("SELECT enabled, active FROM subscription_status WHERE id = 1").get()).toEqual({ enabled: 1, active: 1 });
  });

  test("the Gateway turning Stripe off and on leaves the switch where an admin put it", async () => {
    await subs.ensureSubscriptionSchema();
    await subs.setLock("trade", true);
    await tick(1);
    await subs.setSubscriptionMode(false, "ann");
    await tick(0);
    await tick(1);
    expect(subs.subscriptionState().active).toBe(false);
    expect(subs.refusal(unpaid, "trade")).toBeNull();
  });

  test("switching to where it stands already says so and writes nothing", async () => {
    await subs.ensureSubscriptionSchema();
    await tick(1);
    queries.length = 0;
    const same = await subs.setSubscriptionMode(true, "ann");
    expect(same.success).toBe(true);
    expect(same.message).toContain("already on");
    expect(queries.filter((sql) => /^\s*UPDATE/i.test(sql))).toEqual([]);
  });

  test("on a database without the subscription tables nothing is changed", async () => {
    db.close();
    await subs.ensureSubscriptionSchema();
    expect((await subs.setSubscriptionMode(false, "ann")).success).toBe(false);
    db = new Database(":memory:");
  });
});

describe("a subscription changed at the Gateway reaches the players online at once", () => {
  // A cancel in Stripe reached the account (the Gateway writes it), but a running engine read it only at its next
  // save, and kept the player in meanwhile. The Gateway notes each change in subscription_changes; read every few
  // seconds here, each is applied to the player online (applyLiveSubscription: told, and let go if Log In is locked).
  test("the change list is made with the other subscription tables", async () => {
    await subs.ensureSubscriptionSchema();
    const made = db.query("SELECT sql FROM sqlite_master WHERE name = 'subscription_changes'").get() as { sql: string } | null;
    expect(made?.sql).toContain("account_id");
    expect(made?.sql).toContain("subscribed");
  });

  test("the first read only marks where to start; each change after it is read once, with the account's name", async () => {
    await subs.ensureSubscriptionSchema();
    db.run("INSERT INTO accounts (username) VALUES ('ann'), ('bo')");
    db.run("INSERT INTO subscription_changes (account_id, subscribed, created_at) VALUES (1, 1, 0)");
    subs.forgetSubscriptionChangesRead();
    expect(await subs.readSubscriptionChanges()).toEqual([]);
    db.run("INSERT INTO subscription_changes (account_id, subscribed, created_at) VALUES (1, 0, 0), (2, 1, 0)");
    expect(await subs.readSubscriptionChanges()).toEqual([{ username: "ann", subscribed: false }, { username: "bo", subscribed: true }]);
    expect(await subs.readSubscriptionChanges()).toEqual([]);
  });

  test("they are read every five seconds, and applied to the player online", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const source = (file: string) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\r\n/g, "\n");
    expect(source("../systems/subscriptions.ts")).toContain("export const SUBSCRIPTION_CHANGES_EVERY_MS = 5000;");
    expect(source("../socket/handlers/commands.ts")).toContain("followSubscriptionChanges((username, subscribed) => applyLiveSubscription(username, subscribed));");
    for (const setup of ["../utility/database_setup.ts", "../utility/database_setup_sqlite.ts"]) expect(source(setup)).toContain("CREATE TABLE IF NOT EXISTS subscription_changes (");
  });
});

describe("a subscription that ends logs the player out", () => {
  // Told it had ended, the player stayed in: only a locked Log In let them go, and never an admin. Now an end while
  // subscriptions are on (Stripe set up, mode on) logs anyone out, whatever the locks.
  test("an end logs out while subscriptions are on, admin or not, Log In locked or not", async () => {
    await subs.ensureSubscriptionSchema();
    await tick(1);
    expect(subs.subscriptionEndLogsOut(true, false)).toBe(true);
    // (a player whose flag was never read is taken as subscribed until told)
    expect(subs.subscriptionEndLogsOut(undefined, false)).toBe(true);
  });

  test("not when nothing ended: still subscribed, or already not", async () => {
    await subs.ensureSubscriptionSchema();
    await tick(1);
    expect(subs.subscriptionEndLogsOut(true, true)).toBe(false);
    expect(subs.subscriptionEndLogsOut(false, true)).toBe(false);
    expect(subs.subscriptionEndLogsOut(false, false)).toBe(false);
  });

  test("not while subscriptions are off: Stripe not set up, or mode switched off", async () => {
    await subs.ensureSubscriptionSchema();
    await tick(0);
    expect(subs.subscriptionEndLogsOut(true, false)).toBe(false);
    await tick(1);
    expect((await subs.setSubscriptionMode(false, "ann")).success).toBe(true);
    await subs.refreshSubscriptions();
    expect(subs.subscriptionEndLogsOut(true, false)).toBe(false);
  });

  test("the live change and the save both go by it", () => {
    const { readFileSync } = require("node:fs") as typeof import("node:fs");
    const { join } = require("node:path") as typeof import("node:path");
    const source = (file: string) => readFileSync(join(import.meta.dir, file), "utf8").replace(/\r\n/g, "\n");
    const live = source("../socket/handlers/commands.ts");
    const at = live.indexOf("export function applyLiveSubscription(");
    const body = live.slice(at, live.indexOf("followServerOrders(", at));
    expect(body).toContain("const logsOut = subscriptionEndLogsOut(online.isSubscribed, subscribed);");
    expect(body).toContain("void player.kick(online.username, online.wt);");
    expect(source("../socket/server.ts")).toContain("const logsOut = subscribed !== undefined && subscriptionEndLogsOut(row.isSubscribed, subscribed);");
  });
});
