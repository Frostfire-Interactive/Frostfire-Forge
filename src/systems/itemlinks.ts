import { bindingOf, isSellable } from "./itembinding";
/** The most links one chat line carries. */
export const MAX_ITEM_LINKS = 5;

/** The item fields a link carries: what the client's item tooltip shows, and nothing private. */
export const LINK_FIELDS = [
  "name", "quality", "type", "equipment_slot", "level_requirement",
  "stat_damage", "stat_healing", "stat_armor", "stat_health", "stat_mana",
  "stat_critical_chance", "stat_critical_damage", "stat_avoidance", "stat_resilience",
  "description", "soulbound", "no_combat", "sell_price", "icon", "binding", "sellable",
  "restore_health", "restore_mana", "effect_seconds", "effect_group",
] as const;

export interface ItemLink {
  kind: "item";
  name: string;
  quality: string;
  type: string;
  equipment_slot: string | null;
  level_requirement: number | null;
  stat_damage: number | null;
  stat_healing: number | null;
  stat_armor: number | null;
  stat_health: number | null;
  stat_mana: number | null;
  stat_critical_chance: number | null;
  stat_critical_damage: number | null;
  stat_avoidance: number | null;
  stat_resilience: number | null;
  description: string;
  soulbound: boolean;
  binding: "none" | "soulbound" | "equip";
  sellable: boolean;
  no_combat: boolean;
  sell_price: number | null;
  restore_health: number | null;
  restore_mana: number | null;
  effect_seconds: number | null;
  effect_group: string | null;
  icon: string | null;
  iconUrl: string | null;
}

/** An achievement as a link carries it: the exact name, what the achievement is for, and its icon as a url. */
export interface AchievementLink {
  kind: "achievement";
  id: number;
  name: string;
  description: string;
  icon: string | null;
}

/** Either kind of link a chat line carries. */
export type ChatLink = ItemLink | AchievementLink;

/** The achievement fields the link search reads (a definition from the achievements store has them all). */
export interface LinkableAchievement {
  id: number;
  name: string;
  description?: string | null;
  icon?: string | null;
  enabled?: boolean | number;
}

const TOKEN = /\[([^\[\]]+)\]/g;
const OPEN = "";
const CLOSE = "";
const PLACEHOLDER = /(\d+)/g;
const RESERVED = /[]/g;

const key = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

const NAME_MAP_TTL_MS = 30_000;
let nameMap: { map: Map<string, Record<string, any>>; length: number; builtAt: number } | null = null;

/** Forgets the kept name map (tests). */
export function clearItemNameCache(): void {
  nameMap = null;
}

function namesOf(items: Array<Record<string, any>>): Map<string, Record<string, any>> {
  const now = Date.now();
  if (nameMap && nameMap.length === items.length && now - nameMap.builtAt < NAME_MAP_TTL_MS && now >= nameMap.builtAt) return nameMap.map;
  const map = new Map<string, Record<string, any>>();
  for (const item of items) {
    if (!item || typeof item.name !== "string" || !item.name.trim()) continue;
    const k = key(item.name);
    if (!map.has(k)) map.set(k, item);
  }
  nameMap = { map, length: items.length, builtAt: now };
  return map;
}

export function linkOf(item: any, iconUrl: (icon: string | null) => string | null): ItemLink {
  const link: any = { kind: "item" };
  for (const field of LINK_FIELDS) link[field] = item[field] ?? null;
  link.binding = bindingOf(item);
  link.soulbound = link.binding === "soulbound";
  link.sellable = isSellable(item);
  link.no_combat = !!item.no_combat;
  link.description = item.description ?? "";
  link.iconUrl = iconUrl(item.icon ?? null);
  return link;
}

type AchievementSource = LinkableAchievement[] | (() => LinkableAchievement[] | Promise<LinkableAchievement[]>);

function scan(
  text: string,
  items: Array<Record<string, any>>,
  achievements: LinkableAchievement[] | null,
  max: number,
  iconUrl: (icon: string | null) => string | null,
): ChatLink[] | null {
  if (typeof text !== "string" || max <= 0 || !text.includes("[")) return [];
  const hasItems = Array.isArray(items) && items.length > 0;
  const byName = hasItems ? namesOf(items) : null;
  // Built on the first token that is not an item; a line of item links never reads the achievements.
  let achievementsByName: Map<string, LinkableAchievement> | null = null;
  const links: ChatLink[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(TOKEN)) {
    if (links.length >= max) break;
    const k = key(match[1]);
    if (seen.has(k)) continue;
    const item = byName?.get(k);
    if (item) {
      seen.add(k);
      links.push(linkOf(item, iconUrl));
      continue;
    }
    if (achievements === null) return null;
    if (!Array.isArray(achievements) || achievements.length === 0) continue;
    if (!achievementsByName) {
      achievementsByName = new Map();
      for (const def of achievements) {
        if (!def || !def.enabled || typeof def.name !== "string" || !def.name.trim()) continue;
        const name = key(def.name);
        if (!achievementsByName.has(name)) achievementsByName.set(name, def);
      }
    }
    const def = achievementsByName.get(k);
    if (!def) continue;
    seen.add(k);
    links.push({ kind: "achievement", id: Number(def.id), name: def.name, description: def.description ?? "", icon: iconUrl(def.icon ?? null) });
  }
  return links;
}

export async function findChatLinks(
  text: string,
  items: Array<Record<string, any>>,
  achievements: AchievementSource,
  max: number = MAX_ITEM_LINKS,
  iconUrl: (icon: string | null) => string | null = (icon) => icon,
): Promise<ChatLink[]> {
  if (typeof achievements !== "function") return scan(text, items, achievements ?? [], max, iconUrl) ?? [];
  const first = scan(text, items, null, max, iconUrl);
  if (first !== null) return first;
  return scan(text, items, (await achievements()) ?? [], max, iconUrl) ?? [];
}

/** The item links in a chat line (see `findChatLinks`); achievements are not looked at. */
export function findItemLinks(
  text: string,
  items: Array<Record<string, any>>,
  max: number = MAX_ITEM_LINKS,
  iconUrl: (icon: string | null) => string | null = (icon) => icon,
): ItemLink[] {
  return (scan(text, items, [], max, iconUrl) ?? []) as ItemLink[];
}

/** The line with each link token written as `[Exact Name]`, so the client finds every link by its name. */
export function canonicalLinks(text: string, links: Array<{ name: string }>): string {
  if (links.length === 0 || typeof text !== "string") return text;
  const exact = new Map(links.map((link) => [key(link.name), link.name]));
  return text.replace(TOKEN, (token, name: string) => {
    const found = exact.get(key(name));
    return found === undefined ? token : `[${found}]`;
  });
}

export function protectLinks(text: string, links: Array<{ name: string }>): { text: string; held: string[] } {
  const held = links.map((link) => link.name);
  if (typeof text !== "string") return { text, held };
  const clean = text.replace(RESERVED, "");
  if (held.length === 0) return { text: clean, held };
  const numbers = new Map(held.map((name, index) => [key(name), index]));
  return {
    text: clean.replace(TOKEN, (token, name: string) => {
      const index = numbers.get(key(name));
      return index === undefined ? token : `${OPEN}${index}${CLOSE}`;
    }),
    held,
  };
}

export function restoreLinks(text: string, held: string[]): string | null {
  if (typeof text !== "string") return null;
  const found = new Set<number>();
  const restored = text.replace(PLACEHOLDER, (placeholder, digits: string) => {
    const index = Number(digits);
    if (!Number.isInteger(index) || index >= held.length) return placeholder;
    found.add(index);
    return `[${held[index]}]`;
  });
  return found.size === held.length ? restored : null;
}

/** The items by name, looked up once for each list the asset cache holds. */
const byName = new WeakMap<object, Map<string, any>>();
export function itemsByName(items: any[]): Map<string, any> {
  let known = byName.get(items);
  if (!known) byName.set(items, (known = new Map(items.map((item) => [String(item.name).toLowerCase(), item]))));
  return known;
}
