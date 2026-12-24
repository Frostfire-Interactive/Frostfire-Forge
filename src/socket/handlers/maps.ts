import { sendPartyPlaces } from "../mapways";
import { isQuestRateLimited } from "../receiver";
import type { PacketContext } from "./context";

export const handles: ReadonlySet<string> = new Set(["PARTY_PLACES"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, type, wt } = ctx;
  switch (type) {

      // Where the party is, asked again and again while the world map is open.
      case "PARTY_PLACES": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`pp:${wt.data.id}`)) return;
        await sendPartyPlaces(currentPlayer);
        break;
      }
  }
}
