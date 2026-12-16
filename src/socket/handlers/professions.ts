import { drop, heldBy, skillIn } from "../../systems/professions";
import { readNpcList } from "../../systems/npcStreaming";
import { capOf } from "../../systems/skillrules";
import { buyTraining, cannotTrainWith, professionTaughtBy, trainerOffers, trainerRange } from "../../systems/trainers";
import { packetManager } from "../packet_manager";
import { isQuestRateLimited, sendBelongingsOf, sendPacket, sendProfessionsOf } from "../receiver";
import type { PacketContext } from "./context";

// A player's professions (systems/professions.ts): asking for them, giving one up, and learning from a trainer
// (systems/trainers.ts), which is asked to be in reach on every request.

export const handles: ReadonlySet<string> = new Set(["PROFESSIONS_LIST", "PROFESSION_DROP", "TRAINER_OPEN", "TRAINER_LEARN"]);

const levelOf = (who: any) => Number(who.stats?.level) || 1;

/** The trainer a player asked for, when they can deal with it: they are told why when they cannot. */
async function trainerFor(who: any, npcId: unknown): Promise<Npc | null> {
  const npc = (await readNpcList()).find((n) => Number(n.id) === Number(npcId));
  const refused = cannotTrainWith(who, npc);
  if (!refused) return npc!;
  sendPacket(who.wt, packetManager.notify({ message: refused }));
  return null;
}

/** Sends a player what a trainer teaches them now. */
async function sendTrainer(who: any, npc: Npc): Promise<void> {
  const profession = await professionTaughtBy(npc);
  if (!profession) return;
  const trained = (await heldBy(who.username)).find((held) => held.profession_id === profession.id)?.ranks_trained ?? 0;
  sendPacket(who.wt, packetManager.trainerOffers({
    npcId: Number(npc.id), name: npc.name || null, profession: profession.name,
    skill: await skillIn(who.username, profession.id), cap: capOf(profession.ranks, trained),
    range: trainerRange(),
    offers: await trainerOffers(who.username, levelOf(who), npc),
  }));
}

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {
      case "PROFESSIONS_LIST": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`professions:${wt.data.id}`)) return;
        await sendProfessionsOf(currentPlayer);
        break;
      }

      case "PROFESSION_DROP": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`professions:${wt.data.id}`)) return;
        const dropped = await drop(currentPlayer.username, (data as any)?.professionId);
        sendPacket(wt, packetManager.notify({ message: dropped.ok ? `You no longer have ${dropped.name}.` : dropped.message }));
        await sendProfessionsOf(currentPlayer);
        break;
      }

      case "TRAINER_OPEN": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`trainer:${wt.data.id}`)) return;
        const trainer = await trainerFor(currentPlayer, (data as any)?.npcId);
        if (trainer) await sendTrainer(currentPlayer, trainer);
        break;
      }

      case "TRAINER_LEARN": {
        if (!currentPlayer) return;
        if (isQuestRateLimited(`trainer:${wt.data.id}`)) return;
        const trainer = await trainerFor(currentPlayer, (data as any)?.npcId);
        if (!trainer) break;
        const bought = await buyTraining(currentPlayer.username, levelOf(currentPlayer), trainer, (data as any)?.kind, (data as any)?.id);
        sendPacket(wt, packetManager.notify({ message: bought.ok ? `You learned ${bought.name}.` : bought.message }));
        if (bought.ok) {
          await sendBelongingsOf(currentPlayer);
          await sendProfessionsOf(currentPlayer);
        }
        await sendTrainer(currentPlayer, trainer);
        break;
      }
  }
}
