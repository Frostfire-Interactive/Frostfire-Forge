import { dropLine, landLine, reelLine } from "../linecast";
import { pressBar } from "../timingcast";
import { castGather, isGatherRateLimited, startActivity, subscriptionLocked, useBody, useTile } from "../receiver";
import type { PacketContext } from "./context";

// Packet handlers moved from receiver.ts's packetReceiver switch (phase 6, Task 1). The case bodies are unchanged.

export const handles: ReadonlySet<string> = new Set(["GATHER", "TILE_USE", "BODY_USE", "ACTIVITY_START", "LINE_REEL", "LINE_LAND", "LINE_CANCEL", "TIMING_PRESS"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "GATHER": {
        if (!currentPlayer) return;
        if (subscriptionLocked(wt, currentPlayer, "loot")) return;
        if (isGatherRateLimited(String(wt.data.id))) return;
        await castGather(currentPlayer, (data as any)?.nodeId);
        break;
      }

      case "TILE_USE": {
        // A click on a tile marked for an activity (systems/activities/tiles.ts), under the same limit as gathering's presses
        if (!currentPlayer) return;
        if (subscriptionLocked(wt, currentPlayer, "loot")) return;
        if (isGatherRateLimited(String(wt.data.id))) return;
        await useTile(currentPlayer, data);
        break;
      }

      case "BODY_USE": {
        // Something is done on a dead creature (systems/activities/bodies.ts), under the same limit
        if (!currentPlayer) return;
        if (subscriptionLocked(wt, currentPlayer, "loot")) return;
        if (isGatherRateLimited(String(wt.data.id))) return;
        await useBody(currentPlayer, data);
        break;
      }

      case "ACTIVITY_START": {
        // An activity that is done anywhere, from the professions window, under the same limit
        if (!currentPlayer) return;
        if (subscriptionLocked(wt, currentPlayer, "loot")) return;
        if (isGatherRateLimited(String(wt.data.id))) return;
        await startActivity(currentPlayer, data);
        break;
      }

      case "LINE_REEL": {
        // the player began reeling in what bit, before it got away
        if (!currentPlayer) return;
        reelLine(currentPlayer.id);
        break;
      }

      case "LINE_LAND": {
        if (!currentPlayer) return;
        if (isGatherRateLimited(String(wt.data.id))) return;
        landLine(currentPlayer.id);
        break;
      }

      case "TIMING_PRESS": {
        // the player pressed while a timing bar was shown: one press counts for each round
        if (currentPlayer) pressBar(currentPlayer.id, data);
        break;
      }

      case "LINE_CANCEL": {
        // the player reeled the line in with nothing on it: they stay as they are while it comes back
        if (!currentPlayer) return;
        await dropLine(currentPlayer.id);
        break;
      }
  }
}
