import query, { transaction } from "../controllers/sqldatabase";
import { byAnyCase } from "../modules/lookup";
import assetCache from "../services/assetCache";
import { rowCache, turns } from "../services/datacache";
import type { Batch } from "../services/batch";
import log from "../modules/logger";
import { settledThen } from "../cluster/tradesettle";
import { characterIdOf, needCharacterId } from "./characterids";
import { bindingOf, wearable } from "./itembinding";

async function getItems(): Promise<Item[]> {
  return await assetCache.get("items") as Item[] || [];
}

/** A row of the inventory table. */
interface InventoryRow {
  id: number;
  character_id: number;
  item: string;
  quantity: number;
  equipped: number;
  slot: number | null;
  bag_slot: number | null;
  /** This copy is bound to its owner: it cannot be traded, mailed or auctioned. */
  bound: number;
}

export { wearable };

/** The copies of a worn item in the order they are taken away: unequipped and unbound, then bound, the equipped last. */
const takenFirst = (copies: InventoryRow[]) => [...copies].sort((a, b) =>
  (Number(a.equipped) - Number(b.equipped)) || (Number(a.bound) - Number(b.bound)) || (a.id - b.id));

const INSERT_ONE = "INSERT IGNORE INTO inventory (character_id, item, quantity) VALUES (?, ?, ?)";
const INSERT_BOUND = "INSERT IGNORE INTO inventory (character_id, item, quantity, bound) VALUES (?, ?, ?, 1)";
const DELETE_ROW = "DELETE FROM inventory WHERE id = ? AND character_id = ?";

// Each player's rows, as the table has them: held under the character's name, kept by its id.
const rows = rowCache<InventoryRow[]>("inventory", async (username) => {
  const characterId = await characterIdOf(String(username));
  if (characterId === null) return [];
  return (await query(
    "SELECT id, character_id, item, quantity, equipped, slot, bag_slot, bound FROM inventory WHERE character_id = ?",
    [characterId]
  )) as InventoryRow[] || [];
}, { perPlayer: true });

const oneAtATime = turns();

function change<T>(username: string, work: () => Promise<T>): Promise<T> {
  return oneAtATime(username, async () => {
    try {
      return await work();
    } catch (error) {
      await rows.drop(username);
      throw error;
    }
  });
}

// The rows a WHERE on a name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: string, b: string) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

/** The rows as an UPDATE ... WHERE item = ? leaves them: `fields` on every row of that item. */
const changed = (held: InventoryRow[], item: string, fields: Partial<InventoryRow>) =>
  held.map((row) => (sameName(row.item, item) ? { ...row, ...fields } : row));

/** The rows as a DELETE ... WHERE item = ? leaves them. */
const without = (held: InventoryRow[], item: string) => held.filter((row) => !sameName(row.item, item));

/** The id the database gave the row an INSERT made, when its answer says. */
function insertedId(result: any): number | null {
  const id = Number(result?.lastInsertRowid);
  return Number.isInteger(id) && id > 0 ? id : null;
}

/** Whether an INT column holds `value` as it was given. Any other number the database rounds or clips its own way. */
const storedAsGiven = (value: unknown) => value == null || (Number.isInteger(value) && Math.abs(value as number) <= 2147483647);

async function hold(username: string, next: InventoryRow[], written: unknown[] = []) {
  if (written.every(storedAsGiven)) await rows.set(username, next);
  else await rows.drop(username);
}

/** An UPDATE of one item's rows, then the same `fields` on the rows held. `values` are what its SET is given, in order. */
function update(username: string, item: string, sql: string, values: unknown[], fields: Partial<InventoryRow>) {
  return change(username, async () => {
    const result = await query(sql, [...values, item, await needCharacterId(username)]);
    await hold(username, changed((await rows.get(username)) ?? [], item, fields), values);
    return result;
  });
}

/** An UPDATE of one row (`id`), then the same `fields` on that row held. */
function updateRow(username: string, id: number, sql: string, values: unknown[], fields: Partial<InventoryRow>) {
  return change(username, async () => {
    const result = await query(sql, [...values, id, await needCharacterId(username)]);
    await hold(username, ((await rows.get(username)) ?? []).map((row) => (row.id === id ? { ...row, ...fields } : row)), values);
    return result;
  });
}

/**
 * The copy of a worn item an action is on: the row named (when it is one of that item's), else the first that fits
 * (`fits`, in row order). Null for an item that stacks, which is acted on by its name.
 */
async function copyOf(username: string, item: string, rowId: number | undefined, fits: (row: InventoryRow) => boolean): Promise<InventoryRow | null> {
  const definition = byAnyCase(await getItems(), item) as Item | undefined;
  if (!wearable(definition)) return null;
  const copies = ((await rows.get(username)) ?? []).filter((row) => sameName(row.item, item)).sort((a, b) => a.id - b.id);
  const named = rowId !== undefined ? copies.find((row) => row.id === Number(rowId)) : undefined;
  return named ?? copies.find(fits) ?? copies[0] ?? null;
}

/** What a batch has pending for a player: their rows as its statements so far leave them. */
interface Pending {
  held: InventoryRow[];
  /** The numbers its statements write, for `hold`. */
  written: unknown[];
  /** An INSERT of the batch was answered without an id: the rows cannot be worked out here. */
  unknown: boolean;
}

async function pendingIn(batch: Batch, username: string): Promise<Pending> {
  await batch.hold(oneAtATime, username);
  // Read once the player is settled: a trade lost across a border may still be swapped on its host (cluster/tradesettle.ts).
  return batch.pending(rows, username, () => settledThen(username, async () => {
    const state: Pending = { held: (await rows.get(username)) ?? [], written: [], unknown: false };
    batch.kept(() => (state.unknown ? rows.drop(username) : hold(username, state.held, state.written)));
    batch.undone(() => rows.drop(username));
    return state;
  }));
}

/** Collect objectives treat the inventory as the source of truth: the total now held of `item` is theirs to count. */
async function syncCollected(name: string, item: string) {
  try {
    const { sync: syncObjective, reportProgress } = await import("./quests/objectives");
    const stacks = await inventory.find(name, { name: item, quantity: 0 });
    const total = stacks?.reduce((sum, r) => sum + (Number(r.quantity) || 0), 0) ?? 0;
    await reportProgress(name, await syncObjective(name, "collect", item, total));
  } catch {
    // Quest sync is best-effort on the inventory path.
  }
}

const inventory = {
  async find(name: string, item: InventoryItem) {
    if (!name || !item.name) return;
    return ((await rows.get(name)) ?? []).filter((row) => sameName(row.item, item.name));
  },
  /**
   * How many of an item a batch's player holds, whether any is equipped, and for worn equipment how many copies can be
   * given away (`giveable`: neither equipped nor bound).
   */
  async heldIn(batch: Batch, name: string, item: string): Promise<{ quantity: number; equipped: boolean; giveable?: number; unequipped?: number } | null> {
    const copies = (await pendingIn(batch, name)).held.filter((held) => sameName(held.item, item));
    if (copies.length === 0) return null;
    const held = { quantity: copies.reduce((sum, row) => sum + Number(row.quantity), 0), equipped: copies.some((row) => Number(row.equipped) === 1) };
    const definition = byAnyCase(await getItems(), item) as Item | undefined;
    if (!wearable(definition)) return held;
    const unequipped = copies.filter((row) => Number(row.equipped) !== 1);
    return { ...held, giveable: unequipped.filter((row) => Number(row.bound) !== 1).length, unequipped: unequipped.length };
  },
  async add(name: string, item: InventoryItem, batch?: Batch) {
    if (!name || !item?.quantity || !item?.name) return;
    if (Number(item.quantity) <= 0) return;
    const items = await getItems();
    const matchedItem = byAnyCase(items, item.name) as Item | undefined;
    if (!matchedItem) return;
    const resolvedName = matchedItem.name;

    if (wearable(matchedItem)) return addCopies(name, resolvedName, Math.trunc(Number(item.quantity)), bindingOf(matchedItem) === "soulbound", batch);

    if (batch) {
      const state = await pendingIn(batch, name);
      const characterId = await needCharacterId(name);
      const stack = state.held.filter((row) => sameName(row.item, resolvedName));
      if (stack.length === 0) {
        const quantity = Number(item.quantity);
        state.held = [...state.held, { id: 0, character_id: characterId, item: resolvedName, quantity, equipped: 0, slot: null, bag_slot: null, bound: 0 }];
        state.written.push(quantity);
        batch.add({
          sql: "INSERT IGNORE INTO inventory (character_id, item, quantity) VALUES (?, ?, ?)",
          values: [characterId, resolvedName, quantity],
          mustChange: true,
        }, (result) => {
          const id = insertedId(result);
          if (id === null) state.unknown = true;
          else state.held = changed(state.held, resolvedName, { id });
        });
      } else {
        const quantity = Number(stack[0].quantity) + Number(item.quantity);
        state.held = changed(state.held, resolvedName, { quantity });
        state.written.push(quantity);
        batch.add({
          sql: "UPDATE inventory SET quantity = ? WHERE item = ? AND character_id = ?",
          values: [quantity.toString(), resolvedName, characterId],
          mustChange: true,
        });
      }
      // Once the batch has ended: the count is the quest system's to write, in a turn of its own.
      batch.after(() => syncCollected(name, resolvedName));
      return true;
    }

    // The count written is worked out from the rows held: read once the player is settled (cluster/tradesettle.ts).
    const result = await change(name, () => settledThen(name, async () => {
      const characterId = await needCharacterId(name);
      const held = (await rows.get(name)) ?? [];
      const response = held.filter((row) => sameName(row.item, resolvedName));

      if (response.length === 0) {
        const quantity = Number(item.quantity);
        const result = await query(
          "INSERT IGNORE INTO inventory (character_id, item, quantity) VALUES (?, ?, ?)",
          [characterId, resolvedName, quantity]
        );
        const id = insertedId(result);
        if (id === null) await rows.drop(name);
        else await hold(name, [...held, { id, character_id: characterId, item: resolvedName, quantity, equipped: 0, slot: null, bag_slot: null, bound: 0 }], [quantity]);
        return result;
      }

      const quantity = Number(response[0].quantity) + Number(item.quantity);
      const result = await query(
        "UPDATE inventory SET quantity = ? WHERE item = ? AND character_id = ?",
        [
          quantity.toString(),
          resolvedName,
          characterId,
        ]
      );
      await hold(name, changed(held, resolvedName, { quantity }), [quantity]);
      return result;
    }));
    // Sync the new total so picking up quest items credits immediately.
    await syncCollected(name, resolvedName);
    return result;
  },
  /**
   * Marks an item equipped or not. Worn equipment is a row per copy: the copy `rowId` names, else the first not equipped
   * (equipping) or equipped (unequipping). Equipping a copy of an item that binds when equipped binds it.
   */
  async setEquipped(name: string, item: string, equipped: boolean, targetSlot?: number, targetBagSlot?: number, rowId?: number) {
    if (!name || !item || typeof equipped !== "boolean") return;
    const copy = await copyOf(name, item, rowId, (row) => (Number(row.equipped) === 1) !== equipped);
    if (copy) {
      if (equipped) {
        const definition = byAnyCase(await getItems(), item) as Item | undefined;
        const binds = bindingOf(definition) === "equip";
        return await updateRow(name, copy.id,
          binds ? "UPDATE inventory SET equipped = 1, bound = 1 WHERE id = ? AND character_id = ?" : "UPDATE inventory SET equipped = 1 WHERE id = ? AND character_id = ?",
          [], binds ? { equipped: 1, bound: 1 } : { equipped: 1 });
      }
      return await updateRow(name, copy.id,
        "UPDATE inventory SET equipped = 0, slot = ?, bag_slot = ? WHERE id = ? AND character_id = ?",
        [targetSlot ?? null, targetBagSlot ?? null], { equipped: 0, slot: targetSlot ?? null, bag_slot: targetBagSlot ?? null });
    }
    if (equipped) {
      return await update(name, item,
        "UPDATE inventory SET equipped = 1 WHERE item = ? AND character_id = ?",
        [], { equipped: 1 }
      );
    } else {
      return await update(name, item,
        "UPDATE inventory SET equipped = 0, slot = ?, bag_slot = ? WHERE item = ? AND character_id = ?",
        [targetSlot ?? null, targetBagSlot ?? null], { equipped: 0, slot: targetSlot ?? null, bag_slot: targetBagSlot ?? null }
      );
    }
  },
  async setUnequippedSlot(name: string, item: string, slot: number | null, bagSlot: number | null, rowId?: number) {
    if (!name || !item) return;
    const copy = await copyOf(name, item, rowId, (row) => Number(row.equipped) !== 1 && row.slot == null);
    if (copy) {
      return await updateRow(name, copy.id,
        "UPDATE inventory SET equipped = 0, slot = ?, bag_slot = ? WHERE id = ? AND character_id = ?",
        [slot, bagSlot ?? null], { equipped: 0, slot: slot ?? null, bag_slot: bagSlot ?? null });
    }
    return await update(name, item,
      "UPDATE inventory SET equipped = 0, slot = ?, bag_slot = ? WHERE item = ? AND character_id = ?",
      [slot, bagSlot ?? null], { equipped: 0, slot: slot ?? null, bag_slot: bagSlot ?? null }
    );
  },
  /** The item takes up no slot of the grid any more (every one of it is in use as a bag). */
  async clearSlot(name: string, item: string) {
    if (!name || !item) return;
    return await update(name, item,
      "UPDATE inventory SET slot = NULL, bag_slot = NULL WHERE item = ? AND character_id = ?",
      [], { slot: null, bag_slot: null }
    );
  },
  /** Each item's place in the bags: by its row (`id`) when given, as each copy of worn equipment has its own. */
  async saveSlots(username: string, slots: Array<{ item: string; slot: number; bag_slot: number; id?: number }>) {
    if (!username) return;
    await change(username, async () => {
      const characterId = await needCharacterId(username);
      let held = (await rows.get(username)) ?? [];
      const written: unknown[] = [];
      const byRow = (s: { id?: number }) => Number.isInteger(s.id) && held.some((row) => row.id === s.id);
      await transaction(slots.map((s) => (byRow(s)
        ? { sql: "UPDATE inventory SET slot = ?, bag_slot = ? WHERE id = ? AND character_id = ?", values: [s.slot, s.bag_slot ?? null, s.id, characterId] }
        : { sql: "UPDATE inventory SET slot = ?, bag_slot = ? WHERE item = ? AND character_id = ?", values: [s.slot, s.bag_slot ?? null, s.item, characterId] })));
      for (const s of slots) {
        held = byRow(s)
          ? held.map((row) => (row.id === s.id ? { ...row, slot: s.slot ?? null, bag_slot: s.bag_slot ?? null } : row))
          : changed(held, s.item, { slot: s.slot ?? null, bag_slot: s.bag_slot ?? null });
        written.push(s.slot, s.bag_slot);
      }
      if (written.length > 0) await hold(username, held, written);
    });
  },
  /** With a `batch`: as `add` is. Undefined when the player holds none of the item, and nothing is added then. */
  async remove(name: string, item: InventoryItem, batch?: Batch) {
    if (!name || !item?.quantity || !item?.name) return;
    if (Number(item.quantity) <= 0) return;
    const items = await getItems();
    const matchedItem = byAnyCase(items, item.name) as Item | undefined;
    if (!matchedItem) return;
    const resolvedName = matchedItem.name;

    if (wearable(matchedItem)) return removeCopies(name, resolvedName, Math.trunc(Number(item.quantity)), batch);

    if (batch) {
      const state = await pendingIn(batch, name);
      const stack = state.held.filter((row) => sameName(row.item, resolvedName));
      if (stack.length === 0) return;
      const characterId = await needCharacterId(name);
      if (Number(item.quantity) >= Number(stack[0].quantity)) {
        state.held = without(state.held, resolvedName);
        batch.add({ sql: "DELETE FROM inventory WHERE item = ? AND character_id = ?", values: [resolvedName, characterId], mustChange: true });
      } else {
        const quantity = Number(stack[0].quantity) - Number(item.quantity);
        state.held = changed(state.held, resolvedName, { quantity });
        state.written.push(quantity);
        batch.add({
          sql: "UPDATE inventory SET quantity = ? WHERE item = ? AND character_id = ?",
          values: [quantity.toString(), resolvedName, characterId],
          mustChange: true,
        });
      }
      // Giving away or using a quest item walks progress back down.
      batch.after(() => syncCollected(name, resolvedName));
      return true;
    }

    // As in add: read once the player is settled.
    const removed = await change(name, () => settledThen(name, async () => {
      const held = (await rows.get(name)) ?? [];
      const response = held.filter((row) => sameName(row.item, resolvedName));
      if (response.length === 0) return null;
      const characterId = await needCharacterId(name);

      if (Number(item.quantity) >= Number(response[0].quantity)) {
        const result = await query(
          "DELETE FROM inventory WHERE item = ? AND character_id = ?",
          [resolvedName, characterId]
        );
        await rows.set(name, without(held, resolvedName));
        return { result };
      }

      const quantity = Number(response[0].quantity) - Number(item.quantity);
      const result = await query(
        "UPDATE inventory SET quantity = ? WHERE item = ? AND character_id = ?",
        [
          quantity.toString(),
          resolvedName,
          characterId,
        ]
      );
      await hold(name, changed(held, resolvedName, { quantity }), [quantity]);
      return { result };
    }));
    if (!removed) return;
    // Dropping or using a quest item walks progress back down.
    await syncCollected(name, resolvedName);
    return removed.result;
  },
  /** Deletes an item: for worn equipment one copy, the row `rowId` names (else the first `takenFirst` gives). */
  async delete(name: string, item: InventoryItem, rowId?: number) {
    if (!name || !item.name) return;
    const definition = byAnyCase(await getItems(), item.name) as Item | undefined;
    if (wearable(definition)) {
      return await change(name, () => settledThen(name, async () => {
        const held = (await rows.get(name)) ?? [];
        const copies = held.filter((row) => sameName(row.item, item.name));
        const copy = (rowId !== undefined ? copies.find((row) => row.id === Number(rowId)) : undefined) ?? takenFirst(copies)[0];
        if (!copy) return;
        const result = await query(DELETE_ROW, [copy.id, await needCharacterId(name)]);
        await rows.set(name, held.filter((row) => row.id !== copy.id));
        return result;
      }));
    }
    return await change(name, () => settledThen(name, async () => {
      const result = await query(
        "DELETE FROM inventory WHERE item = ? AND character_id = ?",
        [item.name, await needCharacterId(name)]
      );
      await rows.set(name, without((await rows.get(name)) ?? [], item.name));
      return result;
    }));
  },
  async get(name: string) {
    if (!name) return [];

    const _items = ((await rows.get(name)) ?? []).map(({ id, item, quantity, equipped, slot, bag_slot, bound }) => ({ id, item, quantity, equipped, slot, bag_slot, bound: Number(bound) === 1 ? 1 : 0 })) as any[];

    if (!_items || _items.length === 0) return [];

    const items = await getItems();
    const itemsByName = new Map(items.map((i: any) => [i.name, i]));

    const details = await Promise.all(
      _items.map(async (item: any) => {

        const itemDetails = itemsByName.get(item.item);
        if (itemDetails) {
          return {
            ...itemDetails,
            ...item,
          };
        } else {

          log.error(`Item details not found for: ${item.item}`);
          return {
            ...item,
            name: item.item,
            quality: "unknown",
            description: "unknown",
            icon: null,
          };
        }

      })
    );
    return details;
  }
};

/** Adds `count` copies of a worn item, a row each (bound as they are had when the item is soulbound). */
async function addCopies(name: string, item: string, count: number, bound: boolean, batch?: Batch) {
  if (count <= 0) return;
  const sql = bound ? INSERT_BOUND : INSERT_ONE;
  if (batch) {
    const state = await pendingIn(batch, name);
    const characterId = await needCharacterId(name);
    for (let i = 0; i < count; i++) {
      // (an id of its own until the database gives it one: the copies are told apart by it)
      const placeholder = -(state.held.length + 1 + i);
      state.held = [...state.held, { id: placeholder, character_id: characterId, item, quantity: 1, equipped: 0, slot: null, bag_slot: null, bound: bound ? 1 : 0 }];
      batch.add({ sql, values: [characterId, item, 1], mustChange: true }, (result) => {
        const id = insertedId(result);
        if (id === null) state.unknown = true;
        else state.held = state.held.map((row) => (row.id === placeholder ? { ...row, id } : row));
      });
    }
    batch.after(() => syncCollected(name, item));
    return true;
  }
  const result = await change(name, () => settledThen(name, async () => {
    const characterId = await needCharacterId(name);
    let held = (await rows.get(name)) ?? [];
    let last: any;
    for (let i = 0; i < count; i++) {
      last = await query(sql, [characterId, item, 1]);
      const id = insertedId(last);
      if (id === null) {
        await rows.drop(name);
        return last;
      }
      held = [...held, { id, character_id: characterId, item, quantity: 1, equipped: 0, slot: null, bag_slot: null, bound: bound ? 1 : 0 }];
    }
    await hold(name, held);
    return last;
  }));
  await syncCollected(name, item);
  return result;
}

/** Takes away up to `count` copies of a worn item, in the order `takenFirst` gives. Undefined when none is held. */
async function removeCopies(name: string, item: string, count: number, batch?: Batch) {
  if (count <= 0) return;
  if (batch) {
    const state = await pendingIn(batch, name);
    // (a copy added in this batch has no id yet, so cannot be named: it is not taken)
    const taken = takenFirst(state.held.filter((row) => sameName(row.item, item) && row.id > 0)).slice(0, count);
    if (taken.length === 0) return;
    const characterId = await needCharacterId(name);
    const gone = new Set(taken.map((row) => row.id));
    state.held = state.held.filter((row) => !gone.has(row.id));
    for (const row of taken) batch.add({ sql: DELETE_ROW, values: [row.id, characterId], mustChange: true });
    batch.after(() => syncCollected(name, item));
    return true;
  }
  const removed = await change(name, () => settledThen(name, async () => {
    const held = (await rows.get(name)) ?? [];
    const taken = takenFirst(held.filter((row) => sameName(row.item, item))).slice(0, count);
    if (taken.length === 0) return null;
    const characterId = await needCharacterId(name);
    const result = await transaction(taken.map((row) => ({ sql: DELETE_ROW, values: [row.id, characterId] })));
    const gone = new Set(taken.map((row) => row.id));
    await rows.set(name, held.filter((row) => !gone.has(row.id)));
    return { result };
  }));
  if (!removed) return;
  await syncCollected(name, item);
  return removed.result;
}

/** Adds the inventory's bound column (a copy bound to its owner) to a table made before it. */
export async function ensureInventoryBoundColumn(): Promise<boolean> {
  const lite = (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
  const has = async () => {
    if (lite) {
      const found = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'inventory'`)) as any[];
      return /\bbound\b/.test(String(found?.[0]?.sql || ""));
    }
    const found = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'inventory' AND COLUMN_NAME = 'bound'`
    )) as any[];
    return Number(found?.[0]?.count) > 0;
  };
  try {
    if (await has()) return true;
    try {
      await query(`ALTER TABLE inventory ADD COLUMN bound ${lite ? "INTEGER" : "INT"} NOT NULL DEFAULT 0`);
    } catch (error) {
      // another realm starting at the same moment may have added it first
      if (!(await has())) throw error;
    }
    return true;
  } catch (error) {
    log.error(`[Inventory] The bound column could not be added to the inventory: ${error}`);
    return false;
  }
}

/**
 * Splits the stacks of worn equipment made before it stopped stacking into a row per copy, a character at a time. The
 * equipped flag and the slot stay on the first row; the others are placed in free slots by the client. Returns how many
 * stacks were split: none on a second run.
 */
export async function splitEquipmentStacks(): Promise<number> {
  const worn = new Set((await getItems()).filter(wearable).map((item) => item.name.toLowerCase()));
  if (worn.size === 0) return 0;
  const stacks = ((await query(
    "SELECT id, character_id, item, quantity, bound FROM inventory WHERE quantity > 1"
  )) as Array<Pick<InventoryRow, "id" | "character_id" | "item" | "quantity" | "bound">>) || [];
  let split = 0;
  for (const stack of stacks) {
    if (!worn.has(String(stack.item).toLowerCase())) continue;
    const extra = Number(stack.quantity) - 1;
    try {
      await transaction([
        { sql: "UPDATE inventory SET quantity = 1 WHERE id = ? AND quantity = ?", values: [stack.id, Number(stack.quantity)], mustChange: true },
        ...Array.from({ length: extra }, () => ({
          sql: Number(stack.bound) === 1 ? INSERT_BOUND : INSERT_ONE,
          values: [stack.character_id, stack.item, 1],
        })),
      ]);
      split++;
    } catch (error) {
      log.error(`[Inventory] A stack of ${stack.quantity} ${stack.item} could not be split into a row per copy: ${error}`);
    }
  }
  if (split > 0) log.info(`[Inventory] Split ${split} stacks of equipment into a row per copy`);
  return split;
}

export default inventory;
