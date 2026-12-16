import { getIconUrl } from "../modules/spriteSheetManager";
import inventory from "./inventory";
import { atomically } from "../services/batch";
import lootTable from "./lootTable";
import log from "../modules/logger";
import { nextEntityId } from "../cluster/entityids";
import { RemoteObjects } from "../cluster/mirrors";
import { fitsInRoom, type BagRoom } from "../cluster/remoteitems";

/** Cluster mode: a chest as it travels with its block, each player's roll and the indices they took of it. */
export interface MovedChest {
  id: string;
  map: string;
  x: number;
  y: number;
  lootTableId?: number | null;
  inlineLootTable?: LootTableEntry[] | null;
  iconUrl: string;
  createdBy: string;
  playerLoot: Array<[string, { rolled: any[]; taken: number[] }]>;
  resetMs: number | null;
  resetAt: number | null;
  placed: string | null;
}

export interface PlacedChest { name: string; resetMs: number | null; resetAt: number | null }

const CHEST_RANGE = 120;
const chests = new Map<string, any>();
// Cluster mode: chests another node owns near the border, shown here and never opened here (open and take look only at `chests`).
const remoteChests = new RemoteObjects<any>();
const movedAway = new WeakSet<object>();
function nextId() { return `chest_${nextEntityId()}`; }


async function give(chest: any, pd: any, playerName: string, items: any[], write = true): Promise<boolean> {
  for (const i of items) pd.taken.add(i.index);
  // A player of a neighbouring node (CHEST_TAKE): the items are only marked taken; their node writes them.
  if (!write) return true;
  try {
    await atomically([playerName], async (batch) => {
      for (const i of items) await inventory.add(playerName, { name: i.itemName, quantity: i.quantity }, batch);
    });
    return true;
  } catch (error) {
    for (const i of items) pd.taken.delete(i.index);
    log.error(`Chest loot could not be given to ${playerName}: ${error}`);
    if (movedAway.has(chest)) {
      log.error(`Chest ${chest.id} moved with its block while ${playerName} took from it: lost ${items.map((i) => `${i.itemName} x${i.quantity}`).join(", ")}`);
    }
    return false;
  }
}

export const lootChest = {
  spawn(map: string, x: number, y: number, lootTableId?: number, inlineEntries?: LootTableEntry[], createdBy = "system", placed?: PlacedChest): string {
    const id = nextId();
    chests.set(id, {
      id, map, x, y, lootTableId, inlineLootTable: inlineEntries, iconUrl: getIconUrl("loot_chest") || "", createdBy, playerLoot: new Map(),
      resetMs: placed?.resetMs ?? null, resetAt: placed?.resetAt ?? null, placed: placed?.name ?? null,
    });
    log.info(`Loot chest ${id} spawned on ${map} at (${x}, ${y})`);
    return id;
  },
  despawn(id: string) { const c = chests.get(id); if (c) { c.playerLoot.clear(); chests.delete(id); return true; } return false; },
  /** Forgets every player's roll, so the chest can be opened afresh. */
  reset(id: string): boolean { const c = chests.get(id); if (!c) return false; c.playerLoot.clear(); return true; },
  async open(chestId: string, playerId: string) {
    const chest = chests.get(chestId); if (!chest) return null;
    let pd = chest.playerLoot.get(playerId); let first = false;
    if (!pd) { first = true; const rolled = await lootTable.roll(chest.lootTableId, chest.inlineLootTable); pd = { rolled, taken: new Set() }; chest.playerLoot.set(playerId, pd); }
    const remaining = pd.rolled.filter((i: any) => !pd.taken.has(i.index));
    return { items: remaining, firstOpen: first };
  },
  /**
   * Takes the items at `indices` that fit in `room`, the taker's bags; `perCopy` names the items that take a slot a copy
   * (worn equipment). `full` when some did not fit and stay in the chest.
   */
  async takeItems(chestId: string, playerId: string, playerName: string, indices: number[], room: BagRoom, write = true, perCopy: (name: string) => boolean = () => false) {
    const chest = chests.get(chestId); if (!chest) return null;
    const pd = chest.playerLoot.get(playerId); if (!pd) return null;
    // A set, so a long list of indices costs one look-up per item, not one scan of the list.
    const asked = new Set(indices);
    const wanted = pd.rolled.filter((i: any) => asked.has(i.index) && !pd.taken.has(i.index));
    // Nothing is awaited before give marks them taken: a second take meanwhile finds them gone.
    const taken = fitsInRoom(room, wanted, perCopy);
    if (!(await give(chest, pd, playerName, taken, write))) return null;
    const remaining = pd.rolled.filter((i: any) => !pd.taken.has(i.index));
    return { taken, remaining, allTaken: remaining.length === 0, full: taken.length < wanted.length };
  },
  /** Takes every item left that fits in `room`, the taker's bags, as takeItems. */
  async takeAllItems(chestId: string, playerId: string, playerName: string, room: BagRoom, write = true, perCopy: (name: string) => boolean = () => false) {
    const chest = chests.get(chestId); if (!chest) return null;
    const pd = chest.playerLoot.get(playerId); if (!pd) return null;
    const wanted = pd.rolled.filter((i: any) => !pd.taken.has(i.index));
    const taken = fitsInRoom(room, wanted, perCopy);
    if (!(await give(chest, pd, playerName, taken, write))) return null;
    const remaining = pd.rolled.filter((i: any) => !pd.taken.has(i.index));
    return { taken, remaining, allTaken: remaining.length === 0, full: taken.length < wanted.length };
  },
  getOnMap(mapName: string) { return [...chests.values()].filter(c => c.map === mapName).concat(remoteChests.onMap(mapName, (c) => c.map)); },
  getChest(id: string) { return chests.get(id); },
  /** The chests this node owns. */
  all(): IterableIterator<any> { return chests.values(); },
  addRemote(chest: { id: string; map: string; x: number; y: number; iconUrl: string }) { remoteChests.set(chest); },
  removeRemote(id: string) { return remoteChests.delete(id) ?? null; },
  takeOwn(id: string): MovedChest | null {
    const c = chests.get(id);
    if (!c) return null;
    chests.delete(id);
    movedAway.add(c);
    return {
      id: c.id, map: c.map, x: c.x, y: c.y, lootTableId: c.lootTableId ?? null, inlineLootTable: c.inlineLootTable ?? null,
      iconUrl: c.iconUrl, createdBy: c.createdBy, resetMs: c.resetMs ?? null, resetAt: c.resetAt ?? null, placed: c.placed ?? null,
      playerLoot: [...c.playerLoot].map(([playerId, pd]: [string, any]) => [playerId, { rolled: pd.rolled, taken: [...pd.taken] }]),
    };
  },
  /** Cluster mode: a chest of a block that moved here (or back). As loot.adoptOwn: "mirror", "new", or null when this node has that id. */
  adoptOwn(m: MovedChest): "mirror" | "new" | null {
    if (chests.has(m.id)) return null;
    const known = remoteChests.delete(m.id) !== undefined;
    chests.set(m.id, {
      id: m.id, map: m.map, x: m.x, y: m.y, lootTableId: m.lootTableId ?? undefined, inlineLootTable: m.inlineLootTable ?? undefined,
      iconUrl: m.iconUrl, createdBy: m.createdBy, resetMs: m.resetMs ?? null, resetAt: m.resetAt ?? null, placed: m.placed ?? null,
      playerLoot: new Map(m.playerLoot.map(([playerId, pd]) => [playerId, { rolled: pd.rolled, taken: new Set(pd.taken) }])),
    });
    return known ? "mirror" : "new";
  },
  dist(chestId: string, px: number, py: number) { const c = chests.get(chestId); return c ? Math.sqrt((c.x - px) ** 2 + (c.y - py) ** 2) : Infinity; },
  isWithinRange(chestId: string, px: number, py: number) { return this.dist(chestId, px, py) <= CHEST_RANGE; },
};
export default lootChest;
