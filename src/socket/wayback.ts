import assetCache from "../services/assetCache";
import cooldownManager from "../services/cooldownmanager";
import playerCache from "../services/playermanager";
import { addCarried, carriedBy, endModifier, modifiersOf } from "../systems/modifiers";
import { areaOf, moveZone } from "../systems/groundaoe";
import { effectsOf } from "../systems/spellpower";
import { firstRank } from "../systems/spellranks";
import { talentRules } from "../systems/talents";
import { broadcastEffectsUpdate } from "../systems/spelleffects";
import { getIconUrl } from "../modules/spriteSheetManager";
import { packetManager } from "./packet_manager";

// Cooldowns that end before their time, and the spell that is cast twice: once to mark a spot, and once to be back there.

/** Tells a player what is left of a spell's cooldown (ms). 0: it is ready. */
function tellCooldown(player: any, spell: string, remaining: number): void {
  if (player?.wt?.readyState !== 1) return;
  for (const packet of packetManager.spellCooldown({ spell, remaining: Math.max(0, Math.round(remaining)) })) player.wt.send(packet);
}

/** All ranks of a spell share the cooldown of its first. */
async function cooldownIdOf(name: string): Promise<number | null> {
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  return firstRank(list, name)?.id ?? null;
}

/** Tells a player what is left of the cooldown of a spell they cast, when it is not what the spell says. */
export async function tellLeft(player: any, spell: string): Promise<void> {
  const id = await cooldownIdOf(spell);
  if (id !== null) tellCooldown(player, spell, (player.spellCooldowns?.[id] ?? 0) - performance.now());
}

/** A spell of the player's is ready again at once. */
export async function readyAgain(caster: any, spell: string): Promise<void> {
  const id = await cooldownIdOf(spell);
  const live = playerCache.get(caster.id) ?? caster;
  if (id === null) return;
  for (const p of new Set([caster, live])) if (p.spellCooldowns) delete p.spellCooldowns[id];
  cooldownManager.deleteCooldown(live.username, id);
  tellCooldown(live, spell, 0);
}

/** What is left of the cooldown of a spell of the player's is so many seconds shorter. */
export async function sooner(caster: any, spell: string, seconds: number): Promise<void> {
  const id = await cooldownIdOf(spell);
  const live = playerCache.get(caster.id) ?? caster;
  const ends = id === null ? 0 : live.spellCooldowns?.[id] ?? 0;
  const left = ends - performance.now() - seconds * 1000;
  if (id === null || !(ends > performance.now()) || !(seconds > 0)) return;
  if (left <= 0) return readyAgain(caster, spell);
  for (const p of new Set([caster, live])) if (p.spellCooldowns) p.spellCooldowns[id] = performance.now() + left;
  cooldownManager.setCooldown(live.username, id, performance.now() + left);
  tellCooldown(live, spell, left);
}

/** Uses of a spell with more than one before its cooldown, since that began to run. */
const uses = new Map<string, { used: number; until: number }>();
/** A spell with `more` casts before its cooldown was let go: while there are some left, it is ready again. */
export async function countUse(caster: any, spell: SpellData, more: number): Promise<void> {
  const key = `${caster.id}|${spell.name.toLowerCase()}`, now = performance.now();
  if (uses.size > 5000) for (const [k, u] of uses) if (u.until <= now) uses.delete(k);
  const before = uses.get(key);
  const used = (before && before.until > now ? before.used : 0) + 1;
  if (used > more) uses.delete(key);
  else {
    uses.set(key, { used, until: before && before.until > now ? before.until : now + (Number(spell.cooldown) || 0) * 1000 });
    await readyAgain(caster, spell.name);
  }
}

const GATHER = "gather";
const gatherOf = (player: any, spell: string) => carriedBy(player, GATHER).find(({ on }) => on.spell === spell);
/** What a spell gave its caster that casting it again ends. */
const endedBy = (player: any, spell: SpellData) =>
  Array.isArray(spell.effects) && spell.effects.some((e) => e?.type === "ends_again") ? modifiersOf(player).find((m) => m.spell === spell.name) : undefined;
/** Whether a cast of the spell ends it: what it gathered, for who has the talent for it, or what it gave its caster. */
export const endsEarly = (player: any, spell: SpellData): boolean =>
  talentRules(player).some((r) => r.type === "spell_again" && String(r.spell).toLowerCase() === spell.name.toLowerCase()) && !!gatherOf(player, spell.name) || !!endedBy(player, spell);

/** Lets go what a spell gathered (aftermath.ts strikes with it), or ends what it gave. The cooldown runs on. */
export function endGather(player: any, spell: SpellData, cooldownId: number): void {
  const on = gatherOf(player, spell.name)?.on ?? endedBy(player, spell);
  if (!on) return;
  endModifier(player, on.id);
  tellCooldown(player, spell.name, (player.spellCooldowns?.[cooldownId] ?? 0) - performance.now());
}

/** Tells the client that a spell can be cast although its cooldown runs, and of the cooldown again when that is over. */
export async function openFor(player: any, spell: string, seconds: number): Promise<void> {
  const id = await cooldownIdOf(spell);
  tellCooldown(player, spell, 0);
  setTimeout(() => {
    const live = playerCache.get(player.id);
    if (live && id !== null && !gatherOf(live, spell)) tellCooldown(live, spell, (live.spellCooldowns?.[id] ?? 0) - performance.now());
  }, seconds * 1000 + 300);
}

const movesArea = (player: any, spell: SpellData): boolean => talentRules(player).some((r) => r.type === "spell_moves" && String(r.spell).toLowerCase() === spell.name.toLowerCase());

/** Whether a cast of the spell moves its area: for who has the talent for it, while the area stays and the cooldown runs. */
export const canMoveArea = (player: any, spell: SpellData, cooldownId: number): boolean =>
  (player.spellCooldowns?.[cooldownId] ?? 0) > performance.now() && movesArea(player, spell) && !!areaOf(player, spell.name);

/** Moves the area of a spell. */
export function moveArea(player: any, spell: SpellData, to: { x: number; y: number }): void {
  const zone = areaOf(player, spell.name);
  if (zone) moveZone(zone, to);
  tellCooldown(player, spell.name, 0);
}

/** An area that can be moved was laid: the client is told that the spell can be cast again while it stays. */
export async function openForMove(player: any, spell: SpellData): Promise<void> {
  if (!movesArea(player, spell)) return;
  const id = await cooldownIdOf(spell.name);
  tellCooldown(player, spell.name, 0);
  setTimeout(() => {
    const live = playerCache.get(player.id);
    if (live && id !== null && !areaOf(live, spell.name)) tellCooldown(live, spell.name, (live.spellCooldowns?.[id] ?? 0) - performance.now());
  }, (Number(spell.ground_duration) || 0) * 1000 + 300);
}

const WAY_BACK = "way_back";
const markOf = (player: any, spell: string) => carriedBy(player, WAY_BACK).find(({ on }) => on.spell === spell);

/** The caster leaves a mark where they stand. Until it is gone they can cast the spell again, whatever its cooldown. */
export async function markWayBack(caster: any, spell: SpellData, seconds: number, times = 1): Promise<void> {
  const at = caster.location?.position;
  if (!at || !(seconds > 0)) return;
  addCarried(caster, spell.name, {
    type: WAY_BACK, value: 0, casterId: String(caster.id), text: "Cast it again to be back at your mark", seconds,
    more: { x: at.x, y: at.y, map: caster.location.map, left: times },
  }, { icon: getIconUrl(spell.icon ?? null), particles: null });
  broadcastEffectsUpdate(caster);
  const id = await cooldownIdOf(spell.name);
  tellCooldown(caster, spell.name, 0);
  // (not used in time: the client is told of the cooldown that ran all along)
  setTimeout(() => {
    const live = playerCache.get(caster.id);
    if (live && id !== null && !markOf(live, spell.name)) tellCooldown(live, spell.name, (live.spellCooldowns?.[id] ?? 0) - performance.now());
  }, seconds * 1000 + 300);
}

/** Whether a cast of the spell brings the player back to a mark of it. */
export const hasWayBack = (player: any, spell: SpellData): boolean => effectsOf(spell, WAY_BACK).length > 0 && !!markOf(player, spell.name);

/** Takes the mark of a spell up: where it was, or null when it is on another map. */
export function takeWayBack(player: any, spell: SpellData, cooldownId: number): { x: number; y: number } | null {
  const mark = markOf(player, spell.name);
  if (!mark) return null;
  const { x, y, map } = mark.carried.more;
  if (--mark.carried.more.left > 0 && map === player.location?.map) {
    tellCooldown(player, spell.name, 0);
    return { x, y };
  }
  endModifier(player, mark.on.id);
  broadcastEffectsUpdate(player);
  tellCooldown(player, spell.name, (player.spellCooldowns?.[cooldownId] ?? 0) - performance.now());
  return map === player.location?.map ? { x, y } : null;
}
