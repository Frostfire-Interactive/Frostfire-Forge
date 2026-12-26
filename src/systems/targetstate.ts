import type { CreatureInstance } from "./creatures/types";
import { aurasState, isStunned as creatureStunned } from "./creatures/auras";
import registry from "./creatures/registry";
import playerCache from "../services/playermanager";
import { dotDebuffs, dotsBy, dottedBy, hasHotBy } from "./dots";
import { carriersOf, isHarmfulModifier, modifiersOf } from "./modifiers";
import { getSlowsForPlayer, getStunsForPlayer, isStunned } from "./spelleffects";
import { resourceValue } from "./resources";
import { attackersNear } from "./selfstate";
import { NO_STATE, setCounter, type TargetState } from "./spellpower";
import { isUnder, tiesOn } from "./ties";

/** Whether a spell is on somebody: something it left there, or damage over time that counts as its own. */
const isOn = (target: string, casterId: string, dots: readonly { id: string }[], now: number) => (spell: string): boolean =>
  isUnder(target, casterId, spell, now) || dots.some((d) => d.id.toLowerCase() === spell.toLowerCase());

/** Whether somebody within `px` of a spot is under the caster's damage over time. */
const dotNear = (map: unknown, x: number, y: number, casterId: string, now: number) => (px: number): boolean => {
  const plain = String(map ?? "").replaceAll(".json", "");
  return registry.queryRadius(plain, x, y, px).some((c) => c.state !== "dead" && c.auras.dots.some((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now)) ||
    dottedBy(casterId, now).some((id) => {
      const at = playerCache.get(id)?.location;
      return !!at?.position && String(at.map).replaceAll(".json", "") === plain && Math.hypot(at.position.x - x, at.position.y - y) <= px;
    });
};

/** Whether a spot is in an area of a caster's, of one spell; set by groundaoe.ts. */
let areaAt: (map: unknown, at: { x: number; y: number }, casterId: string, spell: string, now: number) => boolean = () => false;
export const setAreaAt = (fn: typeof areaAt): void => { areaAt = fn; };
const inAreaOf = (map: unknown, at: { x: number; y: number } | undefined, casterId: string, now: number) => (spell: string): boolean => !!at && areaAt(map, at, casterId, spell, now);

/** How far somebody is from the caster (px). */
const farFrom = (casterId: string, at: { x: number; y: number } | undefined) => (): number => {
  const from = playerCache.get(casterId)?.location?.position;
  return from && at ? Math.hypot(from.x - at.x, from.y - at.y) : 0;
};

/** The caster's spells somebody is under, by their first ranks. */
export function spellsOn(target: string, casterId: string, dots: readonly { id: string }[], now: number = Date.now()): Set<string> {
  return new Set([...tiesOn(target, "under", now).filter((t) => t.casterId === casterId).map((t) => t.spell.toLowerCase()), ...dots.map((d) => d.id.toLowerCase())]);
}

/** How far around a player their damage over time is counted, and for how long a count holds. */
const COUNT_PX = 2000;
const COUNT_MS = 250;
const counted = new Map<string, { at: number; count: number }>();
/** How many enemies near a player are under their damage over time. */
export function dottedNear(player: any, now: number = Date.now()): number {
  const id = String(player?.id), at = player?.location?.position, last = counted.get(id);
  if (!at) return 0;
  if (last && now - last.at < COUNT_MS && now >= last.at) return last.count;
  const count = dottedBy(id, now).length + registry.queryRadius(String(player.location.map).replaceAll(".json", ""), at.x, at.y, COUNT_PX)
    .filter((c) => c.state !== "dead" && c.auras.dots.some((d) => d.amountPerTick > 0 && d.casterId === id && d.expiresAt > now)).length;
  counted.set(id, { at: now, count });
  return count;
}
const closeBy = new Map<string, { at: number; px: number; count: number }>();
/** How many enemies in the fight stand this near (px) to a player: creatures, and players who struck them a moment ago. */
export function closeEnemies(player: any, px: number, now: number = Date.now()): number {
  const id = String(player?.id), at = player?.location?.position, last = closeBy.get(id);
  if (!at) return 0;
  if (last && last.px === px && now - last.at < COUNT_MS && now >= last.at) return last.count;
  const plain = String(player.location.map).replaceAll(".json", "");
  const count = registry.queryRadius(plain, at.x, at.y, px).filter((c) => c.state === "combat" && !c.owner).length +
    attackersNear(player, now).filter((who) => {
      const there = playerCache.get(who)?.location;
      return !!there?.position && String(there.map).replaceAll(".json", "") === plain && Math.hypot(there.position.x - at.x, there.position.y - at.y) <= px;
    }).length;
  closeBy.set(id, { at: now, px, count });
  return count;
}
export const forgetCount = (playerId: string): void => { counted.delete(playerId); closeBy.delete(playerId); };
setCounter("dotted", (player) => dottedNear(player));
setCounter("carriers", (player, rule) => carriersOf(String(player?.id), "heal_below", String(rule.of ?? "")));
setCounter("resource", (player) => resourceValue(player));
setCounter("close", (player, rule) => closeEnemies(player, Number(rule.near) || 0));

/** How many harmful effects are on a player: what one spell left counts once. */
const harmsOn = (target: any, now: number): number => {
  const held = [...(getSlowsForPlayer(String(target.id)) ?? []), ...(getStunsForPlayer(String(target.id)) ?? [])].filter((e) => e.expiresAt > now).map((e) => String(e.spell));
  return new Set([...held, ...dotDebuffs(target).map((d) => d.spell), ...modifiersOf(target, now).filter(isHarmfulModifier).map((m) => m.spell)]).size;
};

/** What a player is in, as one caster's spells see it. */
export function stateOfPlayer(target: any, casterId: string, now: number = Date.now()): TargetState {
  if (!target?.stats) return NO_STATE;
  const theirs = dotsBy(target, casterId, now);
  return {
    slowed: (Number(target.slowMultiplier) || 1) < 1,
    stunned: isStunned(target, now),
    walking: !!target.moving,
    healthPct: (100 * (Number(target.stats.health) || 0)) / Math.max(1, Number(target.stats.total_max_health) || 1),
    myDot: theirs.length > 0, myDots: theirs.reduce((sum, d) => sum + d.stacks, 0), myHot: hasHotBy(target, casterId, now), dotted: dotDebuffs(target).some((d) => d.expiresAt > now),
    under: isOn(String(target.id), String(casterId), theirs, now),
    inArea: inAreaOf(target.location?.map, target.location?.position, String(casterId), now),
    far: farFrom(String(casterId), target.location?.position),
    mySpells: () => spellsOn(String(target.id), String(casterId), theirs, now).size,
    harms: () => harmsOn(target, now),
    nearMyDot: (px) => !!target.location?.position && dotNear(target.location.map, target.location.position.x, target.location.position.y, String(casterId), now)(px),
  };
}

/** What a creature is in. One held by another node shows only what is seen of it here. */
export function stateOfCreature(creature: CreatureInstance, casterId: string, now: number = Date.now()): TargetState {
  const healthPct = (100 * creature.health) / Math.max(1, creature.maxHealth);
  if (creature.remote) {
    const seen = (kind: string) => (creature.mirrorAuras ?? []).some((a: any) => a.kind === kind && a.expiresAt > now);
    return { slowed: seen("slow"), stunned: seen("stun"), walking: !!creature.move, healthPct, myDot: false, myDots: 0, myHot: false, far: farFrom(String(casterId), creature) };
  }
  const theirs = creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === String(casterId) && d.expiresAt > now);
  return {
    slowed: creature.auras.slows.some((s) => s.expiresAt > now),
    stunned: creatureStunned(creature.auras, now),
    walking: !!creature.move,
    healthPct,
    myDot: theirs.length > 0, myDots: theirs.reduce((sum, d) => sum + d.stacks, 0), myHot: false, dotted: creature.auras.dots.some((d) => d.amountPerTick > 0 && d.expiresAt > now),
    under: isOn(`c:${creature.id}`, String(casterId), theirs, now),
    inArea: inAreaOf(creature.map, creature, String(casterId), now),
    far: farFrom(String(casterId), creature),
    mySpells: () => spellsOn(`c:${creature.id}`, String(casterId), theirs, now).size,
    harms: () => new Set(aurasState(creature.auras, now).filter((a) => a.debuff).map((a) => a.spell)).size,
    nearMyDot: dotNear(creature.map, creature.x, creature.y, String(casterId), now),
  };
}
