// Items that give an effect: a consumable with a time in seconds gives its stats to the player for that long. Effects of
// one group replace each other; those of different groups add up. They are kept in the database with the item that gave
// them, in the same transaction that takes the item, so a logout, a node swap or a restart loses none.
import assetCache from "../services/assetCache";
import { byAnyCase } from "../modules/lookup";
import type { Batch } from "../services/batch";
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { getIconUrl } from "../modules/spriteSheetManager";
import playerCache from "../services/playermanager";
import { needCharacterId } from "./characterids";
import { registerEffectsPayloadProvider } from "./spelleffects";

/** The longest an effect lasts, in seconds: a day. */
export const EFFECT_SECONDS_MAX = 86_400;
/** The longest name of a group, as its column holds. */
export const EFFECT_GROUP_MAX = 64;

/** The stats an effect can change, how each is named, and what is written after its number. */
export const EFFECT_STATS = [
  ["stat_damage", "Damage", ""],
  ["stat_healing", "Healing", ""],
  ["stat_armor", "Armor", "%"],
  ["stat_health", "Health", ""],
  ["stat_mana", "Mana", ""],
  ["stat_critical_chance", "Critical Chance", "%"],
  ["stat_critical_damage", "Critical Damage", "%"],
  ["stat_avoidance", "Avoidance", "%"],
  ["stat_resilience", "Resilience", ""],
] as const;
type EffectStat = (typeof EFFECT_STATS)[number][0];

/** What an item gives for a time. */
export interface ItemEffect {
  group: string;
  seconds: number;
  stats: Partial<Record<EffectStat, number>>;
}

interface ActiveEffect extends ItemEffect {
  item: string;
  icon: string | null;
  expiresAt: number;
}

const lower = (text: unknown) => String(text ?? "").toLowerCase();

/** The effect an item gives, or null for one that gives none. An item that names no group is a group of its own. */
export function effectOf(item: Partial<Item> | null | undefined): ItemEffect | null {
  if (!item || item.type !== "consumable" || item.teleports_home || item.teaches_recipe) return null;
  const seconds = Math.min(EFFECT_SECONDS_MAX, Math.trunc(Number(item.effect_seconds) || 0));
  if (seconds <= 0) return null;
  const stats: ItemEffect["stats"] = {};
  for (const [key] of EFFECT_STATS) {
    const value = Math.trunc(Number(item[key]) || 0);
    if (value !== 0) stats[key] = value;
  }
  if (Object.keys(stats).length === 0) return null;
  return { group: lower(item.effect_group).trim() || lower(item.name).slice(0, EFFECT_GROUP_MAX), seconds, stats };
}

/** An effect's stats in words: "+12 Damage, +3% Critical Chance". */
export const effectWords = (stats: ItemEffect["stats"]): string =>
  EFFECT_STATS.filter(([key]) => stats[key]).map(([key, label, unit]) => `${stats[key]! > 0 ? "+" : ""}${stats[key]}${unit} ${label}`).join(", ");

const active = new Map<string, ActiveEffect[]>();
const timers = new Map<string, ReturnType<typeof setTimeout>>();
const lite = () => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

/** Told a player whose effects changed by themselves (one ran out): their stats are worked out anew. */
let onChange: ((player: any) => unknown) | null = null;
export function setOnItemEffectsChange(fn: (player: any) => unknown): void {
  onChange = fn;
}

const running = (username: unknown, now: number = Date.now()): ActiveEffect[] => (active.get(lower(username)) ?? []).filter((one) => one.expiresAt > now);

/** Holds what a player has now, and looks again when the first of it runs out. */
function hold(player: { id?: unknown; username: string }, effects: ActiveEffect[]): void {
  const name = lower(player.username);
  clearTimeout(timers.get(name));
  timers.delete(name);
  if (effects.length === 0) {
    active.delete(name);
    return;
  }
  active.set(name, effects);
  const timer = setTimeout(() => {
    hold(player, running(name));
    // Gone meanwhile (logged out, or on another node): there is nobody to tell, and a login reads the table.
    const here = playerCache.get(String(player.id));
    if (!here || lower(here.username) !== name) return;
    Promise.resolve(onChange?.(here)).catch((error) => log.error(`${name}'s stats could not be worked out after an effect ran out: ${error}`));
  }, Math.max(1, Math.min(...effects.map((one) => one.expiresAt)) - Date.now()));
  timer.unref?.();
  timers.set(name, timer);
}

/** Makes the table of the effects players have. False when it could not be made: no item gives an effect that lasts a logout. */
export async function ensureItemEffectsSchema(): Promise<boolean> {
  try {
    await query(lite()
      ? "CREATE TABLE IF NOT EXISTS item_effects (character_id INTEGER NOT NULL, effect_group TEXT NOT NULL, item TEXT NOT NULL, expires_at INTEGER NOT NULL, PRIMARY KEY (character_id, effect_group))"
      : `CREATE TABLE IF NOT EXISTS item_effects (character_id INT NOT NULL, effect_group VARCHAR(${EFFECT_GROUP_MAX}) NOT NULL, item VARCHAR(255) NOT NULL, expires_at BIGINT NOT NULL, PRIMARY KEY (character_id, effect_group))`);
    return true;
  } catch (error) {
    log.warn(`[Items] The item_effects table could not be made, so items that give an effect cannot be used: ${error}`);
    return false;
  }
}

const itemEffects = {
  /** Gives a player the effect of an item, in the batch that takes the item. It replaces what they have of its group. */
  async give(batch: Batch, player: { id?: unknown; username: string }, item: Item, effect: ItemEffect, now: number = Date.now()): Promise<void> {
    const expiresAt = now + effect.seconds * 1000;
    const characterId = await needCharacterId(lower(player.username));
    batch.add({ sql: "REPLACE INTO item_effects (character_id, effect_group, item, expires_at) VALUES (?, ?, ?, ?)", values: [characterId, effect.group, item.name, expiresAt] });
    batch.kept(() => hold(player, [
      ...running(player.username, now).filter((one) => one.group !== effect.group),
      { ...effect, item: item.name, icon: item.icon ?? null, expiresAt },
    ]));
  },
  /** Reads what a player still has, as they come into the world. An item changed or deleted since counts as it is now. */
  async load(player: { id?: unknown; username: string }, now: number = Date.now()): Promise<boolean> {
    try {
      const characterId = await needCharacterId(lower(player.username));
      const found = ((await query("SELECT effect_group, item, expires_at FROM item_effects WHERE character_id = ?", [characterId])) as any[]) || [];
      if (found.some((row) => Number(row.expires_at) <= now)) await query("DELETE FROM item_effects WHERE character_id = ? AND expires_at <= ?", [characterId, now]);
      const items = found.length > 0 ? ((await assetCache.get("items")) as Item[]) || [] : [];
      hold(player, found.flatMap((row): ActiveEffect[] => {
        const item = byAnyCase(items, row.item) as Item | undefined, effect = effectOf(item), expiresAt = Number(row.expires_at);
        return item && effect && expiresAt > now ? [{ ...effect, group: String(row.effect_group), item: item.name, icon: item.icon ?? null, expiresAt }] : [];
      }));
    } catch (error) {
      log.error(`The item effects of ${player.username} could not be read: ${error}`);
    }
    return running(player.username).length > 0;
  },
  /** Ends an effect of a player's, by the id the client knows it by; all of them without one. Whether there was any. */
  async end(player: { id?: unknown; username: string }, id?: string): Promise<boolean> {
    const had = running(player.username), left = id === undefined ? [] : had.filter((one) => idOf(one) !== id);
    if (left.length === had.length) return false;
    hold(player, left);
    const gone = had.filter((one) => !left.includes(one));
    try {
      const characterId = await needCharacterId(lower(player.username));
      for (const one of gone) await query("DELETE FROM item_effects WHERE character_id = ? AND effect_group = ? AND expires_at = ?", [characterId, one.group, one.expiresAt]);
    } catch (error) {
      log.error(`The ended item effects of ${player.username} could not be deleted: ${error}`);
    }
    return true;
  },
  /** Adds what a player has now to their stats, which hold their level's and their gear's already. */
  addTo(stats: any, username: string): void {
    for (const { stats: given } of running(username)) {
      for (const [key] of EFFECT_STATS) {
        const value = given[key];
        if (!value) continue;
        if (key === "stat_health") stats.total_max_health = Math.max(1, (stats.total_max_health || 0) + value);
        else if (key === "stat_mana") stats.total_max_mana = Math.max(1, (stats.total_max_mana || 0) + value);
        else stats[key] = Math.max(0, (stats[key] || 0) + value);
      }
    }
  },
  /** Forgets everyone's. For tests. */
  reset(): void {
    for (const timer of timers.values()) clearTimeout(timer);
    timers.clear();
    active.clear();
  },
};

/** The id the client knows an effect by: another item of the same group is another effect. */
const idOf = (effect: Pick<ActiveEffect, "group" | "item">) => `item:${effect.group}:${effect.item}`;

registerEffectsPayloadProvider((player: any) => {
  const now = Date.now();
  return running(player?.username, now).map((one) => ({
    id: idOf(one),
    spell: one.item,
    kind: "item",
    duration: one.seconds,
    remaining: Math.max(0, Math.ceil((one.expiresAt - now) / 1000)),
    description: effectWords(one.stats),
    icon: one.icon ? getIconUrl(one.icon) : null,
  }));
});

export default itemEffects;
