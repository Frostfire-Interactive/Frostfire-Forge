// Professions as the profession editor saves and deletes them.
import query, { transaction } from "../../controllers/sqldatabase";
import { dropAllRows } from "../../services/datacache";
import { ruleSets } from "../activities/store";
import { recipes } from "../crafting";
import { forgetProfessions, professionById, professions, type Profession } from "../professions";
import { capOf, readGains, readRanks } from "../skillrules";
import { idIn, listed, lower, refuse, usedWords, writeRow, type Outcome } from "./records";

export const PROFESSION_LIMITS = { name: 64, description: 500, icon: 255 };

export type ProfessionView = Profession & {
  /** The NPCs that train it. */
  trainers: string[];
  /** How many characters have it. */
  players: number;
};

/** The names of the NPCs that train a profession. */
const trainersOf = (npcs: Npc[], id: number) => [...new Set(npcs.filter((npc) => Number(npc.trainer_profession) === id).map((npc) => npc.name || `NPC ${npc.id}`))];

export async function professionViews(npcs: Npc[]): Promise<ProfessionView[]> {
  const counted = ((await query("SELECT profession_id, COUNT(*) AS players FROM character_professions GROUP BY profession_id")) as any[]) || [];
  const players = new Map(counted.map((row) => [Number(row.profession_id), Number(row.players)]));
  return (await professions()).map((profession) => ({ ...profession, trainers: trainersOf(npcs, profession.id), players: players.get(profession.id) ?? 0 }));
}

/** A profession as the editor sends it, checked: what to save, or why not. */
function readProfession(raw: any): { ok: true; profession: Omit<Profession, "id" | "activities"> } | { ok: false; message: string } {
  const name = String(raw?.name ?? "").trim(), description = String(raw?.description ?? "").trim(), icon = String(raw?.icon ?? "").trim();
  if (!name) return refuse("A profession needs a name.");
  if (name.length > PROFESSION_LIMITS.name) return refuse(`A profession's name is ${PROFESSION_LIMITS.name} characters at most.`);
  if (description.length > PROFESSION_LIMITS.description) return refuse(`A profession's description is ${PROFESSION_LIMITS.description} characters at most.`);
  if (icon.length > PROFESSION_LIMITS.icon) return refuse("That icon's name is too long.");
  if (raw?.kind !== "primary" && raw?.kind !== "secondary") return refuse("A profession is primary or secondary.");
  const ranks = readRanks(raw?.ranks);
  if (!ranks.ok) return ranks;
  const gains = readGains(raw?.gains);
  if (!gains.ok) return gains;
  const start = Number(raw?.start_skill), most = capOf(ranks.ranks, 1);
  if (!Number.isInteger(start) || start < 0 || start > most) return refuse(`The skill it starts with is 0 to ${most}, what its first rank reaches.`);
  return { ok: true, profession: { name, icon: icon || null, description, kind: raw.kind, start_skill: start, ranks: ranks.ranks, gains: gains.gains } };
}

export async function saveProfession(raw: any, by: string): Promise<Outcome> {
  const id = idIn(raw);
  if (id !== null && !(await professionById(id))) return refuse("That profession does not exist.");
  const read = readProfession(raw);
  if (!read.ok) return read;
  const { profession } = read;
  if ((await professions()).some((other) => other.id !== id && lower(other.name) === lower(profession.name))) return refuse(`Another profession is called ${profession.name}.`);
  try {
    await writeRow("professions", id, { ...profession, ...(id === null && { activities: "[]" }), ranks: JSON.stringify(profession.ranks), gains: JSON.stringify(profession.gains) }, by);
  } finally {
    await forgetProfessions();
  }
  if (id === null) return { ok: true, id: (await professions()).find((one) => lower(one.name) === lower(profession.name))?.id ?? null };
  // Allowed, so that ranks can be taken down and recipes after them: but no one would guess it.
  const reach = capOf(profession.ranks, profession.ranks.length);
  const over = (await recipes()).filter((recipe) => recipe.profession_id === id && recipe.required_skill > reach).length;
  if (over === 0) return { ok: true, id };
  return { ok: true, id, notes: [`${over} ${over === 1 ? "recipe needs" : "recipes need"} more skill than ${profession.name} now reaches.`] };
}

export async function deleteProfession(id: unknown, npcs: Npc[]): Promise<Outcome> {
  const profession = await professionById(id);
  if (!profession) return refuse("That profession does not exist.");
  const used = usedWords(profession.name, [
    ...listed("recipe", (await recipes()).filter((recipe) => recipe.profession_id === profession.id).map((recipe) => recipe.name)),
    ...listed("trainer", trainersOf(npcs, profession.id)),
    ...listed("rule set", (await ruleSets()).filter((rule) => rule.profession_id === profession.id).map((rule) => rule.name)),
  ]);
  if (used) return refuse(used);
  try {
    await transaction([
      { sql: "DELETE FROM character_professions WHERE profession_id = ?", values: [profession.id] },
      { sql: "DELETE FROM professions WHERE id = ?", values: [profession.id] },
    ]);
  } finally {
    await forgetProfessions();
    await dropAllRows("character_professions");
  }
  return { ok: true };
}
