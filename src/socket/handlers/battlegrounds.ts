import { useFlagOf, watchesInside, watchScore } from "../battlefield";
import { answerInvite, joinQueue, leaveBattle, leaveQueue, lookAway, offerFor } from "../battlegrounds";
import { answerSpectator, answerWatcher, stopWatching } from "../battlewatch";
import { packetManager } from "../packet_manager";
import { sendPacket } from "../receiver";
import type { PacketContext } from "./context";

export const handles: ReadonlySet<string> = new Set(["BATTLE_OPEN", "BATTLE_CLOSE", "BATTLE_JOIN", "BATTLE_LEAVE", "BATTLE_ANSWER", "BATTLE_QUIT", "BATTLE_FLAG", "BATTLE_WATCH", "LIVE_BATTLE_LIST", "LIVE_BATTLE_SPECTATE"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer: p, type, data } = ctx;
  if (!p) return;
  const given = (data ?? {}) as Record<string, unknown>;
  const refused = (why: string | null) => { if (why) sendPacket(p.wt, packetManager.notify({ message: why })); };
  const offer = async () => sendPacket(p.wt, packetManager.battleOffer(await offerFor(p)));
  switch (type) {
      case "BATTLE_OPEN": {
        await offer();
        break;
      }
      case "BATTLE_CLOSE": {
        lookAway(p.username);
        break;
      }
      case "BATTLE_JOIN": {
        refused(await joinQueue(p.username));
        break;
      }
      case "BATTLE_LEAVE": {
        await leaveQueue(p.username);
        break;
      }
      case "BATTLE_ANSWER": {
        await answerInvite(p, given.enter === true);
        break;
      }
      case "BATTLE_QUIT": {
        await (watchesInside(p) ? stopWatching(p) : leaveBattle(p));
        break;
      }
      case "BATTLE_FLAG": {
        await useFlagOf(p, given.place);
        break;
      }
      case "BATTLE_WATCH": {
        watchScore(p, given.on === true);
        break;
      }
      case "LIVE_BATTLE_LIST": {
        await answerWatcher(p, given.watch);
        break;
      }
      case "LIVE_BATTLE_SPECTATE": {
        await answerSpectator(p, given);
        break;
      }
  }
}
