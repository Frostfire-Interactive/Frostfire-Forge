import { matchIdOf } from "./battlegrounds/sides";
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import assetCache from "../services/assetCache";
import { atomically } from "../services/batch";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import { packetManager } from "../socket/packet_manager";
import { needCharacterId } from "./characterids";
import classes, { sendSpellBook } from "./classes";
import { sqlite } from "./columns";
import currency from "./currency";
import { isCopyKey } from "./dungeons/copykey";
import { Events, listener } from "./events";
import { setting } from "./gamesettings/store";
import player from "./player";
import { dropResource, sendResource } from "./resources";
import { asShown, firstRank } from "./spellranks";
import spells from "./spells";
import subclasses, { hotbarLeft, keepHotbarLeft, subclassesReady, type Subclass } from "./subclasses";
import { sendTalents, settleTalentSpells } from "./talentchoice";
import { buildOf } from "./talents";
import { spellsOf } from "./talenttree";

// A character of a class that has subclasses activates one from a level the game settings name, and may change it later.
// Until then it has the default one of its class, where the class names one.
// Each subclass has its own spells and its own hotbar.

const levelOf = (who: any): number => Number(who?.stats?.level) || 1;
const everySpell = async (): Promise<SpellData[]> => ((await assetCache.get("spells")) as SpellData[] | null) || [];

/**
 * The subclass a character has: the one saved for it, or else the default of its class, which is saved as given to it. One
 * that was deleted, or that is of another class, is none.
 */
export async function subclassFor(username: string, classId: unknown): Promise<number | null> {
  const name = String(username).toLowerCase();
  const own = await subclasses.get((await subclasses.choiceOf(name)).subclassId);
  if (own && own.class_id === classId) return own.id;
  const first = await subclasses.get((await classes.get(classId ?? undefined))?.default_subclass);
  if (!first || first.class_id !== classId) return null;
  try {
    await query("UPDATE characters SET subclass_id = ?, subclass_given = 1 WHERE id = ?", [first.id, await needCharacterId(name)]);
  } catch (error) {
    log.error(`${name} could not be given the default subclass ${first.name}: ${error}`);
    return null;
  }
  await subclasses.keepChoice(name, { classId: first.class_id, subclassId: first.id, given: true });
  return first.id;
}

/** What a change costs a character: one that never activated any has its first free. */
const costFor = async (who: any): Promise<number> =>
  subclasses.held(who) && !(await subclasses.choiceOf(String(who.username).toLowerCase())).given ? setting("subclassChangeCost") : 0;

/** What the subclass window shows, which opens by itself with `ask`. Null: the character's class has no subclasses. */
export async function subclassView(who: any, ask = false) {
  const options = await subclasses.of(who?.characterClass);
  if (options.length === 0) return null;
  const all = await everySpell();
  const unlockLevel = setting("subclassLevel");
  const current = subclasses.held(who)?.id ?? null;
  const unlocked = levelOf(who) >= unlockLevel;
  return {
    className: (await classes.get(who.characterClass))?.name ?? "",
    unlockLevel, unlocked, current,
    prompt: unlocked && (ask || current === null),
    activateSeconds: setting("subclassActivateSeconds"),
    changeCost: await costFor(who),
    options: options.map((s) => ({
      id: s.id, name: s.name, role: s.role, description: s.description, passiveName: s.passive_name, passive: s.passive_text,
      resource: s.resource ? { name: s.resource.name, max: s.resource.max, color: s.resource.color } : null,
      spells: s.spells.flatMap((e) => {
        const spell = all.find((x) => x.name === e.spell);
        // A higher rank of a spell is not another spell to the player.
        return !spell || spell.replaces ? [] : [{ name: asShown(all, spell).name, level: e.level, icon: getSpriteUrl(spell.icon ?? null), description: String(spell.description ?? "") }];
      }),
    })),
  };
}

const send = (who: any, packets: any[]) => {
  if (who?.wt?.readyState !== 1) return;
  try { for (const p of packets) who.wt.send(p); } catch { /* closing */ }
};
const notify = (who: any, message: string) => send(who, packetManager.notify({ message }));

/** Players told that they may activate one, by id of their connection. */
const toldUnlocked = new Set<string>();
listener.on(Events.PLAYER_DISCONNECT, (left: any) => { toldUnlocked.delete(String(left?.player?.id)); });

export async function sendSubclass(who: any, ask = false): Promise<void> {
  const view = await subclassView(who, ask);
  if (view?.unlocked) toldUnlocked.add(String(who.id));
  else toldUnlocked.delete(String(who.id));
  send(who, packetManager.subclass(view));
  sendResource(who);
}

/** Why a character cannot take this subclass now, or null. */
export function choiceRefusal(who: any, wanted: Subclass | null, now: number = Date.now()): string | null {
  if (!wanted || wanted.class_id !== who?.characterClass) return "That is not a subclass of yours.";
  if (subclasses.held(who)?.id === wanted.id) return `You are already ${wanted.name}.`;
  if (levelOf(who) < setting("subclassLevel")) return `You can activate a subclass at level ${setting("subclassLevel")}.`;
  if (who.isDead || who.isGhost) return "You cannot do that while dead.";
  if (who.combat) return "You cannot do that in combat.";
  if (isCopyKey(String(who.location?.map ?? ""))) return matchIdOf(who.username) ? "You cannot do that in a battleground." : "You cannot do that in a dungeon or raid.";
  if ((who.stunnedUntil ?? 0) > now) return "You cannot do that while stunned.";
  if (who.casting) return "You are already casting.";
  if (who.moving) return "You must stand still to do that.";
  return null;
}

/** A hotbar without the spells of the subclass left behind: what a subclass starts with the first time. */
export function hotbarWithout(saved: unknown, names: ReadonlySet<string>): Record<string, unknown> | null {
  let slots: any = saved;
  if (typeof saved === "string") {
    try { slots = JSON.parse(saved); } catch { return null; }
  }
  if (!slots || typeof slots !== "object") return null;
  return Object.fromEntries(Object.entries(slots).map(([slot, name]) => [slot, typeof name === "string" && names.has(name.toLowerCase()) ? null : name]));
}

const inCopper = (c: Currency) => c.copper + c.silver * 100 + c.gold * 10_000;

/** When a player last changed over; Infinity while they do. */
const switchedAt = new Map<string, number>();
/** A layout the client sent before it had the new one is on its way for no longer than this. */
const STALE_LAYOUT_MS = 750;

/** Whether a hotbar a client sends now is still the one of the subclass it left. */
export function sendsOldHotbar(username: unknown, now: number = Date.now()): boolean {
  const name = String(username).toLowerCase();
  const at = switchedAt.get(name);
  if (at === undefined) return false;
  if (now - at < STALE_LAYOUT_MS) return true;
  switchedAt.delete(name);
  return false;
}

/** Makes the character one of `next`: its cost, hotbars and spells. Answers what stopped it, or null. */
export async function becomeSubclass(who: any, next: Subclass): Promise<string | null> {
  const name = String(who.username).toLowerCase();
  const characterId = await needCharacterId(name);
  const before = subclasses.held(who);
  switchedAt.set(name, Infinity);
  try {
    return await switchTo(who, next, name, characterId, before);
  } finally {
    switchedAt.set(name, Date.now());
  }
}

async function switchTo(who: any, next: Subclass, name: string, characterId: number, before: Subclass | null): Promise<string | null> {
  const cost = await costFor(who);
  const all = await everySpell();
  const own = await classes.get(who.characterClass);
  const kept = new Set([...(own?.spells ?? []), ...next.spells].map((e) => e.spell.toLowerCase()));
  const left = [...(before?.spells ?? []), ...(before && who.talents ? spellsOf(before.talents, who.talents) : [])].map((e) => e.spell).filter((spell) => !kept.has(spell.toLowerCase()));
  const leftShown = new Set(left.map((spell) => String(firstRank(all, spell)?.name ?? spell).toLowerCase()));

  const inUse = (await player.getConfig(name))?.[0]?.hotbar_config ?? null;
  const stored = await hotbarLeft(name, next.id);
  const hotbar = stored ? hotbarWithout(stored, new Set()) : hotbarWithout(inUse, leftShown);

  let poor = false;
  await atomically([name], async (batch) => {
    if (cost > 0) {
      if (inCopper(await currency.heldIn(batch, name)) < cost) { poor = true; return; }
      await currency.remove(name, { copper: cost % 100, silver: Math.floor(cost / 100) % 100, gold: Math.floor(cost / 10_000) }, batch);
    }
    batch.add({ sql: "UPDATE characters SET subclass_id = ?, subclass_given = NULL WHERE id = ?", values: [next.id, characterId] });
    if (before) {
      const text = typeof inUse === "string" || inUse === null ? inUse : JSON.stringify(inUse);
      batch.kept(() => keepHotbarLeft(name, before.id, text));
      batch.add({
        sql: sqlite()
          ? "INSERT INTO subclass_hotbars (character_id, subclass_id, hotbar_config) VALUES (?, ?, ?) ON CONFLICT(character_id, subclass_id) DO UPDATE SET hotbar_config = excluded.hotbar_config"
          : "INSERT INTO subclass_hotbars (character_id, subclass_id, hotbar_config) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE hotbar_config = VALUES(hotbar_config)",
        values: [characterId, before.id, text],
      });
    }
  });
  if (poor) return "You cannot afford that.";

  await subclasses.keepChoice(name, { classId: who.characterClass, subclassId: next.id });
  dropResource(who);
  who.subclassId = next.id;
  if (hotbar) await player.saveHotBarConfig(name, hotbar);
  for (const spell of left) await spells.unlearnSpell(name, spell);
  who.talents = await buildOf(name, next, levelOf(who));
  await settleTalentSpells(name, who.characterClass, levelOf(who), next.id);
  await sendSpellBook(who);
  send(who, packetManager.hotbar({ hotbar }));
  await sendSubclass(who);
  await sendTalents(who);
  if (cost > 0) send(who, packetManager.currency(await currency.get(name)));
  return null;
}

/** What the socket layer does for a choice: the cast (the player as they are after it, or null when it broke), and who sees the change. */
export interface ChoiceHooks {
  cast(who: any, name: string, ms: number): Promise<any | null>;
  changed(who: any): Promise<void> | void;
}

const choosing = new Set<string>();

export async function chooseSubclass(who: any, id: unknown, hooks: ChoiceHooks): Promise<void> {
  if (!subclassesReady() || !who?.username) return;
  const name = String(who.username).toLowerCase();
  if (choosing.has(name)) return;
  choosing.add(name);
  try {
    const wanted = await subclasses.get(id);
    const refused = choiceRefusal(who, wanted);
    if (refused || !wanted) return notify(who, refused ?? "That is not a subclass of yours.");
    let now = who;
    const seconds = setting("subclassActivateSeconds");
    if (seconds > 0) {
      now = await hooks.cast(who, `Activating ${wanted.name} specialization...`, seconds * 1000);
      if (!now) return;
      const late = choiceRefusal(now, await subclasses.get(id));
      if (late) return notify(now, late);
    }
    const stopped = await becomeSubclass(now, wanted);
    if (stopped) return notify(now, stopped);
    await hooks.changed(now);
    log.info(`${name} activated the subclass ${wanted.name}`);
  } catch (error) {
    log.error(`${name} could not change subclass: ${error}`);
    notify(who, "That could not be done. Try again.");
  } finally {
    choosing.delete(name);
  }
}

/** What the client is told a character is. */
export interface CharacterRole { className: string; subclass: string | null; role: string | null }

/** Class, subclass and role of each of these characters, by name as given. */
export async function rolesOf(names: readonly string[]): Promise<Record<string, CharacterRole>> {
  const roles: Record<string, CharacterRole> = {};
  for (const name of names) {
    const choice = await subclasses.choiceOf(name);
    const own = await classes.get(choice.classId);
    if (!own) continue;
    const under = await subclasses.get(choice.subclassId);
    const valid = under?.class_id === own.id ? under : null;
    roles[name] = { className: own.name, subclass: valid?.name ?? null, role: valid?.role || null };
  }
  return roles;
}

/** The same of one character; null for one without a class. */
export const roleOfCharacter = async (name: string): Promise<CharacterRole | null> => (await rolesOf([name]))[name] ?? null;

// The choice opens by itself at its level, for one who has the default as well.
listener.on(Events.PLAYER_LEVEL_UP, ({ player: who, level }: any) => {
  if (who?.characterClass == null || (who.subclassId != null && toldUnlocked.has(String(who.id)))) return;
  if ((Number(level ?? who?.stats?.level) || 1) < setting("subclassLevel")) return;
  sendSubclass(who, true).catch((error) => log.error(`The subclasses could not be shown to ${who.username}: ${error}`));
});
