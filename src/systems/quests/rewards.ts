import assetCache from "../../services/assetCache";
import { byName } from "../../modules/lookup";
import log from "../../modules/logger";
import { atomically, type Batch } from "../../services/batch";
import inventory from "../inventory";
import { wearable } from "../itembinding";
import bags from "../bags";
import currency from "../currency";
import playerSystem from "../player";
import { getIconUrl } from "../../modules/spriteSheetManager";

export interface XpResult {
  xp: number;
  level: number;
  max_xp: number;
}

export interface GrantedRewards {
  ok: boolean;
  items?: Array<{ name: string; quantity: number }>;
  xpResult?: XpResult | null;
  error?: string;
  code?: string;
}

const BASE_INVENTORY_SLOTS = 25;

/**
 * The quests as a client is sent them: each reward with its item's details (quality, icon, description, price), so the
 * quest windows show an item the player does not hold as the bags would. A reward whose item is not found is sent as it is.
 */
export async function withRewardItems(quests: Quest[]): Promise<Quest[]> {
  if (!quests.some((q) => (q.rewards || []).length > 0)) return quests;
  const items = ((await assetCache.get("items")) as Item[] | null) || [];
  const byName = new Map(items.map((item) => [String(item.name).toLowerCase(), item]));
  return quests.map((quest) => {
    if (!(quest.rewards || []).length) return quest;
    return {
      ...quest,
      rewards: quest.rewards.map((reward) => {
        const item = byName.get(String(reward.item_name).toLowerCase());
        return item ? { ...reward, item: { ...item, iconUrl: getIconUrl((item as any).icon ?? null) } } : reward;
      }),
    };
  });
}

/** One quest as a client is sent it (withRewardItems). */
export async function withRewardItemsOf(quest: Quest): Promise<Quest> {
  return (await withRewardItems([quest]))[0]!;
}

export function choiceSet(quest: Quest): QuestReward[] {
  return (quest.rewards || []).filter((r) => r.is_choice).sort((a, b) => a.sort_order - b.sort_order);
}

export function guaranteedRewards(quest: Quest): QuestReward[] {
  return (quest.rewards || []).filter((r) => !r.is_choice).sort((a, b) => a.sort_order - b.sort_order);
}

/** If the quest has a choice set, the index must pick exactly one of it. */
export function validateChoice(quest: Quest, rewardChoiceIndex?: number): boolean {
  const choices = choiceSet(quest);
  if (choices.length === 0) return true;
  return (
    typeof rewardChoiceIndex === "number" &&
    Number.isInteger(rewardChoiceIndex) &&
    rewardChoiceIndex >= 0 &&
    rewardChoiceIndex < choices.length
  );
}

async function getMaxSlots(username: string): Promise<number> {
  let slots = BASE_INVENTORY_SLOTS;
  try {
    // The bags the player has equipped are the bag system's to say, from the row it holds.
    const bagRow = await bags.get(username.toLowerCase());
    if (bagRow) {
      const items = ((await assetCache.get("items")) || []) as Item[];
      for (const slot of ["slot_1", "slot_2", "slot_3", "slot_4"]) {
        const itemName = bagRow[slot];
        if (itemName) {
          const item = Array.isArray(items) ? byName(items, itemName) : null;
          slots += item?.bag_slots != null ? Number(item.bag_slots) : 10;
        }
      }
    }
  } catch {
    // Default slots on error.
  }
  return slots;
}

export async function hasBagSpace(username: string, rewards: Array<Pick<QuestReward, "item_name" | "quantity">>): Promise<boolean> {
  if (rewards.length === 0) return true;
  try {
    // What the player holds is the inventory's to say, from the rows it holds.
    const rows = (await inventory.get(username.toLowerCase())) as any[];
    const owned = new Set((rows || []).map((r: any) => String(r.item ?? r.name ?? "").toLowerCase()));
    const items = ((await assetCache.get("items")) || []) as Item[];
    const worn = new Set(items.filter((item) => wearable(item)).map((item) => String(item.name).toLowerCase()));
    const needed = new Set<string>();
    // Worn equipment does not stack: each copy takes a slot of its own, held already or not.
    let copies = 0;
    for (const r of rewards) {
      const name = String(r.item_name).toLowerCase();
      if (worn.has(name)) copies += Math.max(1, Math.trunc(Number(r.quantity) || 1));
      else if (!owned.has(name)) needed.add(name);
    }
    if (needed.size === 0 && copies === 0) return true;
    const maxSlots = await getMaxSlots(username);
    // Every row takes a slot: worn copies are a row each.
    return (rows || []).length + needed.size + copies <= maxSlots;
  } catch {
    return true;
  }
}

export async function grant(
  username: string,
  quest: Quest,
  rewardChoiceIndex?: number,
  batch?: Batch
): Promise<GrantedRewards> {
  const uname = username.toLowerCase();
  const choices = choiceSet(quest);
  const guaranteed = guaranteedRewards(quest);
  const picked = choices.length > 0 ? choices[rewardChoiceIndex as number] : undefined;
  const itemRewards = [...guaranteed, ...(picked ? [picked] : [])];

  // Validate every reward item resolves before mutating anything.
  try {
    const items = ((await assetCache.get("items")) || []) as Item[];
    const names = new Set((items || []).map((i) => String(i.name).toLowerCase()));
    for (const r of itemRewards) {
      if (!names.has(String(r.item_name).toLowerCase())) {
        return { ok: false, error: `Reward item "${r.item_name}" does not exist.`, code: "bad_item" };
      }
      if ((Number(r.quantity) || 0) < 1) {
        return { ok: false, error: "Reward quantity is invalid.", code: "bad_quantity" };
      }
    }
  } catch (error) {
    log.error(`Quest reward item validation failed for ${uname} quest ${quest.id}: ${error}`);
    return { ok: false, error: "Could not validate rewards.", code: "db_error" };
  }

  if (!(await hasBagSpace(username, itemRewards))) {
    return { ok: false, error: "You don't have enough bag space.", code: "bag_full" };
  }

  const give = async (into: Batch) => {
    const granted: Array<{ name: string; quantity: number }> = [];
    let xpResult: XpResult | null = null;
    for (const r of itemRewards) {
      await inventory.add(uname, { name: r.item_name, quantity: r.quantity } as any, into);
      granted.push({ name: r.item_name, quantity: r.quantity });
    }
    if (quest.xp_reward > 0) {
      const result = (await playerSystem.increaseXp(uname, quest.xp_reward, into)) as any;
      if (result && !Array.isArray(result)) {
        xpResult = { xp: result.xp, level: result.level, max_xp: result.max_xp };
      }
    }
    if (quest.copper_reward > 0) {
      await currency.add(uname, { copper: quest.copper_reward, silver: 0, gold: 0 }, into);
    }
    return { granted, xpResult };
  };

  try {
    const { granted, xpResult } = batch ? await give(batch) : await atomically([uname], give);
    return { ok: true, items: granted, xpResult };
  } catch (error) {
    log.error(`Quest reward grant failed for ${uname} quest ${quest.id}: ${error}`);
    return { ok: false, error: "Could not grant rewards.", code: "db_error" };
  }
}

const questRewards = {
  grant,
  validateChoice,
  choiceSet,
  guaranteedRewards,
};

export default questRewards;
