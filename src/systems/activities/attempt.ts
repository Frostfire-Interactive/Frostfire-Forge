// A player's try at an activity: whether they have what it asks for, what comes of it (settled as it starts), and the one
// write that takes what it uses and gives what it brings. Where it is done, and the casting, are the caller's.
import log from "../../modules/logger";
import { atomically, nothingWritten, type Batch } from "../../services/batch";
import type { SkillGain } from "../crafting";
import equipment, { EQUIPMENT_SLOTS } from "../equipment";
import { said } from "../gathering/service";
import { grantWrittenBefore, recordGrantWrite } from "../grantwrites";
import inventory from "../inventory";
import { Refused, professionById, raise, skillIn, type Profession } from "../professions";
import { colorAt } from "../skillrules";
import { spareIn, spareOf } from "../spare";
import { gainXp, type XpOutcome } from "../xpgain";
import { atLevelLimit } from "../xpshown";
import { fill, type Activity } from "./model";
import { failChance, rollGives, type Given, type RuleSet } from "./rulesets";
import { startWait, timeWords, waitLeft } from "./waits";

export interface Attempt {
  activity: Activity;
  rule: RuleSet;
  /** The one the rule set asks for. Null: none, or one that is gone. */
  profession: Profession | null;
  skill: number;
  /** What it brings when it succeeds. */
  gives: Given[];
  failed: boolean;
  /** The tool they work with. Null: they need none, or have none. */
  tool: string | null;
}

export interface Written {
  skill: SkillGain | null;
  xp: XpOutcome | null;
  /** The tool that was used up, and the slot it was taken off (null: it was in the bags). */
  broke: { item: string; slot: string | null } | null;
}

const lower = (value: unknown) => String(value ?? "").toLowerCase();

/** The tool of the list a player works with, as it is written there. Null when they have none of them. */
async function toolOf(username: string, where: Activity["tool"], tools: string[]): Promise<string | null> {
  if (where === "hand") {
    const weapon = lower((await equipment.list(username))?.weapon);
    return tools.find((tool) => lower(tool) === weapon) ?? null;
  }
  for (const tool of tools) if ((await inventory.find(username, { name: tool, quantity: 0 }))?.length) return tool;
  return null;
}

/** What a player lacks for an activity by a rule set, in its words, or null when they may. */
async function lacking(player: any, { activity, rule, profession }: Pick<Attempt, "activity" | "rule" | "profession">): Promise<string | null> {
  const { texts, verb } = activity, username = player.username;
  const say = (text: string, words = {}) => fill(text, { verb, profession: profession?.name, ...words });
  const wait = waitLeft(username, activity.id);
  if (wait) return say(texts.waiting, { time: timeWords(wait) });
  if (profession) {
    const skill = await skillIn(username, profession.id);
    if (skill === null) return say(texts.profession);
    if (skill < rule.required_skill) return say(texts.skill, { skill: rule.required_skill });
  }
  if ((Number(player.stats?.level) || 1) < activity.level) return say(texts.level, { level: activity.level });
  // A rule set that names none yet cannot be used: the editor says so.
  if (activity.tool !== "none" && !(await toolOf(username, activity.tool, rule.tools))) return say(texts.tool, { tool: either(rule.tools) || "the right tool" });
  for (const used of activity.uses) if ((await spareOf(username, used.item)) < used.quantity) return say(texts.uses, { item: amountOf(used) });
  return null;
}

/** "A", "A or B", "A, B or C". */
export const either = (names: readonly string[]): string => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} or ${names.at(-1)}`);

/** Whether a player has a tool for an activity by a rule set, and whether nothing else keeps them from it either. */
export async function works(player: any, activity: Activity, rule: RuleSet): Promise<{ tool: boolean; allowed: boolean }> {
  const tool = activity.tool === "none" || (await toolOf(player.username, activity.tool, rule.tools)) !== null;
  return { tool, allowed: tool && (await lacking(player, { activity, rule, profession: await professionById(rule.profession_id) })) === null };
}

/** Rolls what a try brings, by the skill it began with. */
export function settle(attempt: Attempt, r: () => number = Math.random): void {
  const { rule, profession, skill } = attempt;
  attempt.failed = r() * 100 < failChance(rule, skill);
  attempt.gives = attempt.failed ? [] : rollGives(rule, profession ? skill : Infinity, r);
}

export const amountOf = ({ item, quantity }: Given) => (quantity > 1 ? `${quantity} ${item}` : item);

/** The words of a try, for the texts of its activity. */
export const wordsOf = ({ activity, rule, profession, gives }: Attempt) =>
  ({ verb: activity.verb, profession: profession?.name, skill: rule.required_skill, level: activity.level, tool: either(rule.tools), item: gives.map(amountOf).join(", ") });

/** What a player is told of a try that was written. */
export function messagesOf(attempt: Attempt, written: Written | null): string[] {
  const { activity, rule, gives } = attempt, words = wordsOf(attempt), { texts, success, failure } = activity;
  const ended = attempt.failed ? failure.message || texts.failed : rule.gives.length && !gives.length ? texts.nothing : success.message;
  return [fill(ended, words), written?.broke ? fill(texts.broke, { ...words, tool: written.broke.item }) : ""].filter(Boolean);
}

/** A try of a player as it starts: what will come of it, by rolls from 0 up to 1, and why they may not, if they may not. */
export async function plan(player: any, activity: Activity, rule: RuleSet, r: () => number = Math.random): Promise<{ attempt: Attempt; refused: string | null }> {
  const profession = await professionById(rule.profession_id);
  // with no profession, or one that is gone, there is no skill to ask for
  const skill = (profession && (await skillIn(player.username, profession.id))) || 0;
  const tool = activity.tool === "none" ? null : await toolOf(player.username, activity.tool, rule.tools);
  const attempt: Attempt = { activity, rule, profession, skill, failed: false, gives: [], tool };
  settle(attempt, r);
  return { attempt, refused: await lacking(player, attempt) };
}

/** Why a player no longer may, once the casting is done, or null when they still may. */
export const stillAllowed = (player: any, attempt: Attempt): Promise<string | null> => lacking(player, attempt);

/** Takes one of a tool out of the bags, or off the player when it is the only one. */
async function breakTool(batch: Batch, username: string, tool: string): Promise<Written["broke"]> {
  const held = await inventory.heldIn(batch, username, tool);
  // used up with the rest
  if (!held) return null;
  const worn = held.unequipped === 0 ? await equipment.list(username) : null;
  const slot = worn ? EQUIPMENT_SLOTS.find((one) => lower(worn[one]) === lower(tool)) ?? null : null;
  if (!(await inventory.remove(username, { name: tool, quantity: 1 }, batch))) throw new Error(`${tool} was not taken`);
  if (slot) await equipment.takeOff(batch, username, slot);
  return { item: tool, slot };
}

/**
 * Writes a try in one transaction: what it uses up and, unless it failed, `gives`, the skill and the experience. Throws
 * when nothing was written (see nothingWritten), with Refused when the player no longer has what it takes. Once it is
 * written, the wait before their next try begins.
 */
export async function write(player: any, attempt: Attempt, gives: readonly Given[], opts: { grantId?: string; r?: () => number } = {}): Promise<Written> {
  const username = lower(player.username), r = opts.r ?? Math.random;
  const { activity, rule, profession, failed } = attempt;
  const written = await atomically([username], async (batch) => {
    // A claimed hand-over's id is written with it, first in the batch (grantwrites.ts).
    if (opts.grantId) await recordGrantWrite(batch, opts.grantId);
    const tool = activity.tool === "none" ? null : await toolOf(username, activity.tool, rule.tools);
    for (const used of activity.uses) {
      if ((await spareIn(batch, username, used.item)) < used.quantity) throw new Refused(fill(activity.texts.uses, { verb: activity.verb, item: amountOf(used) }));
      await inventory.remove(username, { name: used.item, quantity: used.quantity }, batch);
    }
    const { tool_chance } = failed ? activity.failure : activity.success;
    const broke = tool && r() * 100 < tool_chance ? await breakTool(batch, username, tool) : null;
    if (failed) return { skill: null, xp: null, broke };

    for (const given of gives) {
      if (!(await inventory.add(username, { name: given.item, quantity: given.quantity }, batch))) throw new Error(`${given.item} was not added`);
    }
    const gains = profession && (rule.colors ?? profession.gains);
    const skill = gains ? await raise(batch, username, profession.id, gains, rule.required_skill, r()) : null;
    const level = Number(player.stats?.level) || 1;
    const gray = rule.xp_gray && gains && colorAt(gains, rule.required_skill, attempt.skill) === "gray";
    const xp = gray || atLevelLimit(level) ? null : await gainXp(username, rule.xp, level, batch);
    return { skill, xp, broke };
  });
  startWait(username, activity.id, (failed ? activity.failure : activity.success).wait);
  return written;
}

/**
 * Writes a try of a player. Not `ok`: nothing was written, in `refused`'s words when they no longer had what it takes.
 * Throws when it may have been written. `grantId`: the hand-over its items came in, from another node of the cluster.
 */
export async function giveHanded(player: any, attempt: Attempt, grantId?: string): Promise<{ ok: true; written: Written | null } | { ok: false; refused: string | null }> {
  const { gives } = attempt;
  try {
    return { ok: true, written: await write(player, attempt, gives, { grantId }) };
  } catch (error) {
    // Written before under this id: in their bags already, so it is neither written nor parked again.
    if (grantId && grantWrittenBefore(error)) {
      log.info(`[Activities] Hand-over ${grantId} (${said(gives)}) for ${player.username} was written before: not written again`);
      return { ok: true, written: null };
    }
    if (error instanceof Refused) return { ok: false, refused: error.message };
    if (!nothingWritten(error)) throw error;
    log.error(`[Activities] ${said(gives)} could not be given to ${player.username}: ${error}`);
    return { ok: false, refused: null };
  }
}
