import assetCache from "../services/assetCache";
import { byAnyCase } from "../modules/lookup";
import type { Batch } from "../services/batch";
import bags from "./bags";
import equipment, { EQUIPMENT_SLOTS } from "./equipment";
import inventory from "./inventory";
import { wearable } from "./itembinding";

export async function inUse(username: string, item: string, marked: boolean): Promise<number> {
  const holds = (slot: unknown) => typeof slot === "string" && slot.toLowerCase() === item.toLowerCase();
  const worn = await equipment.list(username);
  const carried = await bags.get(username);
  const counted = EQUIPMENT_SLOTS.filter((slot) => holds(worn?.[slot])).length + bags.SLOTS.filter((slot) => holds(carried?.[slot])).length;
  return Math.max(counted, marked ? 1 : 0);
}

/** Whether copies of an item are a row each, the worn one marked. */
async function wornByCopy(item: string): Promise<boolean> {
  const all = ((await assetCache.get("items")) as Item[] | null) ?? [];
  return wearable(byAnyCase(all, item));
}

/** How many of an item a player holds that may be used up: not the copy worn, nor a bag in use. */
export async function spareOf(username: string, item: string): Promise<number> {
  const copies = (await inventory.find(username, { name: item, quantity: 0 })) ?? [];
  if (await wornByCopy(item)) return copies.filter((row) => Number(row.equipped) !== 1).length;
  const held = copies.reduce((sum, row) => sum + Number(row.quantity), 0);
  return Math.max(0, held - (await inUse(username, item, copies.some((row) => Number(row.equipped) === 1))));
}

/** The same, as a batch has it so far. */
export async function spareIn(batch: Batch, username: string, item: string): Promise<number> {
  const held = await inventory.heldIn(batch, username, item);
  if (!held) return 0;
  return held.unequipped ?? held.quantity - (await inUse(username, item, held.equipped));
}
