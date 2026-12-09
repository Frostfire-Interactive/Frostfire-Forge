import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const read = (path: string) => readFileSync(join(import.meta.dir, "..", path), "utf8").replace(/\r\n/g, "\n");
const panel = read("systems/controlpanel.ts");

describe("the control panel's subscription mode switch", () => {
  test("is an action of its own, held by those who may change the locks", () => {
    const at = panel.indexOf('"server.subscription.mode": {');
    expect(at).toBeGreaterThan(-1);
    const action = panel.slice(at, panel.indexOf("\n  },\n", at));
    expect(action).toContain("allowed: canSubscriptions,");
    expect(action).toContain("data?.on !== true && data?.on !== false");
    expect(action).toContain("setSubscriptionMode(data.on === true, lower(actor.username))");
    // It never touches the Stripe settings.
    expect(action).not.toContain("Stripe");
  });

  test("the setup scripts give a new database the column, switched on", () => {
    for (const script of ["utility/database_setup.ts", "utility/database_setup_sqlite.ts"]) {
      const setup = read(script);
      const table = setup.slice(setup.indexOf("CREATE TABLE IF NOT EXISTS subscription_status"), setup.indexOf("INTO subscription_status"));
      expect(table).toMatch(/active INT(EGER)? NOT NULL DEFAULT 1,/);
    }
  });
});
