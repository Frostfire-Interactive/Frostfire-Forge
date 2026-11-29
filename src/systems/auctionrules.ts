// Auction rules: the sums and checks every auction action shares. No database, no DOM.

import { CURRENCY_LIMITS, coinsWorth } from "./currency";
import { setting } from "./gamesettings/store";

/** The hours a listing may run. */
export const AUCTION_HOURS = [2, 6, 12, 24] as const;

const HOUR_MS = 3600e3;

/** The deposit taken when listing: a share of the price (never under the least) for each 12 hours, prorated for
 *  shorter listings and rounded down to the copper, never under 1 copper while there is a deposit at all. */
export const depositFor = (priceWorth: number, hours: number): number => {
  const twelveHours = Math.max(setting("auctionDepositMinCopper"), Math.floor(priceWorth * setting("auctionDepositPercent") / 100));
  return twelveHours > 0 ? Math.max(1, Math.floor(twelveHours * hours / 12)) : 0;
};

/** What the house keeps from a sale, in copper. `percent` is the listing's cut; the setting when not given. */
export const cutOf = (priceWorth: number, percent: number = setting("auctionCutPercent")): number => Math.floor(priceWorth * percent / 100);

/** What the seller is paid. */
export const payoutOf = (priceWorth: number, percent: number = setting("auctionCutPercent")): number => priceWorth - cutOf(priceWorth, percent);

/** The price of one item in a stack, rounded down. */
export const unitWorth = (priceWorth: number, quantity: number): number => Math.floor(priceWorth / quantity);

/** How long a listing has left: under an hour, under 12 hours, or more. */
export const timeBand = (expiresAt: number, now: number): "short" | "medium" | "long" => {
  const left = expiresAt - now;
  return left < HOUR_MS ? "short" : left < 12 * HOUR_MS ? "medium" : "long";
};

/** The highest price a listing may ask, in copper: the setting, held to what a balance can hold. */
export const priceMaxWorth = (): number =>
  Math.min(coinsWorth({ gold: setting("auctionPriceMaxGold"), silver: 0, copper: 0 }), coinsWorth(CURRENCY_LIMITS));

/** The terms in force now, as the auction window shows them. The price is in gold, the highest actually enforced. */
export const currentRules = () => ({
  cutPercent: setting("auctionCutPercent"),
  depositPercent: setting("auctionDepositPercent"),
  depositMinCopper: setting("auctionDepositMinCopper"),
  priceMaxGold: Math.floor(priceMaxWorth() / coinsWorth({ gold: 1, silver: 0, copper: 0 })),
});

const part = (value: unknown): number | undefined => {
  if (value === undefined) return 0;
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
};

/** A price asked as coins, as copper worth, or why it is refused. */
export const readPrice = (raw: unknown): number | string => {
  if (!raw || typeof raw !== "object") return "Enter a price.";
  const { gold, silver, copper } = raw as Record<string, unknown>;
  const parts = { gold: part(gold), silver: part(silver), copper: part(copper) };
  if (parts.gold === undefined || parts.silver === undefined || parts.copper === undefined) return "The price must be whole coins.";
  const worth = coinsWorth({ gold: parts.gold, silver: parts.silver, copper: parts.copper });
  if (worth <= 0) return "The price must be more than nothing.";
  if (worth > priceMaxWorth()) return "That price is too high.";
  return worth;
};

/** A listing length in hours, or why it is refused. */
export const readHours = (raw: unknown): (typeof AUCTION_HOURS)[number] | string =>
  (AUCTION_HOURS as readonly unknown[]).includes(raw) ? (raw as (typeof AUCTION_HOURS)[number]) : "Choose 2, 6, 12 or 24 hours.";
