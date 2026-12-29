// Packet handlers for the duel system.

import { isInDuel, forfeitDuel } from "../../systems/duels";
import { packetManager } from "../packet_manager";
import { isQuestRateLimited, requestDuel, sendPacket } from "../receiver";
import type { PacketContext } from "./context";

export const handles: ReadonlySet<string> = new Set(["DUEL_REQUEST", "DUEL_FORFEIT"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "DUEL_REQUEST": {
        if (!currentPlayer) return;
        // The same limit a trade request answers to: a challenge cannot be spammed.
        if (isQuestRateLimited(String(currentPlayer.id))) return;
        const targetId = (data as any)?.id;
        if (!targetId) return;
        await requestDuel(wt, currentPlayer, targetId);
        break;
      }

      case "DUEL_FORFEIT": {
        if (!currentPlayer) return;
        if (!isInDuel(String(currentPlayer.id))) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a duel." }));
          return;
        }
        forfeitDuel(String(currentPlayer.id));
        break;
      }
  }
}
