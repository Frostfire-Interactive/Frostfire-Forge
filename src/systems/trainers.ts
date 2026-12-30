// Trainers: NPCs that teach a profession, its ranks and the recipes learned from trainers. Buying takes the coin and
// teaches in one transaction, or does neither.
import log from "../modules/logger";
import { byAnyCase } from "../modules/lookup";
import { getIconUrl } from "../modules/spriteSheetManager";
import assetCache from "../services/assetCache";
import { atomically } from "../services/batch";
import { cannotLearn, knows, learn, recipeById, recipes, type Recipe } from "./crafting";
import currency, { coinsOf, coinsWorth } from "./currency";
import { setting } from "./gamesettings/store";
import { npcSpot } from "./npcwalk";
import { Refused, cannotTrain, heldBy, professionById, professions, trainNeeds, trainRank, type Need, type Profession } from "./professions";
import { capOf } from "./skillrules";

export interface TrainerOffer {
  kind: "rank" | "recipe";
  /** The recipe's id, or which of the profession's ranks, from 0. */
  id: number;
  name: string;
  iconUrl: string | null;
  /** In copper. */
  cost: number;
  state: "available" | "locked" | "known";
  /** Why it is locked. */
  reason: string | null;
  /** All it asks for, met or not. */
  needs: Need[];
}

type Trainer = Pick<Npc, "trainer_profession" | "trainer_ranks">;

const lower = (value: unknown) => String(value ?? "").toLowerCase();
const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** How far (px) from a trainer a player may stand and still learn from it: the trainerRange game setting. */
export const trainerRange = (): number => setting("trainerRange");

/** The professions an NPC can be set to teach, each with the names of its ranks: the NPC editor picks from them. */
export const professionChoices = async (): Promise<Array<{ id: number; name: string; ranks: string[] }>> =>
  (await professions()).map(({ id, name, ranks }) => ({ id, name, ranks: ranks.map((rank) => rank.name) }));

/** The profession an NPC teaches, or null when it teaches none there is. */
export async function professionTaughtBy(npc: Trainer | null | undefined): Promise<Profession | null> {
  return npc?.trainer_profession ? professionById(npc.trainer_profession) : null;
}

/** Why a player cannot deal with a trainer now, in words, or null when they can. */
export function cannotTrainWith(player: any, npc: Npc | null | undefined): string | null {
  if (!npc || npc.hidden || !npc.trainer_profession) return "They are not a trainer.";
  if (player?.isDead || player?.isGhost) return "You cannot train while dead.";
  const position = player?.location?.position;
  const [x, y] = typeof position === "string" ? position.split(",").map(Number) : [Number(position?.x), Number(position?.y)];
  const there = npcSpot(npc);
  const near = Math.hypot(x! - there.x, y! - there.y) <= trainerRange();
  return near && mapName(player?.location?.map) === there.map ? null : "You are too far from that trainer.";
}

const ranksTaught = (npc: Trainer, profession: Profession) => Math.min(npc.trainer_ranks ?? profession.ranks.length, profession.ranks.length);
const rankName = (profession: Profession, at: number) => `${profession.ranks[at]!.name} ${profession.name}`;
/** Whether a trainer of the first `taught` ranks has a recipe: one learned from trainers, of a skill those ranks reach. */
const teachesRecipe = (recipe: Recipe, profession: Profession, taught: number) =>
  recipe.learned_by === "trainer" && recipe.profession_id === profession.id && recipe.required_skill <= capOf(profession.ranks, taught);

/** What an NPC teaches a player of `level`: the next rank of its profession, and its recipes by the skill they need. */
export async function trainerOffers(username: string, level: number, npc: Trainer): Promise<TrainerOffer[]> {
  const profession = await professionTaughtBy(npc);
  if (!profession) return [];
  const taught = ranksTaught(npc, profession);
  const offers: TrainerOffer[] = [];
  const mine = (await heldBy(username)).find((held) => held.profession_id === profession.id);
  const next = mine?.ranks_trained ?? 0;
  if (next < taught) {
    const reason = await cannotTrain(username, level, profession);
    offers.push({ kind: "rank", id: next, name: rankName(profession, next), iconUrl: getIconUrl(profession.icon), cost: profession.ranks[next]!.cost, state: reason ? "locked" : "available", reason, needs: await trainNeeds(username, level, profession) });
  }
  const items = ((await assetCache.get("items")) as Item[]) || [];
  const list = (await recipes()).filter((recipe) => teachesRecipe(recipe, profession, taught)).sort((a, b) => a.required_skill - b.required_skill || a.name.localeCompare(b.name));
  for (const recipe of list) {
    const known = await knows(username, recipe);
    const reason = known ? null : await cannotLearn(username, recipe);
    const needs = known ? [] : [{ text: `${profession.name} (${recipe.required_skill})`, met: !!mine && mine.skill >= recipe.required_skill }];
    const icon = byAnyCase(items, recipe.result_item)?.icon ?? null;
    offers.push({ kind: "recipe", id: recipe.id, name: recipe.name, iconUrl: getIconUrl(icon), cost: recipe.train_cost, state: known ? "known" : reason ? "locked" : "available", reason, needs });
  }
  return offers;
}

/** A player buys a rank or a recipe from an NPC. Whether they may deal with it is the caller's to have asked (cannotTrainWith). */
export async function buyTraining(username: string, level: number, npc: Trainer, kind: unknown, id: unknown): Promise<{ ok: true; name: string } | { ok: false; message: string }> {
  const name = lower(username);
  const profession = await professionTaughtBy(npc);
  const wanted = Number(id);
  const notTaught = { ok: false as const, message: "They do not teach that." };
  if (!profession || !Number.isInteger(wanted)) return notTaught;
  const taught = ranksTaught(npc, profession);
  const recipe = kind === "recipe" ? await recipeById(wanted) : null;
  if (kind === "rank" ? wanted < 0 || wanted >= taught : !recipe || !teachesRecipe(recipe, profession, taught)) return notTaught;
  const what = recipe ? recipe.name : rankName(profession, wanted);
  const cost = recipe ? recipe.train_cost : profession.ranks[wanted]!.cost;
  try {
    await atomically([name], async (batch) => {
      // Asked here, where nothing else of the player's changes: of two sent together, the second finds the first's.
      if (recipe) {
        if (await knows(name, recipe)) throw new Refused(`You already know ${recipe.name}.`);
        const refused = await cannotLearn(name, recipe);
        if (refused) throw new Refused(refused);
        await learn(batch, name, recipe.id);
      } else {
        const trained = (await heldBy(name)).find((held) => held.profession_id === profession.id)?.ranks_trained ?? 0;
        if (trained > wanted) throw new Refused(`You already know ${what}.`);
        if (trained < wanted) throw new Refused("They do not teach that.");
        await trainRank(batch, name, level, profession);
      }
      if (cost > 0) {
        if (coinsWorth(await currency.heldIn(batch, name)) < cost) throw new Refused("You cannot afford that.");
        await currency.remove(name, coinsOf(cost), batch);
      }
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    log.error(`[Trainers] ${name} could not learn ${what}: ${error}`);
    return { ok: false, message: "That could not be learned. Nothing changed." };
  }
  return { ok: true, name: what };
}
