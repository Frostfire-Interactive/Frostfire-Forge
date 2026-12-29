import { atomically } from "../../services/batch";
import currency, { coinsOf } from "../currency";
import inventory from "../inventory";
import mail from "../mail";
import { hasBagSpace } from "../quests/rewards";
import { gearFor, type GearFor } from "./gear";
import { partOf, type Fighter, type Match } from "./match";
import { battleRecords } from "./record";
import type { GearOffer } from "./types";

/** What a player got for a battle. */
export interface Pay { earned: boolean; coins: number; items: Array<{ name: string; quantity: number }>; mailed: boolean }

/** Gives a player what the battle earned them, all or nothing, and writes the battle down. What their bags have no room for is mailed. */
export async function payOut(match: Match, one: Fighter, who: GearFor, now: number, chance: () => number = Math.random): Promise<Pay> {
  const { rewards, gear, consumables, name: from } = match.def, { name } = one, { won, earned } = partOf(match, name, now);
  return atomically([name], async (batch) => {
    await battleRecords.changeIn(batch, name, (before) => ({
      ...before, wins: before.wins + (won ? 1 : 0), losses: before.losses + (match.winner !== null && !won ? 1 : 0), kills: before.kills + one.kills, deaths: before.deaths + one.deaths,
    }));
    const pay: Pay = { earned, coins: 0, items: [], mailed: false };
    if (!won || !earned) return pay;
    if (rewards.winCoins > 0) {
      pay.coins = rewards.winCoins;
      await currency.add(name, coinsOf(rewards.winCoins), batch);
    }
    const draw = <T extends GearOffer>(list: readonly T[], percent: number): T | undefined => {
      const mine = chance() * 100 < percent ? gearFor(list, who) : [];
      return mine[Math.floor(chance() * mine.length)];
    };
    const piece = draw(gear, rewards.winGearPercent), supply = draw(consumables, rewards.winConsumablePercent);
    if (piece) pay.items.push({ name: piece.item, quantity: 1 });
    if (supply) pay.items.push({ name: supply.item, quantity: supply.quantity });
    if (pay.items.length) {
      if (await hasBagSpace(name, pay.items.map((one) => ({ item_name: one.name, quantity: one.quantity })))) for (const one of pay.items) await inventory.add(name, { ...one } as any, batch);
      else {
        pay.mailed = true;
        await mail.deliverIn(batch, name, { sender: from, subject: "Your reward", body: "Your bags were full.", items: pay.items.map((one) => ({ ...one })) }, now);
      }
    }
    return pay;
  });
}
