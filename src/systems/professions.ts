// Professions: what each is (set up in the profession editor), and each character's skill in those they learned. Crafting,
// trainers, recipe items and fishing ask here whether a player may do something, and raise skill through `raise` in
// the batch of what earned it. The rules themselves are in skillrules.ts.
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { atomically, type Batch } from "../services/batch";
import { dropRows, rowCache, tableCache } from "../services/datacache";
import { characterIdOf, needCharacterId } from "./characterids";
import { Events } from "./events";
import { setting } from "./gamesettings/store";
import { DEFAULT_GAINS, capOf, pointsFor, readGains, readRanks, type Gains, type Rank } from "./skillrules";

export type ProfessionKind = "primary" | "secondary";

export interface Profession {
  id: number;
  name: string;
  icon: string | null;
  description: string;
  /** Only so many primary ones can be had at once (primaryMax); secondary ones have no limit. */
  kind: ProfessionKind;
  /** The skill a player has on learning it. */
  start_skill: number;
  ranks: Rank[];
  gains: Gains;
  /** The ids of the activities it is practiced by (activities/model.ts), in the order the editor lists them. */
  activities: number[];
}

/** A profession a character has: their skill, and how many of its ranks they trained. */
export interface Held {
  profession_id: number;
  skill: number;
  ranks_trained: number;
}

/** A refusal in words for the player. Thrown in a batch, so nothing of it is written. */
export class Refused extends Error {}

const lower = (value: unknown) => String(value ?? "").toLowerCase();
const parsed = (text: unknown): unknown => {
  try {
    return JSON.parse(String(text ?? ""));
  } catch {
    return null;
  }
};

/** How many primary professions a player can have: the professionPrimaryMax game setting. */
export const primaryMax = (): number => setting("professionPrimaryMax");

// ------------------------------------------------------------- what there is

function fromRow(row: any): Profession | null {
  const ranks = readRanks(parsed(row.ranks));
  if (!ranks.ok) {
    log.warn(`[Professions] ${row.name} is left out, as its ranks cannot be read: ${ranks.message}`);
    return null;
  }
  const gains = readGains(parsed(row.gains)), activities = parsed(row.activities);
  return {
    id: Number(row.id),
    name: String(row.name),
    icon: row.icon ? String(row.icon) : null,
    description: String(row.description ?? ""),
    kind: row.kind === "secondary" ? "secondary" : "primary",
    start_skill: Math.trunc(Number(row.start_skill) || 0),
    ranks: ranks.ranks,
    gains: gains.ok ? gains.gains : DEFAULT_GAINS,
    activities: Array.isArray(activities) ? activities.map(Number).filter((id) => id > 0) : [],
  };
}

const professionRows = tableCache<Profession>("professions", async () => {
  const found = ((await query("SELECT id, name, icon, description, kind, start_skill, ranks, gains, activities FROM professions")) as any[]) || [];
  return found.map(fromRow).filter((profession): profession is Profession => profession !== null);
});

/** Every profession, by name. */
export async function professions(): Promise<Profession[]> {
  return (await professionRows.all()).sort((a, b) => a.name.localeCompare(b.name));
}

export async function professionById(id: unknown): Promise<Profession | null> {
  const wanted = Number(id);
  return Number.isInteger(wanted) && wanted > 0 ? professionRows.find((profession) => profession.id === wanted) : null;
}

/** Reads the professions again: after the editor saved or deleted one. */
export async function forgetProfessions(): Promise<void> {
  await professionRows.drop();
}

// --------------------------------------------------------- what a player has

const heldRows = rowCache<Held[]>("character_professions", async (username) => {
  const characterId = await characterIdOf(username);
  if (characterId === null) return [];
  const found = ((await query("SELECT profession_id, skill, ranks_trained FROM character_professions WHERE character_id = ?", [characterId])) as any[]) || [];
  return found.map((row) => ({ profession_id: Number(row.profession_id), skill: Number(row.skill), ranks_trained: Number(row.ranks_trained) }));
}, { perPlayer: true });

/** The professions a player has. */
export async function heldBy(username: string): Promise<Held[]> {
  return (await heldRows.get(lower(username))) ?? [];
}

/** A player's skill in a profession, or null when they have not learned it. */
export async function skillIn(username: string, professionId: number | null): Promise<number | null> {
  if (professionId === null) return null;
  return (await heldBy(username)).find((held) => held.profession_id === professionId)?.skill ?? null;
}

/** What a player has as `batch` has it so far. Once the batch is kept, that is what is held for them. */
function pendingIn(batch: Batch, username: string): Promise<{ held: Held[]; written: boolean }> {
  const name = lower(username);
  return batch.pending(heldRows, name, async () => {
    const pending = { held: await heldBy(name), written: false };
    batch.kept(() => (pending.written ? heldRows.set(name, pending.held) : undefined));
    batch.undone(() => (pending.written ? heldRows.drop(name) : undefined));
    return pending;
  });
}

/** Something training asks for, in words, and whether the player has it. */
export interface Need { text: string; met: boolean }

/** What the next rank of a profession asks of a player of `level`: its level and its skill, met or not. */
export async function trainNeeds(username: string, level: number, profession: Profession): Promise<Need[]> {
  const mine = (await heldBy(username)).find((entry) => entry.profession_id === profession.id);
  const rank = profession.ranks[mine?.ranks_trained ?? 0];
  if (!rank) return [];
  return [
    ...(rank.level > 1 ? [{ text: `Level ${rank.level}`, met: level >= rank.level }] : []),
    // The first rank is what gives the skill, so it asks for none.
    ...(mine && rank.skill > 0 ? [{ text: `${profession.name} (${rank.skill})`, met: mine.skill >= rank.skill }] : []),
  ];
}

/** Why someone with `held` cannot train the next rank of a profession, or null when they can. Coin is the trainer's to ask for. */
async function refusal(held: Held[], level: number, profession: Profession): Promise<string | null> {
  const mine = held.find((entry) => entry.profession_id === profession.id);
  const rank = profession.ranks[mine?.ranks_trained ?? 0];
  if (!rank) return `You already know every rank of ${profession.name}.`;
  const unskilled = !!mine && mine.skill < rank.skill;
  if (level < rank.level) return `You need to be level ${rank.level}${unskilled ? ` and have ${rank.skill} ${profession.name}` : ""}.`;
  if (mine) return unskilled ? `You need ${rank.skill} ${profession.name} for that.` : null;
  if (profession.kind !== "primary") return null;
  const primary = (await professions()).filter((other) => other.kind === "primary" && held.some((entry) => entry.profession_id === other.id));
  return primary.length >= primaryMax() ? `You can only have ${primaryMax()} primary professions.` : null;
}

/** Why a player of `level` cannot train the next rank of a profession, or null when they can. */
export async function cannotTrain(username: string, level: number, profession: Profession): Promise<string | null> {
  return refusal(await heldBy(username), level, profession);
}

/** Trains, in a batch, the next rank of a profession: the first is learning it. Throws Refused when the player may not. */
export async function trainRank(batch: Batch, username: string, level: number, profession: Profession): Promise<void> {
  const name = lower(username);
  const characterId = await needCharacterId(name);
  const state = await pendingIn(batch, name);
  const refused = await refusal(state.held, level, profession);
  if (refused) throw new Refused(refused);
  const mine = state.held.find((entry) => entry.profession_id === profession.id);
  const rank = profession.ranks[mine?.ranks_trained ?? 0]!;
  state.written = true;
  if (mine) {
    mine.ranks_trained += 1;
    batch.add({ sql: "UPDATE character_professions SET ranks_trained = ? WHERE character_id = ? AND profession_id = ?", values: [mine.ranks_trained, characterId, profession.id] });
  } else {
    const skill = Math.min(profession.start_skill, capOf(profession.ranks, 1));
    state.held.push({ profession_id: profession.id, skill, ranks_trained: 1 });
    batch.add({ sql: "INSERT INTO character_professions (character_id, profession_id, skill, ranks_trained) VALUES (?, ?, ?, ?)", values: [characterId, profession.id, skill, 1] });
  }
  batch.after(() => listener.emit(Events.PROFESSION_LEARNED, { username: name, profession: profession.name, rank: rank.name }));
}

/**
 * Raises, in a batch, a player's skill for something that needs `required`, by the chance and points of its color in
 * `gains`. Answers the skill it makes, or null when nothing was gained: no luck, at their limit, or not learned.
 */
export async function raise(batch: Batch, username: string, professionId: number, gains: Gains, required: number, roll: number = Math.random()): Promise<{ skill: number; profession: string } | null> {
  const name = lower(username);
  const profession = await professionById(professionId);
  if (!profession) return null;
  const state = await pendingIn(batch, name);
  const mine = state.held.find((entry) => entry.profession_id === professionId);
  if (!mine) return null;
  const points = pointsFor(gains, required, mine.skill, capOf(profession.ranks, mine.ranks_trained), roll);
  if (points < 1) return null;
  const characterId = await needCharacterId(name);
  mine.skill += points;
  state.written = true;
  const skill = mine.skill;
  batch.add({ sql: "UPDATE character_professions SET skill = ? WHERE character_id = ? AND profession_id = ?", values: [skill, characterId, professionId] });
  batch.after(() => listener.emit(Events.PROFESSION_SKILL_UP, { username: name, profession: profession.name, skill }));
  return { skill, profession: profession.name };
}

/** A player gives up a profession: its skill, its ranks and the recipes they learned for it. */
export async function drop(username: string, professionId: unknown): Promise<{ ok: true; name: string } | { ok: false; message: string }> {
  const name = lower(username);
  const profession = await professionById(professionId);
  try {
    await atomically([name], async (batch) => {
      const state = await pendingIn(batch, name);
      const at = state.held.findIndex((entry) => entry.profession_id === profession?.id);
      if (!profession || at < 0) throw new Refused("You do not have that profession.");
      const characterId = await needCharacterId(name);
      state.held.splice(at, 1);
      state.written = true;
      batch.add({ sql: "DELETE FROM crafting_known WHERE character_id = ? AND recipe_id IN (SELECT id FROM crafting_recipes WHERE profession_id = ?)", values: [characterId, profession.id] });
      batch.add({ sql: "DELETE FROM character_professions WHERE character_id = ? AND profession_id = ?", values: [characterId, profession.id] });
      batch.kept(() => dropRows("crafting_known", name));
      batch.after(() => listener.emit(Events.PROFESSION_DROPPED, { username: name, profession: profession.name }));
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    log.error(`[Professions] ${name} could not drop ${profession?.name}: ${error}`);
    return { ok: false, message: "That could not be dropped. Nothing changed." };
  }
  return { ok: true, name: profession!.name };
}
