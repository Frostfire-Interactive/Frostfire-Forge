import { afterAll, describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { coinsWorth } = await import("../systems/currency");
const { AUCTION_HOURS, currentRules, cutOf, depositFor, payoutOf, readHours, readPrice, timeBand, unitWorth } = await import("../systems/auctionrules");
const { loadGameSettings } = await import("../systems/gamesettings/store");

const row = (setting_key: string, value: string) => ({ setting_key, value, updated_by: "tester", updated_at: 1 });

describe("auction rules with settings staff changed", () => {
  afterAll(async () => {
    await loadGameSettings({ read: async () => [] });
  });

  test("cut, deposit, least deposit and highest price follow the settings", async () => {
    await loadGameSettings({
      read: async () => [
        row("auctionCutPercent", "10"),
        row("auctionDepositPercent", "5"),
        row("auctionDepositMinCopper", "20"),
        row("auctionPriceMaxGold", "500000"),
      ],
    });
    expect(cutOf(199)).toBe(19);
    expect(payoutOf(199)).toBe(180);
    expect(depositFor(100000, 12)).toBe(5000);
    expect(depositFor(100000, 24)).toBe(10000);
    expect(depositFor(50, 12)).toBe(20);
    expect(readPrice({ gold: 200000 })).toBe(coinsWorth({ gold: 200000, silver: 0, copper: 0 }));
    expect(typeof readPrice({ gold: 500001 })).toBe("string");
    expect(currentRules()).toEqual({ cutPercent: 10, depositPercent: 5, depositMinCopper: 20, priceMaxGold: 500000 });
  });

  test("a lower highest price refuses what the default allows", async () => {
    await loadGameSettings({ read: async () => [row("auctionPriceMaxGold", "10")] });
    expect(readPrice({ gold: 10 })).toBe(coinsWorth({ gold: 10, silver: 0, copper: 0 }));
    expect(typeof readPrice({ gold: 11 })).toBe("string");
    await loadGameSettings({ read: async () => [] });
  });
});

describe("auction rules", () => {
  test("hours", () => {
    expect([...AUCTION_HOURS]).toEqual([2, 6, 12, 24]);
    expect(readHours(2)).toBe(2);
    expect(readHours(6)).toBe(6);
    expect(readHours(24)).toBe(24);
    expect(readHours(48)).toBe("Choose 2, 6, 12 or 24 hours.");
    expect(typeof readHours("24")).toBe("string");
  });

  test("deposit", () => {
    expect(depositFor(100000, 12)).toBe(1000);
    expect(depositFor(100000, 24)).toBe(2000);
    expect(depositFor(50, 12)).toBe(10);
  });

  test("a 2 or 6 hour deposit is the 12 hour deposit prorated, rounded down, never under 1 copper", () => {
    expect(depositFor(100000, 6)).toBe(500);
    expect(depositFor(100000, 2)).toBe(166);
    expect(depositFor(50, 6)).toBe(5);
    expect(depositFor(50, 2)).toBe(1);
    expect(Number.isInteger(depositFor(12345, 2))).toBe(true);
  });

  test("cut and payout", () => {
    expect(cutOf(199)).toBe(9);
    expect(payoutOf(199)).toBe(190);
  });

  test("unit worth rounds down", () => {
    expect(unitWorth(10, 3)).toBe(3);
  });

  test("time band", () => {
    const now = 1_000_000;
    expect(timeBand(now + 59 * 60e3, now)).toBe("short");
    expect(timeBand(now + 11 * 3600e3, now)).toBe("medium");
    expect(timeBand(now + 13 * 3600e3, now)).toBe("long");
  });

  test("readPrice", () => {
    expect(typeof readPrice({ gold: 0, silver: 0, copper: 0 })).toBe("string");
    expect(typeof readPrice({ copper: -1 })).toBe("string");
    expect(typeof readPrice({ copper: 1.5 })).toBe("string");
    expect(typeof readPrice({ gold: 100001 })).toBe("string");
    expect(typeof readPrice(null)).toBe("string");
    expect(readPrice({ silver: 2, copper: 5 })).toBe(coinsWorth({ gold: 0, silver: 2, copper: 5 }));
  });
});
