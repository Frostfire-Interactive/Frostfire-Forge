import query from "../controllers/sqldatabase";
import { EFFECT_GROUP_MAX, EFFECT_SECONDS_MAX, effectOf } from "./itemeffects";
import assetCache from "../services/assetCache";
import log from "../modules/logger";
import { refreshAuthItems } from "../socket/authentication_pool";
import { listIcons, listSpriteSheets, type SpriteSheetOption } from "./creatures/editor";
import itemTable, { BUY_PRICE_MARKUP } from "./items";
import { BINDINGS, type Binding } from "./itembinding";

/** The most copper a vendor pays for one item. */
export const SELL_PRICE_MAX = 2147483647;
/** The most health or mana one consumable restores. */
export const RESTORE_MAX = 1_000_000;

export const EDITOR_PERMISSION = "tools.item_editor";
export const EDITOR_WILDCARD = "tools.*";

export const ITEM_TYPES: ItemType[] = ["consumable", "equipment", "material", "quest", "miscellaneous"];
export const ITEM_QUALITIES: ItemQuality[] = ["common", "uncommon", "rare", "epic", "legendary"];
export const ITEM_SLOTS: ItemSlot[] = [
  "helmet", "necklace", "shoulderguards", "cape", "chestplate", "wristguards", "gloves",
  "belt", "pants", "boots", "ring_1", "ring_2", "trinket_1", "trinket_2", "weapon", "off_hand_weapon", "bag",
];

export const DRAWN_SLOTS: Partial<Record<ItemSlot, string>> = {
  helmet: "helmet", shoulderguards: "shoulderguards", necklace: "neck", gloves: "hands",
  chestplate: "chest", boots: "feet", pants: "legs", weapon: "weapon", off_hand_weapon: "off_hand_weapon", belt: "belt", cape: "cape", wristguards: "wristguards",
};

/** Admins and holders of tools.item_editor / tools.* may use the editor. */
export function canUseEditor(player: any): boolean {
  if (!player) return false;
  if (player.isAdmin) return true;
  const permissions: string[] = Array.isArray(player.permissions) ? player.permissions : [];
  return permissions.some((p) => p === EDITOR_PERMISSION || p === EDITOR_WILDCARD || p === "server.*");
}

export interface ItemEditorData {
  types: string[];
  qualities: string[];
  slots: string[];
  /** Icons the asset server has, for the icon picker. */
  icons: SpriteSheetOption[];
  /** Sprite sheets the asset server has, by its slot, for the sheet an equipped item is drawn with. */
  spriteSheets: Record<string, SpriteSheetOption[]>;
  /** Which of those slots each drawn item slot picks its sheet from. */
  drawnSlots: Partial<Record<ItemSlot, string>>;
  itemCount: number;
}

/** What the editor opens with. The items follow, when it asks for them (searchItems). */
export async function buildEditorData(): Promise<ItemEditorData> {
  const items = ((await assetCache.get("items")) || []) as Item[];
  const [icons, spriteSheets] = await Promise.all([listIcons(), listSpriteSheets()]);
  return {
    types: ITEM_TYPES,
    qualities: ITEM_QUALITIES,
    slots: ITEM_SLOTS,
    icons,
    spriteSheets,
    drawnSlots: DRAWN_SLOTS,
    itemCount: items.length,
  };
}

export interface ItemSearchResult {
  query: string;
  items: Item[];
}

/** The items whose name holds `rawQuery`, by name; all of them for an empty one. */
export async function searchItems(rawQuery: unknown): Promise<ItemSearchResult> {
  const query = String(rawQuery ?? "").trim().toLowerCase();
  const all = ((await assetCache.get("items")) || []) as Item[];
  return { query, items: all.filter((i) => i.name.toLowerCase().includes(query)).sort((a, b) => a.name.localeCompare(b.name)) };
}

const num = (v: any): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? Math.trunc(n) : null;
};

/** Shapes editor input into a row, dropping anything the table does not hold. */
export function normalizeItem(input: any): Item {
  const type = ITEM_TYPES.includes(input?.type) ? input.type : "miscellaneous";
  const equipable = !!input?.equipable && type === "equipment";
  const slot = ITEM_SLOTS.includes(input?.equipment_slot) ? (input.equipment_slot as ItemSlot) : null;
  // Only a consumable has a use, and the home item's only use is the way home.
  const consumable = type === "consumable";
  const teleports_home = consumable && !!input?.teleports_home;
  const restores = consumable && !teleports_home;
  const gives = restores && !num(input?.teaches_recipe);
  // Only an item that is drawn when worn has a sheet; none chosen is the sheet named after the item.
  const sheet = String(input?.sprite_sheet ?? "").trim();
  // An item saved before binding existed, marked soulbound, is soulbound.
  const binding = input?.soulbound === true || Number(input?.soulbound) === 1 ? "soulbound" : BINDINGS.includes(input?.binding) ? (input.binding as Binding) : "none";
  return {
    name: String(input?.name ?? "").trim(),
    quality: ITEM_QUALITIES.includes(input?.quality) ? input.quality : "common",
    type,
    description: String(input?.description ?? "").trim(),
    icon: input?.icon ? String(input.icon) : null,
    stat_armor: num(input?.stat_armor),
    stat_damage: num(input?.stat_damage),
    stat_healing: num(input?.stat_healing),
    stat_critical_chance: num(input?.stat_critical_chance),
    stat_critical_damage: num(input?.stat_critical_damage),
    stat_health: num(input?.stat_health),
    stat_mana: num(input?.stat_mana),
    stat_avoidance: num(input?.stat_avoidance),
    stat_resilience: num(input?.stat_resilience),
    level_requirement: num(input?.level_requirement),
    equipable,
    equipment_slot: equipable ? slot : null,
    bag_slots: num(input?.bag_slots),
    // What a vendor pays for one, in copper: one unless the item says otherwise. Nothing (0) is an item vendors do not buy.
    sell_price: num(input?.sell_price) ?? 1,
    buy_price: num(input?.buy_price) ?? (num(input?.sell_price) ?? 1) * BUY_PRICE_MARKUP,
    restore_health: restores ? num(input?.restore_health) ?? 0 : 0,
    restore_mana: restores ? num(input?.restore_mana) ?? 0 : 0,
    no_combat: consumable && !!input?.no_combat,
    teleports_home,
    soulbound: binding === "soulbound",
    binding,
    sellable: !(input?.sellable === false || (input?.sellable !== undefined && input?.sellable !== null && input?.sellable !== "" && Number(input.sellable) === 0)),
    teaches_recipe: consumable && !teleports_home ? num(input?.teaches_recipe) : null,
    // Its stats are given for this long: a recipe item only teaches.
    effect_seconds: gives ? num(input?.effect_seconds) ?? 0 : 0,
    effect_group: gives && (num(input?.effect_seconds) ?? 0) !== 0 && String(input?.effect_group ?? "").trim() ? String(input.effect_group).trim() : null,
    sprite_sheet: equipable && slot && DRAWN_SLOTS[slot] && sheet ? sheet : null,
  };
}

export function validateItem(input: any, existingNames: Set<string>, originalName: string | null, homeItem: string | null = null): string[] {
  const errors: string[] = [];
  const item = normalizeItem(input);

  if (!item.name) errors.push("Name is required.");
  if (item.name.length > 255) errors.push("Name must be 255 characters or fewer.");
  // Names are the primary key, so a new or renamed item cannot take a used one.
  const renamed = originalName !== null && originalName.toLowerCase() !== item.name.toLowerCase();
  if ((originalName === null || renamed) && existingNames.has(item.name.toLowerCase())) {
    errors.push("An item with that name already exists.");
  }
  if (!ITEM_TYPES.includes(item.type)) errors.push("Type is not valid.");
  if (!ITEM_QUALITIES.includes(item.quality)) errors.push("Quality is not valid.");
  if (item.description.length > 255) errors.push("Description must be 255 characters or fewer.");
  if (input?.binding !== undefined && input?.binding !== null && !BINDINGS.includes(input.binding)) errors.push("Binding is not valid.");
  if ((item.sprite_sheet ?? "").length > 255) errors.push("Sprite sheet name must be 255 characters or fewer.");
  if (item.equipable && !item.equipment_slot) errors.push("Equipable items need an equipment slot.");
  if (!!input?.equipable && item.type !== "equipment") errors.push("Only equipment can be equipable.");
  if (item.level_requirement !== null && item.level_requirement < 1) errors.push("Level requirement must be at least 1.");
  if (item.bag_slots !== null && item.bag_slots < 0) errors.push("Bag slots cannot be negative.");
  const price = item.sell_price ?? 1;
  if (price < 0) errors.push("Sell price cannot be negative.");
  // The most its column holds: a little under 214,749 gold.
  if (price > SELL_PRICE_MAX) errors.push("Sell price is too high.");
  const buy = item.buy_price ?? 0;
  if (buy < 0) errors.push("Buy price cannot be negative.");
  if (buy > SELL_PRICE_MAX) errors.push("Buy price is too high.");
  // Bought for less than a vendor pays, it could be bought and sold back for more. A quest item is never bought.
  if (item.type !== "quest" && buy >= 0 && buy < price) errors.push("Buy price cannot be below the sell price.");

  if (item.type === "consumable") {
    const restores = [item.restore_health ?? 0, item.restore_mana ?? 0];
    if (restores.some((amount) => amount < 0)) errors.push("What a consumable restores cannot be negative.");
    if (restores.some((amount) => amount > RESTORE_MAX)) errors.push("What a consumable restores is too high.");
    const seconds = item.effect_seconds ?? 0;
    if (seconds < 0 || seconds > EFFECT_SECONDS_MAX) errors.push(`An effect lasts from 0 to ${EFFECT_SECONDS_MAX} seconds.`);
    else if (seconds > 0 && !effectOf(item)) errors.push("An effect needs at least one stat (the Stats tab).");
    if ((item.effect_group ?? "").length > EFFECT_GROUP_MAX) errors.push(`An effect's group must be ${EFFECT_GROUP_MAX} characters or fewer.`);
    if (!item.teleports_home && !item.teaches_recipe && seconds === 0 && restores.every((amount) => amount === 0)) errors.push("A consumable must restore health or mana, give an effect, or be the home item.");
    // The item being saved is the home item under the name it had before this save.
    const isHomeItem = homeItem !== null && originalName !== null && originalName.toLowerCase() === homeItem.toLowerCase();
    if (item.teleports_home && homeItem !== null && !isHomeItem) errors.push(`${homeItem} is already the home item. Only one item can be.`);
  }
  return errors;
}

const COLUMNS = [
  "name", "quality", "type", "description", "icon", "stat_armor", "stat_damage", "stat_healing",
  "stat_critical_chance", "stat_critical_damage", "stat_health", "stat_mana",
  "stat_avoidance", "stat_resilience", "level_requirement", "equipable", "equipment_slot",
  "sell_price", "buy_price",
  "restore_health", "restore_mana", "no_combat", "teleports_home", "soulbound", "sprite_sheet",
  "binding", "sellable", "teaches_recipe", "effect_seconds", "effect_group",
];

const values = (item: Item) => [
  item.name, item.quality, item.type, item.description, item.icon, item.stat_armor, item.stat_damage, item.stat_healing ?? null,
  item.stat_critical_chance, item.stat_critical_damage, item.stat_health, item.stat_mana,
  item.stat_avoidance, item.stat_resilience ?? null, item.level_requirement, item.equipable ? 1 : 0, item.equipment_slot,
  item.sell_price ?? 1, item.buy_price ?? 0,
  item.restore_health ?? 0, item.restore_mana ?? 0, item.no_combat ? 1 : 0, item.teleports_home ? 1 : 0,
  item.soulbound ? 1 : 0, item.sprite_sheet ?? null,
  item.binding ?? "none", item.sellable === false ? 0 : 1, item.teaches_recipe ?? null, item.effect_seconds ?? 0, item.effect_group ?? null,
];

async function itemsChanged(): Promise<void> {
  try {
    await refreshAuthItems();
  } catch (error) {
    log.error(`Could not hand the changed items to the login workers: ${error}`);
  }
}

async function write(sql: string, params: any[]): Promise<void> {
  try {
    await query(sql, params);
  } catch (error) {
    try {
      await assetCache.set("items", await itemTable.list());
      await itemsChanged();
    } catch (again) {
      log.error(`Could not read the items again after a write that failed: ${again}`);
    }
    throw error;
  }
}

/** Insert or update by name, then put the item into the cache every system reads from. */
export async function saveItem(input: any, originalName: string | null): Promise<Item> {
  const item = normalizeItem(input);
  const existing = originalName ?? item.name;
  const isRow = (i: Item) => i.name.toLowerCase() === existing.toLowerCase();
  // The items held are every row of the table: whether this one is there is read from them.
  const held = ((await assetCache.get("items")) || []) as Item[];

  if (held.some(isRow)) {
    await write(
      `UPDATE items SET ${COLUMNS.map((c) => `${c} = ?`).join(", ")} WHERE name = ?`,
      [...values(item), existing]
    );
  } else {
    await write(
      `INSERT INTO items (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`,
      values(item)
    );
  }

  const items = [...(((await assetCache.get("items")) || []) as Item[])];
  const index = items.findIndex(isRow);
  if (index === -1) items.push(item);
  else items[index] = item;
  await assetCache.set("items", items);
  await itemsChanged();
  return item;
}

export async function deleteItem(name: string): Promise<void> {
  await write("DELETE FROM items WHERE name = ?", [name]);
  const items = [...(((await assetCache.get("items")) || []) as Item[])];
  const index = items.findIndex((i) => i.name.toLowerCase() === name.toLowerCase());
  if (index !== -1) {
    items.splice(index, 1);
    await assetCache.set("items", items);
    await itemsChanged();
  }
}

export type EditorResult =
  | { kind: "data"; data: ItemEditorData }
  | { kind: "search"; data: ItemSearchResult }
  | { kind: "result"; ok: boolean; errors: string[]; name?: string };

/** Dispatch for every ITEM_EDITOR_* packet. The caller checks permission first. */
export async function handleEditorPacket(type: string, data: any): Promise<EditorResult> {
  switch (type) {
    case "ITEM_EDITOR_LIST":
      return { kind: "data", data: await buildEditorData() };

    case "ITEM_EDITOR_SEARCH":
      return { kind: "search", data: await searchItems(data?.query) };

    case "ITEM_EDITOR_SAVE": {
      const items = ((await assetCache.get("items")) || []) as Item[];
      const originalName = data?.originalName ? String(data.originalName) : null;
      const names = new Set(items.map((i) => i.name.toLowerCase()));
      const homeItem = items.find((i) => i.type === "consumable" && !!i.teleports_home)?.name ?? null;
      const errors = validateItem(data, names, originalName, homeItem);
      if (errors.length) return { kind: "result", ok: false, errors };
      const saved = await saveItem(data, originalName);
      return { kind: "result", ok: true, errors: [], name: saved.name };
    }

    case "ITEM_EDITOR_DELETE": {
      const name = String(data?.name ?? "").trim();
      if (!name) return { kind: "result", ok: false, errors: ["Nothing selected."] };
      await deleteItem(name);
      return { kind: "result", ok: true, errors: [], name };
    }

    default:
      return { kind: "result", ok: false, errors: [`Unknown item editor action: ${type}`] };
  }
}
