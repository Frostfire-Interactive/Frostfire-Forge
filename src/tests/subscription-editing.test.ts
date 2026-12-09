import { afterAll, beforeAll, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { databaseModule } from "./setup";

let db: Database;

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, params: any[] = []) => {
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

const { clearCaches } = await import("../services/datacache");
const subs = await import("../systems/subscriptions");
const box = await import("../modules/secretbox");
const { followServerOrder } = await import("../socket/serverorders");

const ACCOUNTS = `CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, role INTEGER DEFAULT 0, guest_mode INTEGER DEFAULT 0
)`;
const KEY = box.sealingKey("shared-test-secret")!;
const DAY = 24 * 60 * 60 * 1000;
const NOW = Date.UTC(2026, 11, 9, 12);

const row = (username: string) => db.query("SELECT * FROM accounts WHERE username = ?").get(username) as any;

let engineBefore: string | undefined;
let consoleLog: ReturnType<typeof spyOn>;
beforeAll(() => {
  engineBefore = process.env.DATABASE_ENGINE;
  process.env.DATABASE_ENGINE = "sqlite";
  consoleLog = spyOn(console, "log").mockImplementation(() => {});
});
beforeEach(async () => {
  db = new Database(":memory:");
  db.run(ACCOUNTS);
  db.run("INSERT INTO accounts (username) VALUES ('ann'), ('bob')");
  db.run("INSERT INTO accounts (username, guest_mode) VALUES ('guest_1', 1)");
  await clearCaches();
  expect(await subs.ensureSubscriptionSchema()).toBe(true);
  await subs.refreshSubscriptions();
});
afterAll(async () => {
  // Leave the module as found: no schema, so nothing is read or locked for the files that follow.
  subs.onSubscriptionChanged(null);
  subs.onSubscriptionSettingsChanged(null);
  db.close();
  await subs.ensureSubscriptionSchema();
  await clearCaches();
  await subs.refreshSubscriptions();
  db = new Database(":memory:");
  if (engineBefore === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = engineBefore;
  consoleLog.mockRestore();
});

describe("secrets kept in the database", () => {
  test("open with the key they were sealed with, and only that one", () => {
    const sealed = box.seal("sk_test_51Example", KEY);
    expect(sealed.startsWith("v1:")).toBe(true);
    expect(sealed).not.toContain("sk_test");
    expect(box.unseal(sealed, KEY)).toBe("sk_test_51Example");
    expect(box.unseal(sealed, box.sealingKey("another secret")!)).toBeNull();
    // changed in the database: refused, not read as something else
    const [v, iv, tag, body] = sealed.split(":");
    expect(box.unseal([v, iv, tag, Buffer.from("x" + Buffer.from(body, "base64").toString("latin1"), "latin1").toString("base64")].join(":"), KEY)).toBeNull();
    expect(box.unseal("not sealed", KEY)).toBeNull();
    expect(box.unseal(null, KEY)).toBeNull();
    // a fresh iv each time
    expect(box.seal("same", KEY)).not.toBe(box.seal("same", KEY));
  });

  test("no shared secret, no key", () => {
    expect(box.sealingKey("")).toBeNull();
    expect(box.sealingKey("   ")).toBeNull();
  });

  test("seal as the Gateway opens them: the same value the Gateway's test opens", () => {
    // src/systems/subscriptionsettings.test.ts in the Gateway opens this very string
    expect(box.seal("sk_test_51Example", KEY, Buffer.alloc(12, 7))).toBe("v1:BwcHBwcHBwcHBwcH:yxw1I2V9P9fTx1VqbH/Qtg==:xvHUXnPFvpYw2PYtPiniiGw=");
  });
});

describe("who counts as subscribed", () => {
  test("a grant from the panel ends on its date; one paying through Stripe goes by its flag", () => {
    expect(subs.countsAsSubscribed({ subscribed: 1, subscription_ends: null }, NOW)).toBe(true);
    expect(subs.countsAsSubscribed({ subscribed: 1, subscription_ends: NOW + DAY }, NOW)).toBe(true);
    expect(subs.countsAsSubscribed({ subscribed: 1, subscription_ends: NOW - 1 }, NOW)).toBe(false);
    // Stripe's renewal may come after the old period ended: the Gateway keeps the flag right
    expect(subs.countsAsSubscribed({ subscribed: 1, subscription_ends: NOW - DAY, stripe_customer_id: "cus_1" }, NOW)).toBe(true);
    expect(subs.countsAsSubscribed({ subscribed: 0, subscription_ends: NOW + DAY }, NOW)).toBe(false);
    expect(subs.countsAsSubscribed(null, NOW)).toBe(false);
  });
});

describe("giving and taking away a subscription", () => {
  test("a grant is written, applied live, and read back", async () => {
    const told: Array<[string, boolean]> = [];
    subs.onSubscriptionChanged((username, subscribed) => told.push([username, subscribed]));
    const ends = Date.now() + 30 * DAY;
    const done = await subs.grantSubscription("ann", ends);
    expect(done.success).toBe(true);
    expect(row("ann")).toMatchObject({ subscribed: 1, subscription_ends: ends });
    expect(told).toEqual([["ann", true]]);
    expect(await subs.readAccountSubscription("ann")).toEqual({ subscribed: true, ends, stripe: false, guest: false });
    expect(await subs.readSubscribedFlag("ann")).toBe(true);

    // with no end date
    expect((await subs.grantSubscription("bob", null)).success).toBe(true);
    expect(row("bob")).toMatchObject({ subscribed: 1, subscription_ends: null });
  });

  test("a grant past its end date no longer counts, at login or on the save's check", async () => {
    db.run("UPDATE accounts SET subscribed = 1, subscription_ends = ? WHERE username = 'ann'", [Date.now() - 1000]);
    expect(await subs.readSubscribedFlag("ann")).toBe(false);
    expect((await subs.readAccountSubscription("ann"))?.subscribed).toBe(false);
  });

  test("a grant must end in the future, within ten years, on a real account that is not a guest", async () => {
    const told: string[] = [];
    subs.onSubscriptionChanged((username) => told.push(username));
    expect((await subs.grantSubscription("ann", Date.now() - DAY)).success).toBe(false);
    expect((await subs.grantSubscription("ann", Date.now() + 11 * 365 * DAY)).success).toBe(false);
    expect((await subs.grantSubscription("nobody", null)).success).toBe(false);
    expect((await subs.grantSubscription("guest_1", null)).success).toBe(false);
    expect(row("ann").subscribed).toBe(0);
    expect(told).toEqual([]);
  });

  test("taking one away is applied live; a player paying through Stripe is told their renewal brings it back", async () => {
    const told: Array<[string, boolean]> = [];
    subs.onSubscriptionChanged((username, subscribed) => told.push([username, subscribed]));
    db.run("UPDATE accounts SET subscribed = 1, stripe_customer_id = 'cus_1', subscription_ends = ? WHERE username = 'ann'", [Date.now() + DAY]);
    const done = await subs.revokeSubscription("ann");
    expect(done.success).toBe(true);
    expect(done.message).toContain("Stripe");
    expect(row("ann")).toMatchObject({ subscribed: 0, stripe_customer_id: "cus_1" });
    expect(told).toEqual([["ann", false]]);
    // nothing to take away
    expect((await subs.revokeSubscription("bob")).message).toContain("not subscribed");
    expect(told.length).toBe(1);
  });

  test("another node applies a change for a player it holds", () => {
    const applied: Array<[string, boolean]> = [];
    let reread = 0;
    const deps: any = { subscription: (u: string, s: boolean) => applied.push([u, s]), subscriptionsChanged: () => reread++ };
    followServerOrder({ what: "subscription", username: "ann", subscribed: true }, deps);
    followServerOrder({ what: "subscription", username: "ann", subscribed: "yes" } as any, deps);
    followServerOrder({ what: "subscriptions" }, deps);
    expect(applied).toEqual([["ann", true]]);
    expect(reread).toBe(1);
  });
});

describe("the Stripe settings saved from the panel", () => {
  const good = { secretKey: "sk_test_51ExampleKey", webhookSecret: "whsec_ExampleSecret1", priceId: "price_1Example" };
  const accept = async () => null;

  test("are checked with Stripe, stored sealed, shown only by their last characters, and turn the locks on", async () => {
    const asked: Array<[string, string]> = [];
    let shared = 0;
    subs.onSubscriptionSettingsChanged(() => shared++);
    const done = await subs.saveStripeSettings(good, "ann", async (key, price) => (asked.push([key, price]), null), KEY);
    expect(done.success).toBe(true);
    expect(asked).toEqual([[good.secretKey, good.priceId]]);
    const stored = db.query("SELECT * FROM subscription_settings WHERE id = 1").get() as any;
    expect(stored.secret_key).not.toContain("sk_test");
    expect(stored.webhook_secret).not.toContain("whsec_");
    expect(box.unseal(stored.secret_key, KEY)).toBe(good.secretKey);
    expect(stored.price_id).toBe(good.priceId);
    expect(stored.updated_by).toBe("ann");
    expect(shared).toBe(1);
    expect(subs.subscriptionState().enabled).toBe(true);

    const view = await subs.stripeSettingsView(KEY);
    expect(view).toMatchObject({ saved: true, unreadable: false, secretKey: { mode: "test", ends: "eKey" }, webhookSecret: { ends: "ret1" }, priceId: good.priceId, updatedBy: "ann" });
    expect(JSON.stringify(view)).not.toContain(good.secretKey);
    expect(JSON.stringify(view)).not.toContain(good.webhookSecret);
  });

  test("nothing is saved when Stripe refuses, or what was typed does not look right", async () => {
    expect((await subs.saveStripeSettings(good, "ann", async () => "Stripe refused that secret key.", KEY)).message).toBe("Stripe refused that secret key.");
    expect((await subs.saveStripeSettings({ ...good, secretKey: "pk_test_123456789" }, "ann", accept, KEY)).success).toBe(false);
    expect((await subs.saveStripeSettings({ ...good, webhookSecret: "secret" }, "ann", accept, KEY)).success).toBe(false);
    expect((await subs.saveStripeSettings({ ...good, priceId: "prod_123" }, "ann", accept, KEY)).success).toBe(false);
    // the first save needs all three
    expect((await subs.saveStripeSettings({ priceId: good.priceId }, "ann", accept, KEY)).success).toBe(false);
    // no shared secret to seal with
    expect((await subs.saveStripeSettings(good, "ann", accept, null)).success).toBe(false);
    expect(db.query("SELECT COUNT(*) AS n FROM subscription_settings").get()).toEqual({ n: 0 });
  });

  test("a later save keeps the secrets left empty", async () => {
    await subs.saveStripeSettings(good, "ann", accept, KEY);
    const asked: string[] = [];
    const done = await subs.saveStripeSettings({ priceId: "price_2Other" }, "bob", async (key) => (asked.push(key), null), KEY);
    expect(done.success).toBe(true);
    expect(asked).toEqual([good.secretKey]);
    const stored = db.query("SELECT * FROM subscription_settings WHERE id = 1").get() as any;
    expect(box.unseal(stored.webhook_secret, KEY)).toBe(good.webhookSecret);
    expect(stored.price_id).toBe("price_2Other");
    // the same again: Stripe is not asked
    expect((await subs.saveStripeSettings({ priceId: "price_2Other" }, "bob", async () => "asked", KEY)).message).toContain("already saved");
  });

  test("saved with another key: shown as unreadable, and all three must be typed again", async () => {
    await subs.saveStripeSettings(good, "ann", accept, box.sealingKey("old secret"));
    expect((await subs.stripeSettingsView(KEY)).unreadable).toBe(true);
    expect((await subs.saveStripeSettings({ priceId: good.priceId }, "ann", accept, KEY)).message).toContain("type all three again");
    expect((await subs.saveStripeSettings(good, "ann", accept, KEY)).success).toBe(true);
  });

  test("removing them leaves the Gateway its own", async () => {
    await subs.saveStripeSettings(good, "ann", accept, KEY);
    expect((await subs.clearStripeSettings("ann")).success).toBe(true);
    expect(db.query("SELECT COUNT(*) AS n FROM subscription_settings").get()).toEqual({ n: 0 });
    expect((await subs.stripeSettingsView(KEY)).saved).toBe(false);
    expect((await subs.clearStripeSettings("ann")).message).toContain("No Stripe settings");
  });
});

describe("the control panel and the setup scripts", () => {
  const source = (path: string) => readFileSync(join(import.meta.dir, path), "utf8");

  test("a Stripe secret is never written to the log or the activity list", () => {
    const panel = source("../systems/controlpanel.ts");
    expect(panel).toContain('const SECRET_FIELDS = ["secretKey", "webhookSecret"];');
    const carry = panel.slice(panel.indexOf("const carryOut"), panel.indexOf("noteActivity(actor, action, plan.target, details, said);"));
    expect(carry.indexOf("for (const field of SECRET_FIELDS)")).toBeGreaterThan(-1);
    expect(carry.indexOf("for (const field of SECRET_FIELDS)")).toBeLessThan(carry.indexOf("log.info("));
    const shown = panel.slice(panel.indexOf("const SHOWN_DETAILS"), panel.indexOf("const DETAIL_MAX"));
    expect(shown).not.toContain("secretKey");
    expect(shown).not.toContain("webhookSecret");
  });

  test("the Stripe settings stand on a permission of their own; a player's subscription on the lock switches'", () => {
    const panel = source("../systems/controlpanel.ts");
    expect(panel).toContain('const canStripe = holds("admin.stripe", "admin.*");');
    expect(panel).toContain('const canSubscriptions = holds("admin.subscription", "admin.*");');
  });

  test("the setup scripts make the settings table as the engine does", () => {
    expect(source("../utility/database_setup.ts")).toContain(`await query("${subs.SETTINGS_TABLE.mysql}");`);
    expect(source("../utility/database_setup_sqlite.ts")).toContain(`await query("${subs.SETTINGS_TABLE.sqlite}");`);
  });
});
