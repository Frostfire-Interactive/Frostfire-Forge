import { matchIdOf } from "./battlegrounds/sides";
import { byName } from "../modules/lookup";
import log from "../modules/logger";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import assetCache from "../services/assetCache";
import { atomically } from "../services/batch";
import { packetManager } from "../socket/packet_manager";
import { needCharacterId } from "./characterids";
import classes, { sendSpellBook } from "./classes";
import currency from "./currency";
import { isCopyKey } from "./dungeons/copykey";
import { Events, listener } from "./events";
import { setting } from "./gamesettings/store";
import spells from "./spells";
import { firstRank } from "./spellranks";
import subclasses, { subclassesReady } from "./subclasses";
import { buildOf, keepBuild, pointsAt, savingBuild } from "./talents";
import { allowedPicks, parsePicks, samePicks, spellsOf, spent, takesBack, type TalentNode, type TalentOption } from "./talenttree";

// The talents of the Specialization window: what it shows of each tree, and applying a build a player planned in it.

const levelOf = (who: any): number => Number(who?.stats?.level) || 1;
const send = (who: any, packets: any[]) => {
  if (who?.wt?.readyState !== 1) return;
  try { for (const p of packets) who.wt.send(p); } catch { /* closing */ }
};
const notify = (who: any, message: string) => send(who, packetManager.notify({ message }));

/** What the window shows: every tree of the character's class, the build it has of each and the points for one. */
export async function talentView(who: any) {
  const all = ((await assetCache.get("spells")) as SpellData[] | null) || [];
  const named = (name: unknown) => byName(all, String(name));
  const shown = (o: TalentOption) => {
    const taught = named(o.spells[0]?.spell);
    // Without an icon of its own: that of the spell it teaches or is about.
    const icon = o.icon ?? taught?.icon ?? named(o.rules.find((r) => r.spell)?.spell)?.icon ?? null;
    return {
      name: o.name, text: o.text, icon: getSpriteUrl(icon),
      spell: taught ? { name: firstRank(all, taught.name)?.name ?? taught.name, level: o.spells[0]!.level, description: String(taught.description ?? "") } : null,
    };
  };
  const trees = [];
  for (const s of await subclasses.of(who?.characterClass)) {
    if (s.talents.nodes.length === 0) continue;
    trees.push({
      id: s.id, name: s.name, gates: s.talents.gates, picks: await buildOf(who.username, s, levelOf(who)),
      nodes: s.talents.nodes.map((n: TalentNode) => ({ id: n.id, row: n.row, column: n.column, ranks: n.ranks, needs: n.needs, options: n.options.map(shown) })),
    });
  }
  return { current: subclasses.held(who)?.id ?? null, level: setting("talentLevel"), points: pointsAt(levelOf(who)), changeCost: setting("talentChangeCost"), trees };
}

export async function sendTalents(who: any): Promise<void> {
  if (!who?.username) return;
  send(who, packetManager.talents(await talentView(who)));
}

/** Why a character cannot change its talents now, or null. */
export function talentRefusal(who: any, now: number = Date.now()): string | null {
  if (who.isDead || who.isGhost) return "You cannot do that while dead.";
  if (who.combat) return "You cannot do that in combat.";
  if (isCopyKey(String(who.location?.map ?? ""))) return matchIdOf(who.username) ? "You cannot do that in a battleground." : "You cannot do that in a dungeon or raid.";
  if ((who.stunnedUntil ?? 0) > now) return "You cannot do that while stunned.";
  if (who.casting) return "You are already casting.";
  return null;
}

/**
 * Makes the spells of a character those of its class, its subclass and its talents: learns what is missing and forgets what
 * only a talent it does not have teaches. `learned` holds what is new.
 */
export async function settleTalentSpells(username: string, classId: unknown, level: number, subclassId: unknown): Promise<{ learned: string[]; forgot: boolean }> {
  const own = await classes.get(classId);
  const trees = await subclasses.of(classId);
  const held = trees.find((s) => s.id === subclassId) ?? null;
  let forgot = false;
  if (own && trees.some((s) => s.talents.nodes.some((n) => n.options.some((o) => o.spells.length)))) {
    const kept = new Set([...own.spells, ...(held?.spells ?? []), ...(held ? spellsOf(held.talents, await buildOf(username, held, level)) : [])].map((e) => e.spell.toLowerCase()));
    const taught = new Set(trees.flatMap((s) => s.talents.nodes.flatMap((n) => n.options.flatMap((o) => o.spells.map((e) => e.spell.toLowerCase())))));
    for (const spell of await spells.listLearned(username)) {
      if (!taught.has(spell.toLowerCase()) || kept.has(spell.toLowerCase())) continue;
      await spells.unlearnSpell(username, spell);
      forgot = true;
    }
  }
  return { learned: await classes.learnUpTo(username, classId, level, subclassId), forgot };
}

/** `changed`: the player's stats, and what others see of them, are worked out anew. */
export interface TalentHooks { changed(who: any): Promise<void> | void }

const applying = new Set<string>();

/** Takes a build a player planned as theirs, if their tree allows all of it. */
export async function applyTalents(who: any, sent: any, hooks: TalentHooks): Promise<void> {
  if (!subclassesReady() || !who?.username) return;
  const name = String(who.username).toLowerCase();
  if (applying.has(name)) return;
  applying.add(name);
  try {
    const held = subclasses.held(who);
    const picks = parsePicks(sent?.picks);
    const refused = !held || held.id !== Number(sent?.id) ? "Those are not the talents of your specialization." : talentRefusal(who);
    if (refused || !held) return notify(who, refused ?? "");
    const level = levelOf(who);
    if (!samePicks(allowedPicks(held.talents, picks, pointsAt(level)), picks)) return notify(who, "Those talents have changed. Look at them again.");
    const before = await buildOf(name, held, level);
    if (samePicks(before, picks)) return;

    const cost = takesBack(before, picks) ? setting("talentChangeCost") : 0;
    const characterId = await needCharacterId(name);
    let poor = false;
    await atomically([name], async (batch) => {
      if (cost > 0) {
        const has = await currency.heldIn(batch, name);
        if (has.copper + has.silver * 100 + has.gold * 10_000 < cost) { poor = true; return; }
        await currency.remove(name, { copper: cost % 100, silver: Math.floor(cost / 100) % 100, gold: Math.floor(cost / 10_000) }, batch);
      }
      batch.add(savingBuild(characterId, held.id, picks));
    });
    if (poor) return notify(who, "You cannot afford that.");

    await keepBuild(name, held.id, picks);
    who.talents = picks;
    await settleTalentSpells(name, who.characterClass, level, held.id);
    await sendSpellBook(who);
    if (cost > 0) send(who, packetManager.currency(await currency.get(name)));
    await hooks.changed(who);
    log.info(`${name} applied ${spent(picks)} talent points of ${held.name}`);
  } catch (error) {
    log.error(`${name} could not apply talents: ${error}`);
    notify(who, "That could not be done. Try again.");
  } finally {
    applying.delete(name);
    // (whatever came of it, the window shows what they have)
    await sendTalents(who).catch((error) => log.error(`The talents could not be shown to ${name}: ${error}`));
  }
}

// A level that brings a point says so, and the window counts it.
listener.on(Events.PLAYER_LEVEL_UP, async ({ player: who, level }: any) => {
  try {
    const held = subclasses.held(who);
    const reached = Number(level ?? who?.stats?.level) || 1;
    if (!held || held.talents.nodes.length === 0 || pointsAt(reached) <= pointsAt(reached - 1)) return;
    const left = pointsAt(reached) - spent(await buildOf(who.username, held, reached));
    await sendTalents(who);
    if (left > 0) notify(who, left === 1 ? "You have a talent point to spend." : `You have ${left} talent points to spend.`);
  } catch (error) {
    log.error(`The talent points of ${who?.username} could not be shown: ${error}`);
  }
});
