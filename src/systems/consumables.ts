import assetCache from "../services/assetCache";
import { atomically, nothingWritten } from "../services/batch";
import log from "../modules/logger";
import bags from "./bags";
import homes, { HOME_CAST_MS } from "./homes";
import inventory from "./inventory";
import itemEffects, { effectOf } from "./itemeffects";
import { cannotLearn, knows, learn, recipeById } from "./crafting";
import { setting } from "./gamesettings/store";

/** How long (ms) after a consumable is used before the player can use another: the consumableWaitSeconds game setting. */
export const consumableCooldownMs = (): number => setting("consumableWaitSeconds") * 1000;

/** What a use answers: what it gave back, that a cast home starts, or why nothing happened. */
export type UseAnswer =
  /** `cooldown`: 0 for an item that gives nothing back. `effect`: it gave its stats for a time. */
  | { ok: true; kind: "restore"; item: string; health: number; stamina: number; cooldown: number; effect?: true }
  | { ok: true; kind: "home"; item: string; cast: number }
  | { ok: true; kind: "learn"; item: string; recipe: string }
  | { ok: false; message: string };

/** What the rules read of a player. A use changes the `stats` it is handed: they are the ones the server holds. */
export interface User {
  id?: unknown;
  username: string;
  isDead?: boolean;
  isGhost?: boolean;
  /** In combat, with a player or a creature: the server raises it for both. */
  combat?: boolean;
  /** Until when (ms, as Date.now counts) the player is stunned. */
  stunnedUntil?: number;
  stats?: { health: number; stamina: number; max_health?: number; max_stamina?: number; total_max_health?: number; total_max_stamina?: number; level?: number };
}

/** What is so around a use that the player does not carry. */
export interface UseState {
  now?: number;
  /** In a trade with a player: what they hold is on offer. */
  trading?: boolean;
}

/** A use that is not made, for a reason the player is told. */
class Refused extends Error {}

const lower = (text: unknown) => String(text ?? "").toLowerCase();
export { BINDINGS, bindingOf, isSellable, type Binding } from "./itembinding";
import { bindingOf } from "./itembinding";

const refuse = (message: string): UseAnswer => ({ ok: false, message });
const amount = (value: unknown) => (Number.isFinite(Number(value)) && Number(value) > 0 ? Math.trunc(Number(value)) : 0);
const definitions = async () => ((await assetCache.get("items")) as Item[]) || [];

/** Whether an item is the home item: the consumable that takes its player home. */
export function teleportsHome(item: Pick<Item, "type" | "teleports_home"> | null | undefined): boolean {
  return !!item && item.type === "consumable" && !!item.teleports_home;
}

/** Whether an item is soulbound: it cannot be traded or mailed. One bound when equipped is not, until it is. */
export function isSoulbound(item: Pick<Item, "soulbound" | "binding"> | null | undefined): boolean {
  return bindingOf(item) === "soulbound";
}


/** Whether an item stays with its player for good: it cannot be deleted, traded or sold. The home item is. */
export function isKept(item: Pick<Item, "type" | "teleports_home"> | null | undefined): boolean {
  return teleportsHome(item);
}

/** What using one of an item gives back. Nothing of either is an item with no use. */
export function restoresOf(item: Pick<Item, "type" | "restore_health" | "restore_stamina"> | null | undefined): { health: number; stamina: number } {
  if (!item || item.type !== "consumable") return { health: 0, stamina: 0 };
  return { health: amount(item.restore_health), stamina: amount(item.restore_stamina) };
}

// When each player can use a consumable again (ms, as Date.now counts).
const readyAt = new Map<string, number>();

/** How long (ms) until `username` can use a consumable again: 0 when they can now. Carried across a handoff (cells phase 6). */
export function readyIn(username: string): number {
  return Math.max(0, (readyAt.get(lower(username)) ?? 0) - Date.now());
}

export function setReadyIn(username: string, ms: number): void {
  const name = lower(username);
  if (!name) return;
  const left = Math.min(Number(ms) || 0, consumableCooldownMs());
  if (left > 0) readyAt.set(name, Date.now() + left);
  else readyAt.delete(name);
}

/** The most of a stat a player can have: what gear adds is counted when the stats say so. */
const most = (total: unknown, base: unknown) => amount(total) || amount(base);

/** A grant that finds the player's lock held is tried up to this many times, this far apart (about 5 s in all). */
export const HOME_GIVE_TRIES = 6;
export const HOME_GIVE_RETRY_MS = 1000;

/** The recipe a recipe item teaches (its id), or null for an item that teaches none. */
export function teachesRecipe(item: Pick<Item, "type" | "teaches_recipe"> | null | undefined): number | null {
  if (!item || item.type !== "consumable") return null;
  const id = Number(item.teaches_recipe);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Uses a recipe item: takes one and notes the recipe as known, in one transaction. No cooldown: nothing is restored. */
async function learnFrom(name: string, item: string, recipeId: number): Promise<UseAnswer> {
  const recipe = await recipeById(recipeId);
  if (!recipe) return refuse("That recipe no longer exists.");
  if (await knows(name, recipe)) return refuse(`You already know ${recipe.name}.`);
  const unskilled = await cannotLearn(name, recipe);
  if (unskilled) return refuse(unskilled);
  try {
    return await atomically([name], async (batch) => {
      if (!(await inventory.heldIn(batch, name, item))) throw new Refused("You do not have that.");
      if (!(await inventory.remove(name, { name: item, quantity: 1 }, batch))) throw new Refused("You do not have that.");
      await learn(batch, name, recipe.id);
      return { ok: true as const, kind: "learn" as const, item, recipe: recipe.name };
    });
  } catch (error) {
    if (error instanceof Refused) return refuse(error.message);
    log.error(`${name} could not learn ${recipe.name}: ${error}`);
    return refuse("That could not be used. Nothing changed.");
  }
}

const consumables = {
  /** How long (ms) until a player can use another consumable. */
  cooldownLeft(username: string, now: number = Date.now()): number {
    return Math.max(0, (readyAt.get(lower(username)) ?? 0) - now);
  },
  /** The home item, when there is one. */
  async homeItem(): Promise<Item | null> {
    return (await definitions()).find((item) => teleportsHome(item)) ?? null;
  },
  async giveHomeItem(username: string, retryMs: number = HOME_GIVE_RETRY_MS): Promise<boolean> {
    const name = lower(username);
    const stone = await consumables.homeItem();
    if (!name || !stone) return false;
    const rows = (await inventory.get(name)) as any[];
    if (rows.some((row) => lower(row.item ?? row.name) === lower(stone.name))) return false;
    if (rows.length >= (await bags.capacity(name))) return false;
    for (let tries = 1; ; tries++) {
      try {
        return await atomically([name], async (batch) => {
          // Asked again where nothing else of the player's changes: two logins at once give one.
          if (await inventory.heldIn(batch, name, stone.name)) return false;
          return !!(await inventory.add(name, { name: stone.name, quantity: 1 }, batch));
        });
      } catch (error) {
        if ((error as Error)?.name === "PlayerLockBusy" && nothingWritten(error) && tries < HOME_GIVE_TRIES) {
          await new Promise((resolve) => setTimeout(resolve, retryMs));
          continue;
        }
        log.error(`${name} could not be given ${stone.name}: ${error}`);
        return false;
      }
    }
  },
  async use(player: User, itemName: unknown, state: UseState = {}): Promise<UseAnswer> {
    const now = state.now ?? Date.now();
    const name = lower(player?.username);
    const stats = player?.stats;
    if (!name || !stats) return refuse("You do not have that.");
    if (player.isDead || player.isGhost || !(stats.health > 0)) return refuse("You cannot use items while dead.");
    if ((player.stunnedUntil ?? 0) > now) return refuse("You cannot do that while stunned.");
    if (state.trading) return refuse("You cannot use items while trading.");

    const definition = typeof itemName === "string" && itemName ? (await definitions()).find((item) => lower(item.name) === lower(itemName)) : undefined;
    const held = definition && ((await inventory.get(name)) as any[]).some((row) => lower(row.item ?? row.name) === lower(definition.name) && Number(row.quantity) > 0);
    if (!definition || !held) return refuse("You do not have that.");
    const item = definition.name;

    const home = teleportsHome(definition);
    const gives = restoresOf(definition);
    const teaches = teachesRecipe(definition);
    const effect = effectOf(definition), restores = gives.health > 0 || gives.stamina > 0;
    if (!home && !teaches && !effect && !restores) return refuse(`${item} cannot be used.`);
    const level = amount(definition.level_requirement);
    if (level > amount(stats.level)) return refuse(`You must be level ${level} to use ${item}.`);
    if (definition.no_combat && player.combat) return refuse(`${item} cannot be used in combat.`);

    if (teaches) return learnFrom(name, item, teaches);

    if (home) {
      if ((await homes.cooldownLeft(name, now)) > 0) return refuse(`${item} is not ready yet.`);
      return { ok: true, kind: "home", item, cast: HOME_CAST_MS };
    }

    // The wait is between items that give health or stamina back: one that only gives an effect has none, and starts none.
    if (restores && consumables.cooldownLeft(name, now) > 0) return refuse("You cannot use another item yet.");
    const mostHealth = most(stats.total_max_health, stats.max_health);
    const mostStamina = most(stats.total_max_stamina, stats.max_stamina);
    const fullHealth = gives.health === 0 || stats.health >= mostHealth;
    const fullStamina = gives.stamina === 0 || stats.stamina >= mostStamina;
    if (!effect && fullHealth && fullStamina) {
      const what = [gives.health > 0 ? "health" : "", gives.stamina > 0 ? "stamina" : ""].filter(Boolean);
      return refuse(`Your ${what.join(" and ")} ${what.length > 1 ? "are" : "is"} already full.`);
    }

    try {
      return await atomically([name], async (batch) => {
        // Asked again where nothing else of the player's changes: of two uses sent together, the second finds the first's cooldown.
        if (restores && consumables.cooldownLeft(name, now) > 0) throw new Refused("You cannot use another item yet.");
        if (!(await inventory.heldIn(batch, name, item))) throw new Refused("You do not have that.");
        if (!(await inventory.remove(name, { name: item, quantity: 1 }, batch))) throw new Refused("You do not have that.");

        if (effect) await itemEffects.give(batch, player, definition, effect, now);

        const cooldown = restores ? consumableCooldownMs() : 0;
        const answer: UseAnswer = { ok: true, kind: "restore", item, health: 0, stamina: 0, cooldown, ...(effect ? { effect: true as const } : {}) };
        // Once the item is taken, and before anything else of the player's is: the stats as they are then.
        batch.kept(() => {
          const health = Math.max(0, Math.min(gives.health, mostHealth - stats.health));
          const stamina = Math.max(0, Math.min(gives.stamina, mostStamina - stats.stamina));
          stats.health = Math.round(stats.health + health);
          stats.stamina = Math.round(stats.stamina + stamina);
          answer.health = health;
          answer.stamina = stamina;
          if (restores) readyAt.set(name, now + cooldown);
        });
        return answer;
      });
    } catch (error) {
      if (error instanceof Refused) return refuse(error.message);
      log.error(`${name} could not use ${item}: ${error}`);
      return refuse("That could not be used. Nothing changed.");
    }
  },
  /** Ends a player's cooldown at once: an admin reset it. */
  clearCooldown(username: string): void {
    readyAt.delete(lower(username));
  },
  /** Forgets every player's cooldown. For tests. */
  reset(): void {
    readyAt.clear();
  },
};

export default consumables;
