import { boardChanged, finder, sendFinderStatus, watchBoard } from "../finder";
import { chooseListed } from "../dungeonsettings";
import { packetManager } from "../packet_manager";
import { sendPacket, subscriptionLocked } from "../receiver";
import { inviteToParty } from "./social";
import type { PacketContext } from "./context";

export const handles: ReadonlySet<string> = new Set(["FINDER_OPEN", "FINDER_JOIN", "FINDER_REFILL", "FINDER_LEAVE", "FINDER_READY", "FINDER_ENTER", "FINDER_CLOSE", "FINDER_LIST", "FINDER_UNLIST", "FINDER_ASK", "FINDER_REPLY", "FINDER_INVITE"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer: p, type, data } = ctx;
  if (!p) return;
  const given = (data ?? {}) as Record<string, unknown>;
  const refused = (why: string | null) => { if (why) sendPacket(p.wt, packetManager.notify({ message: why })); };
  // The list leads to parties: whoever may not be in one is not on it.
  const barred = (): boolean => {
    if (p.isGuest) refused("Please create an account to use that feature.");
    return !!p.isGuest || subscriptionLocked(p.wt, p, "party");
  };
  switch (type) {
      case "FINDER_OPEN": {
        sendPacket(p.wt, packetManager.finderOffer(await finder.offer(p.username)));
        await sendFinderStatus(p.username);
        await watchBoard(p.username, true);
        break;
      }
      case "FINDER_CLOSE": {
        await watchBoard(p.username, false);
        break;
      }
      case "FINDER_LIST": {
        if (barred()) return;
        const why = await finder.board.list(p.username, given);
        refused(why);
        if (!why && given.as === "group") await chooseListed(p.username, Number(given.dungeon), given.mode);
        await boardChanged(p.username);
        break;
      }
      case "FINDER_UNLIST": {
        await finder.board.unlist(p.username);
        await boardChanged(p.username);
        break;
      }
      case "FINDER_ASK": {
        if (barred()) return;
        refused(await finder.board.ask(p.username, given.group, given.role, given.on !== false));
        await boardChanged(p.username);
        break;
      }
      case "FINDER_REPLY": {
        refused(await finder.board.reply(p.username, given.name, given.accept === true));
        await boardChanged(p.username);
        break;
      }
      case "FINDER_INVITE": {
        if (barred()) return;
        const no = await finder.board.mayInvite(p.username, given.name);
        if (no) refused(no);
        else await inviteToParty(p, String(given.name));
        break;
      }
      case "FINDER_JOIN": {
        refused(await finder.join(p.username, given));
        break;
      }
      case "FINDER_REFILL": {
        refused(await finder.refill(p.username));
        break;
      }
      case "FINDER_LEAVE": {
        await finder.leave(p.username);
        break;
      }
      case "FINDER_ENTER": {
        refused(await finder.enter(p.username));
        break;
      }
      case "FINDER_READY": {
        await finder.ready(p.username, given.match, given.ready === true);
        break;
      }
  }
}
