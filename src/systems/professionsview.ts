// What a player is sent of their professions: those they have, the recipes they know, and what each recipe item asks for.
import { getIconUrl } from "../modules/spriteSheetManager";
import { activities } from "./activities/store";
import { waitLeft } from "./activities/waits";
import { CRAFT_COUNT_MAX, knownRecipes, recipes, type OfferedRecipe } from "./crafting";
import { heldBy, primaryMax, professions, type ProfessionKind } from "./professions";
import { capOf } from "./skillrules";

/** An activity done anywhere, which the window has a button for. `wait`: how long (ms) until the player may try again. */
export interface Start { id: number; name: string; wait: number }

export interface ProfessionsView {
  professions: Array<{
    id: number; name: string; iconUrl: string | null; description: string; kind: ProfessionKind;
    rank: string; skill: number; cap: number;
    /** What it is practiced by, by name. */
    activities: string[];
    /** Those of them that are done anywhere. */
    starts: Start[];
    /** The next rank to train, or null at the last one. */
    nextRank: { name: string; skill: number; level: number } | null;
  }>;
  recipes: OfferedRecipe[];
  /** What learning a recipe from its item needs, by the id of the recipe. */
  teaches: Array<{ recipe: number; profession: string; skill: number }>;
  primaryMax: number;
  /** The most that can be made in one go. */
  countMax: number;
  /** What is done anywhere and is no profession's. */
  starts: Start[];
}

export async function professionsView(username: string): Promise<ProfessionsView> {
  const held = await heldBy(username);
  const all = await professions();
  const practices = await activities();
  const startsOf = (has: (id: number) => boolean): Start[] =>
    practices.filter((one) => one.where === "anywhere" && has(one.id)).map(({ id, name }) => ({ id, name, wait: waitLeft(username, id) }));
  const mine = all.flatMap((profession) => {
    const entry = held.find((h) => h.profession_id === profession.id);
    if (!entry) return [];
    const { id, name, icon, description, kind, ranks } = profession;
    const trained = Math.min(entry.ranks_trained, ranks.length);
    const next = ranks[trained];
    return [{
      id, name, iconUrl: getIconUrl(icon), description, kind,
      rank: ranks[trained - 1]?.name ?? "", skill: entry.skill, cap: capOf(ranks, trained),
      activities: practices.filter((one) => profession.activities.includes(one.id)).map((one) => one.name),
      starts: startsOf((one) => profession.activities.includes(one)),
      nextRank: next ? { name: next.name, skill: next.skill, level: next.level } : null,
    }];
  });
  const teaches = (await recipes()).flatMap((recipe) => {
    const profession = recipe.learned_by === "item" ? all.find((p) => p.id === recipe.profession_id) : undefined;
    return profession ? [{ recipe: recipe.id, profession: profession.name, skill: recipe.required_skill }] : [];
  });
  return { professions: mine, recipes: await knownRecipes(username), teaches, primaryMax: primaryMax(), countMax: CRAFT_COUNT_MAX, starts: startsOf((one) => !all.some((profession) => profession.activities.includes(one))) };
}
