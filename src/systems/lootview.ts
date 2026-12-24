import assetCache from "../services/assetCache";
import { getIconUrl } from "../modules/spriteSheetManager";
import { packetManager } from "../socket/packet_manager";

/** What a loot window lists, each with its item's details (slot, stats, description, price), so its tooltip shows an item the player does not hold as the bags would. One whose item is not found is sent as it is. */
export async function withLootDetails<T extends { itemName: string }>(loot: T[]): Promise<Array<T & { item?: Item }>> {
  if (loot.length === 0) return loot;
  const items = ((await assetCache.get("items")) as Item[] | null) || [];
  const byName = new Map(items.map((item) => [String(item.name).toLowerCase(), item]));
  return loot.map((entry) => {
    const item = byName.get(String(entry.itemName).toLowerCase());
    return item ? { ...entry, item } : entry;
  });
}

/** The packets that tell a player of items that came into their bags, for the client's loot list: each with its quality and icon. */
export async function itemsReceived(got: Array<{ itemName: string; quantity: number; quality?: string; iconUrl?: string | null }>): Promise<any[]> {
  return (await withLootDetails(got)).flatMap(({ itemName, quantity, quality, iconUrl, item }) => packetManager.lootReceived({
    itemName, quantity, quality: quality || item?.quality || "common", icon: iconUrl || getIconUrl((item?.icon as string | undefined) ?? null),
  }));
}
