import { chooseSubclass } from "../../systems/subclasschoice";
import { applyTalents, sendTalents } from "../../systems/talentchoice";
import { castStanding, isQuestRateLimited, subclassChanged } from "../receiver";
import type { PacketContext } from "./context";

export const handles: ReadonlySet<string> = new Set(["CHOOSE_SUBCLASS", "TALENTS", "APPLY_TALENTS"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { type, currentPlayer, data, wt } = ctx;
  switch (type) {
      case "CHOOSE_SUBCLASS": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`subclass:${wt.data.id}`)) return;
        // The cast runs on: the connection's other packets (a step that breaks it) must not wait for it.
        void chooseSubclass(currentPlayer, (data as any)?.id, { cast: castStanding, changed: subclassChanged });
        break;
      }
      // The Specialization window was opened.
      case "TALENTS": {
        if (!currentPlayer || isQuestRateLimited(`talents:${wt.data.id}`)) return;
        await sendTalents(currentPlayer);
        break;
      }
      case "APPLY_TALENTS": {
        if (!currentPlayer || isQuestRateLimited(`talents-apply:${wt.data.id}`)) return;
        await applyTalents(currentPlayer, data, { changed: subclassChanged });
        break;
      }
  }
}
