// How an item looks when a player holds it up at the end of a try: its picture, and the quality its name is shown in.
import { getIconUrl } from "../../modules/spriteSheetManager";
import { byAnyCase } from "../../modules/lookup";
import assetCache from "../../services/assetCache";

export async function lookOf(item: string): Promise<{ item: string; icon: string | null; quality: string }> {
  const items = ((await assetCache.get("items")) as Item[] | null) ?? [];
  const found = byAnyCase(items, item) as Item | undefined;
  return { item, icon: getIconUrl(found?.icon ?? null), quality: String(found?.quality || "common") };
}
