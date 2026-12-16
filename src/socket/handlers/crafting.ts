import { cannotUseStation, stationsOn } from "../../systems/crafting";
import { packetManager } from "../packet_manager";
import { endCraft, isQuestRateLimited, sendCraftRecipes, sendPacket, startCraft } from "../receiver";
import type { PacketContext } from "./context";

// Crafting at a station placed on the map, or anywhere (systems/crafting.ts): opening a station lists the recipes the
// player knows there; making one takes its craft time and then the materials, and gives the item (socket/craftcast.ts).

export const handles: ReadonlySet<string> = new Set(["CRAFT_OPEN", "CRAFT_MAKE", "CRAFT_STOP"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {
      case "CRAFT_OPEN": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`craft:${wt.data.id}`)) return;
        const station = (data as any)?.station;
        const refused = await cannotUseStation(currentPlayer, await stationsOn(currentPlayer.location?.map), station);
        if (refused) {
          sendPacket(wt, packetManager.craftResult({ ok: false, message: refused }));
          break;
        }
        await sendCraftRecipes(currentPlayer, station);
        break;
      }

      case "CRAFT_MAKE": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`craft:${wt.data.id}`)) return;
        const station = (data as any)?.station;
        await startCraft(currentPlayer, (data as any)?.recipeId, (data as any)?.count, typeof station === "string" ? station : "");
        break;
      }

      case "CRAFT_STOP": {
        if (!currentPlayer) return;
        await endCraft(currentPlayer);
        break;
      }
  }
}
