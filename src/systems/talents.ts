import query from "../controllers/sqldatabase";
import type { TransactionStatement } from "../controllers/sqldatabase";
import { rowCache } from "../services/datacache";
import { characterIdOf } from "./characterids";
import { setting } from "./gamesettings/store";
import { addedEffect } from "./effectrules";
import { hasOf, modifierFactor, readiedFor, setPermanentStats } from "./modifiers";
import { modifierStat } from "./modifierstats";
import subclasses, { type ClassSpell, type PassiveRule, type Subclass } from "./subclasses";
import { allowedPicks, parsePicks, rulesOf, spellsOf, type TalentPicks, type TalentTree } from "./talenttree";

// The builds characters have saved, one for each subclass, and what the build in use makes of a player and their spells.
// A live player carries theirs as `talents`. Applying one is in talentchoice.ts.

/** By subclass id, as saved: a tree changed since then may allow less. */
const builds = rowCache<Record<string, TalentPicks>>("character_talents", async (username) => {
  const id = await characterIdOf(String(username));
  if (id === null) return null;
  const rows = ((await query("SELECT subclass_id, picks FROM character_talents WHERE character_id = ?", [id])) as any[]) || [];
  return Object.fromEntries(rows.map((row) => [String(row.subclass_id), parsePicks(row.picks)]));
}, { perPlayer: true });

/** The points a character of this level has for each of its trees. */
export const pointsAt = (level: unknown): number =>
  Math.max(0, Math.floor(((Number(level) || 1) - setting("talentLevel") + 1) * setting("talentPointsPerLevel")));

/** The build a character has of a subclass's tree, as far as the tree and its level allow it now. */
export async function buildOf(username: string, of: Subclass | null, level: unknown): Promise<TalentPicks> {
  if (!of || of.talents.nodes.length === 0) return {};
  return allowedPicks(of.talents, (await builds.get(username))?.[of.id] ?? {}, pointsAt(level));
}

/** The statement that saves a build. `keepBuild` once it ran. */
export const savingBuild = (characterId: number, subclassId: number, picks: TalentPicks): TransactionStatement => ({
  sql: "INSERT INTO character_talents (character_id, subclass_id, picks) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE picks = ?",
  values: [characterId, subclassId, JSON.stringify(picks), JSON.stringify(picks)],
});
export async function keepBuild(username: string, subclassId: number, picks: TalentPicks): Promise<void> {
  await builds.set(username, { ...(await builds.get(username)), [subclassId]: picks });
}

/** The spells a character's build of a subclass teaches, with their levels. */
export const taughtTo = async (username: string, of: Subclass | null, level: unknown): Promise<ClassSpell[]> =>
  of ? spellsOf(of.talents, await buildOf(username, of, level)) : [];

const worked = new WeakMap<TalentPicks, { tree: TalentTree; rules: PassiveRule[] }>();
const NONE: PassiveRule[] = [];

/** The rules a live player has from their talents. */
export function talentRules(player: any): PassiveRule[] {
  const picks = player?.talents as TalentPicks | undefined;
  const tree = picks ? subclasses.held(player)?.talents : undefined;
  if (!picks || !tree) return NONE;
  const had = worked.get(picks);
  if (had?.tree === tree) return had.rules;
  const rules = rulesOf(tree, picks);
  worked.set(picks, { tree, rules });
  return rules;
}

function sum(player: any, type: string, field: "stat" | "spell", key: string): number {
  let total = 0;
  for (const rule of talentRules(player)) if (rule.type === type && String(rule[field]).toLowerCase() === key.toLowerCase()) total += Number(rule.value) || 0;
  return total;
}

setPermanentStats((player, stat) => {
  let total = sum(player, "stat", "stat", stat);
  for (const rule of (player ? subclasses.held(player)?.passives : undefined) ?? []) if (rule.type === "stat" && rule.stat === stat) total += Number(rule.value) || 0;
  // What a talent gives only while one spell is being cast.
  if (player?.casting && player.castingSpell) {
    for (const rule of talentRules(player)) if (rule.type === "while_casting" && rule.stat === stat && String(rule.spell).toLowerCase() === String(player.castingSpell).toLowerCase()) total += Number(rule.value) || 0;
  }
  return total;
});

/** What the damage and healing of a spell are multiplied by. `name`: that of its first rank. */
export const spellStrength = (player: any, name: string): number => Math.max(0, 1 + sum(player, "spell_power", "spell", name) / 100);

const TIMES = (value: unknown, by: number, digits = 2): any => (value === null || value === undefined || by === 1 ? value : Number((Number(value) * by).toFixed(digits)));

/** The effects of a spell that a talent can make stronger by themselves. */
const SIDE_EFFECTS = new Set(["modifier", "slow", "drain", "echo", "push", "step", "link", "share_damage", "debt", "delay_damage", "hasten_dots", "heal_percent"]);
/** Those that are a share of something: never more than all of it. */
const AT_MOST_ALL = new Set(["share_damage", "delay_damage", "heal_percent"]);
const MOST_SLOW = 99;

/** What a spell does with a player's talents: stronger side effects, those talents add, and all of it for longer. */
function effectsWith(player: any, name: string, spell: any, longer: number): any {
  const stronger = 1 + sum(player, "spell_effect", "spell", name) / 100;
  const added = talentRules(player).filter((r) => String(r.spell ?? "").toLowerCase() === name.toLowerCase()).map(addedEffect).filter(Boolean).map((e) => ({ ...e, added: true }));
  const numbers = talentRules(player).filter((r) => r.type === "spell_number" && String(r.spell).toLowerCase() === name.toLowerCase());
  const cheaper = Math.max(0, 1 - sum(player, "spell_cost", "spell", name) / 100);
  if (longer === 1 && stronger === 1 && added.length === 0 && numbers.length === 0 && cheaper === 1) return spell.effects;
  const own = (Array.isArray(spell.effects) ? spell.effects : []).map((e: any) => {
    let out = e;
    for (const r of numbers) {
      const key = String(r.number);
      // (a second heal in need, and what else a spell can do without a number of its own, is there only with the talent)
      if (Number.isFinite(Number(out?.[key])) || ((key === "second" || key === "unused") && e?.type === "heal_below") || (key === "gone" && e?.type === "delay_damage") || (key === "more" && e?.type === "overheal")) {
        const value = (Number(out[key]) || 0) + (Number(r.value) || 0);
        // (what is over before the time taken off it, like the flash of a hit, stays as it is)
        if (key === "duration" && (value <= 0 || e.type === "visual")) continue;
        out = { ...out, [key]: Math.max(0, Number(value.toFixed(2))) };
      }
    }
    if (e?.type === "health_cost" && cheaper !== 1) return { ...out, value: TIMES(out.value, cheaper) };
    if (stronger === 1 || !SIDE_EFFECTS.has(e?.type) || !Number(e.value)) return out;
    const value = TIMES(out.value, Math.max(0, stronger));
    return { ...out, value: e.type === "slow" ? Math.min(MOST_SLOW, value) : AT_MOST_ALL.has(e.type) ? Math.min(100, value) : value };
  });
  // (an area that stays gives its effects anew each second: the area lasts longer, not they)
  const lasts = longer !== 1 && !(Number(spell.ground_duration) > 0);
  // (a change of a stat the spell changes already adds to it: given apart, the later would take the place of the earlier)
  const apart = added.filter((e: any) => {
    const at = e.type === "modifier" && !e.when ? own.findIndex((o: any) => o?.type === "modifier" && o.stat === e.stat && (o.who || "") === (e.who || "") && Number(o.value)) : -1;
    if (at >= 0) own[at] = { ...own[at], value: Number(((Number(own[at].value) || 0) + (Number(e.value) || 0)).toFixed(2)) };
    return at < 0;
  });
  // (two that make up for each other leave nothing)
  const gone = (e: any) => e?.type === "modifier" && e.value === 0 && !modifierStat(e.stat)?.flag;
  return [...own, ...apart].filter((e: any) => !gone(e)).map((e: any) => (lasts && Number(e?.duration) > 0 ? lastingLonger(e, longer) : e));
}

/** An effect that lasts longer. What does not make a whole tick more is spread over the ticks there are. */
function lastingLonger(e: any, longer: number): any {
  const duration = TIMES(e.duration, longer), every = Number(e.interval) || 0;
  if (!(every > 0)) return { ...e, duration };
  const ticks = Math.floor(duration / every + 1e-9), had = Math.floor(Number(e.duration) / every + 1e-9);
  return { ...e, duration, ...(ticks > 0 && had > 0 ? { value: TIMES(e.value, (had * longer) / ticks) } : {}) };
}

/**
 * What makes a spell one that is cast while walking: always, while another spell runs on its caster, or after one that
 * made it ready for that. The client is told what it waits for; whether it is so now, the server says at each cast.
 */
function walksWith(player: any, name: string, spell: any): { can_move: unknown; walk_during?: string[] } | null {
  const same = (other: unknown) => String(other ?? "").toLowerCase() === name.toLowerCase();
  const heals = Number(spell.cast_time) > 0 && Number(spell.damage) < 0;
  const rules = talentRules(player);
  const walks = rules.filter((r) => r.type === "spell_walk" && same(r.spell));
  const after = rules.filter((r) => r.type === "spell_then" && r.does === "walk" && (r.cast ? same(r.cast) : heals));
  if (!walks.length && !after.length) return null;
  const now = walks.some((r) => !r.during || hasOf(player, String(r.during))) || (after.length > 0 && readiedFor(player, name).some((r) => r.gives === "walk"));
  const during = [...walks.filter((r) => r.during).map((r) => String(r.during)), ...after.map((r) => String(r.spell))];
  return { can_move: now ? 1 : spell.can_move, ...(during.length ? { walk_during: during } : {}) };
}

/** A spell as this player casts it: its cost, times, reach and effects with their talents. Its strength is `spellStrength`. */
export function asCastBy<T extends Record<string, any>>(player: any, name: string, spell: T): T {
  const out = withTalents(player, name, spell);
  const given = (gives: string) => readiedFor(player, name).reduce((sum, r) => sum + (r.gives === gives ? r.value : 0), 0);
  const cheaper = Number(out.mana) > 0 ? given("cost") : 0, further = 1 + given("range") / 100;
  const waits = Number(out.cooldown) > 0 ? cooldownNow(player, name) : 1;
  if (!(cheaper > 0) && further === 1 && waits === 1) return out;
  return {
    ...out, ...(waits !== 1 ? { cooldown: TIMES(out.cooldown, waits) } : {}), ...(cheaper > 0 ? { mana: TIMES(out.mana, Math.max(0, 1 - cheaper / 100)) } : {}),
    ...(further !== 1 ? { range: Math.round((Number(out.range) || 0) * further), ...(Number(out.aoe_radius) > 0 ? { aoe_radius: Math.round(Number(out.aoe_radius) * further) } : {}) } : {}),
  };
}

/** What runs on a player makes of the cooldown of a spell: it is multiplied by this. */
export const cooldownNow = (player: any, name: string): number =>
  Math.max(0, 1 - readiedFor(player, name).reduce((sum, r) => sum + (r.gives === "cooldown" ? r.value : 0), 0) / 100) * modifierFactor(player, "cooldowns");

function withTalents<T extends Record<string, any>>(player: any, name: string, spell: T): T {
  const walking = walksWith(player, name, spell);
  if (!talentRules(player).some((rule) => String(rule.spell ?? "").toLowerCase() === name.toLowerCase())) return walking ? { ...spell, ...walking } : spell;
  const less = (type: string) => Math.max(0, 1 - sum(player, type, "spell", name) / 100);
  const more = (type: string) => 1 + sum(player, type, "spell", name) / 100;
  const longer = more("spell_duration"), further = more("spell_range");
  return {
    ...spell,
    ...walking,
    mana: TIMES(spell.mana, less("spell_cost")), cooldown: TIMES(spell.cooldown, less("spell_cooldown")), cast_time: TIMES(spell.cast_time, less("spell_cast")),
    // (one for its caster alone gets a range, and with it friends to cast it on)
    range: Number(spell.range) > 0 ? TIMES(spell.range, further, 0) : sum(player, "spell_reach", "spell", name) || spell.range, aoe_radius: TIMES(spell.aoe_radius, further, 0), ground_duration: TIMES(spell.ground_duration, longer),
    effects: effectsWith(player, name, spell, longer),
  };
}

/** A spell book with each spell as this player casts it. */
export function bookOf(player: any, book: Record<string, any>): Record<string, any> {
  if (!talentRules(player).some((rule) => rule.spell)) return book;
  const out: Record<string, any> = Object.create(null);
  for (const [name, spell] of Object.entries(book)) {
    out[name] = asCastBy(player, name, spell);
    const strength = spellStrength(player, name);
    if (strength !== 1) out[name] = { ...out[name], damage: Math.round((Number(spell.damage) || 0) * strength) };
  }
  return out;
}
