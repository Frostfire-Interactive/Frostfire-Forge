import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import assetCache from "../services/assetCache";

// The items a WHERE on a name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: string, b: string) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

/** The items held: every row of the table, read at startup and kept in step by each write of it. */
async function held(): Promise<Item[]> {
  return ((await assetCache.get("items")) || []) as Item[];
}

async function write(sql: string, values: any[]): Promise<any> {
  try {
    return await query(sql, values);
  } catch (error) {
    try {
      await assetCache.set("items", await items.list());
    } catch (again) {
      log.error(`Could not read the items again after a write that failed: ${again}`);
    }
    throw error;
  }
}

export async function ensureSoulboundColumn(): Promise<boolean> {
  try {
    await ensureItemColumn("soulbound");
    return true;
  } catch (error) {
    log.warn(`[Items] The soulbound column could not be added to items, so no item is soulbound: ${error}`);
    return false;
  }
}

/** The options of an item: how it binds, whether vendors buy it, the recipe a consumable teaches, and how long its effect lasts. */
export async function ensureItemOptionColumns(): Promise<boolean> {
  try {
    await ensureItemColumn("binding", { mysql: "VARCHAR(16) NOT NULL DEFAULT 'none'", sqlite: "TEXT NOT NULL DEFAULT 'none'" });
    await ensureItemColumn("sellable", { mysql: "INT NOT NULL DEFAULT 1", sqlite: "INTEGER NOT NULL DEFAULT 1" });
    await ensureItemColumn("teaches_recipe", { mysql: "INT DEFAULT NULL", sqlite: "INTEGER DEFAULT NULL" });
    await ensureItemColumn("effect_seconds");
    await ensureItemColumn("effect_group", { mysql: "VARCHAR(64) DEFAULT NULL", sqlite: "TEXT DEFAULT NULL" });
    return true;
  } catch (error) {
    log.warn(`[Items] The option columns could not be added to items, so no item binds when equipped or gives an effect, and every item sells: ${error}`);
    return false;
  }
}

export async function ensureSpriteSheetColumn(): Promise<boolean> {
  try {
    await ensureItemColumn("sprite_sheet", { mysql: "VARCHAR(255) DEFAULT NULL", sqlite: "TEXT DEFAULT NULL" });
    return true;
  } catch (error) {
    log.warn(`[Items] The sprite_sheet column could not be added to items, so each item is drawn with the sheet named after it: ${error}`);
    return false;
  }
}

/** What a newly priced item costs at a vendor, as a multiple of what vendors pay for it: as the NPC editor priced a newly stocked item. */
export const BUY_PRICE_MARKUP = 4;

export async function ensureBuyPriceColumn(): Promise<boolean> {
  try {
    if (await ensureItemColumn("buy_price")) {
      await query(`UPDATE items SET buy_price = sell_price * ${BUY_PRICE_MARKUP}`);
      log.info(`[Items] Added items.buy_price, set at ${BUY_PRICE_MARKUP} times each item's sell price.`);
    }
    return true;
  } catch (error) {
    log.warn(`[Items] The buy_price column could not be added to items, so vendors charge only what their NPC says: ${error}`);
    return false;
  }
}

/** The icon (on the asset server, icons/home_stone.png) the home item is drawn with when it has none of its own. */
export const HOME_ITEM_ICON = "home_stone";

export async function ensureHomeItemIcon(): Promise<void> {
  try {
    await query("UPDATE items SET icon = ? WHERE teleports_home = 1 AND (icon IS NULL OR icon = '')", [HOME_ITEM_ICON]);
  } catch (error) {
    log.warn(`[Items] The home item could not be given the ${HOME_ITEM_ICON} icon: ${error}`);
  }
}

/** Adds a column to items unless it is there: a whole number, 0 by default, unless `type` says otherwise. Whether it was added now. */
async function ensureItemColumn(name: string, type = { mysql: "INT NOT NULL DEFAULT 0", sqlite: "INTEGER NOT NULL DEFAULT 0" }): Promise<boolean> {
  const lite = (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
  const has = async () => {
    if (lite) {
      const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items'`)) as any[];
      return new RegExp(`\\b${name}\\b`).test(String(rows?.[0]?.sql || ""));
    }
    const rows = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'items' AND COLUMN_NAME = ?`,
      [name]
    )) as any[];
    return Number(rows?.[0]?.count) > 0;
  };
  if (await has()) return false;
  try {
    await query(`ALTER TABLE items ADD COLUMN ${name} ${lite ? type.sqlite : type.mysql}`);
    return true;
  } catch (error) {
    // another realm starting at the same moment may have added it first
    if (await has()) return false;
    throw error;
  }
}

const items = {
  async add(item: Item) {
    if (!item?.name || !item?.quality || !item?.description || !item?.type || !item?.level_requirement || !item?.equipable) return;
    // INSERT IGNORE adds nothing when the name is taken: the items held say whether it is.
    const taken = (await held()).some((i) => sameName(i.name, item.name));
    await write(
      "INSERT IGNORE INTO items (name, quality, description, icon, type, stat_armor, stat_damage, stat_healing, stat_critical_chance, stat_critical_damage, stat_health, stat_mana, stat_avoidance, stat_resilience, level_requirement, equipable, equipment_slot) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [item.name, item.quality, item.description, item.icon || null, item.type, item.stat_armor || null, item.stat_damage || null, item.stat_healing || null, item.stat_critical_chance || null, item.stat_critical_damage || null, item.stat_health || null, item.stat_mana || null, item.stat_avoidance || null, item.stat_resilience || null, item.level_requirement || null, item.equipable, item.equipment_slot || null]
    );

    if (!taken) {
      const items = await held();
      items.push(item);
      await assetCache.set("items", items);
    }
  },
  async remove(item: Item) {
    if (!item?.name) return;
    await write("DELETE FROM items WHERE name = ?", [item.name]);

    const items = await held();
    await assetCache.set("items", items.filter((i) => !sameName(i.name, item.name)));
  },
  async list() {
    return await query("SELECT * FROM items");
  },
  /** The items of that name, as the table has them; nothing when there is none. */
  async find(item: Item) {
    if (!item?.name) return;
    const response = (await held()).filter((i) => sameName(i.name, item.name));
    if (response.length === 0) return;
    return response;
  },
  async update(item: Item) {
    if (!item?.name || !item?.quality || !item?.description || !item?.type || !item?.level_requirement || !item?.equipable) return;
    await write(
      "UPDATE items SET quality = ?, description = ?, icon = ?, type = ?, stat_armor = ?, stat_damage = ?, stat_healing = ?, stat_critical_chance = ?, stat_critical_damage = ?, stat_health = ?, stat_mana = ?, stat_avoidance = ?, stat_resilience = ?, level_requirement = ?, equipable = ?, equipment_slot = ? WHERE name = ?",
      [item.quality, item.description, item.icon || null, item.type, item.stat_armor || null, item.stat_damage || null, item.stat_healing || null, item.stat_critical_chance || null, item.stat_critical_damage || null, item.stat_health || null, item.stat_mana || null, item.stat_avoidance || null, item.stat_resilience || null, item.level_requirement || null, item.equipable, item.equipment_slot || null, item.name]
    );
    // The statement changes the rows of that name, but for the name itself, and adds none: so do the items held.
    const items = await held();
    await assetCache.set("items", items.map((i) => (sameName(i.name, item.name) ? { ...item, name: i.name } : i)));
  },
  async equipmentList() {
    const items = await assetCache.get("items") as Item[];
    return items.filter((item) => item.type === "equipment");
  },
  async consumableList() {
    const items = await assetCache.get("items") as Item[];
    return items.filter((item) => item.type === "consumable");
  },
  async materialList() {
    const items = await assetCache.get("items") as Item[];
    return items.filter((item) => item.type === "material");
  },
  async questList() {
    const items = await assetCache.get("items") as Item[];
    return items.filter((item) => item.type === "quest");
  },
  async miscellaneousList() {
    const items = await assetCache.get("items") as Item[];
    return items.filter((item) => item.type === "miscellaneous");
  }
};

export default items;
