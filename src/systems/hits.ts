import playerCache from "../services/playermanager";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { packetManager } from "../socket/packet_manager";
import { broadcastToAOIBestEffort } from "../socket/aoi";
import { Events } from "./events";
import { broadcastEffectsUpdate, consumeBarrier } from "./spelleffects";
import { carriedBy, endModifier, guardsAnswer, modifierFactor, modifierFlag, modifierPercent } from "./modifiers";
import { setting } from "./gamesettings/store";
import { hurtByPlayer, lostTo, rememberAttacker, rememberDamage, rememberPlayerDamage, type From } from "./selfstate";
import { leechPercent, whenPercent } from "./spellpower";
import { tiesOf } from "./ties";
import { duelClamp, duelShields, noteDuelAttack } from "./duels";

// What becomes of damage on its way to a player's health, and healing that is not a heal spell's own.

let partyStats: ((player: any) => void) | null = null;
/** Sends a player's stats to their party, wherever they are; set by the receiver. */
export const setHitPartyStats = (fn: typeof partyStats): void => { partyStats = fn; };

/** Whose damage it is. Damage over time and areas on the ground are nobody's blow: they are not answered. */
export interface HitFrom extends From {
  periodic?: boolean;
  /** A part of other damage that was passed on: it is not shared, put off or written down again. */
  passed?: boolean;
  /** It was done to the body they left: what protects them where they are does not count. */
  body?: boolean;
  /** It was a critical hit. */
  crit?: boolean;
}

export interface TakenHit {
  /** What the hit was worth against this player: the number shown. */
  damage: number;
  /** Of it, what shields took. */
  absorbed: number;
  /** Of it, what health loses. */
  toHealth: number;
}

/** What follows damage to a player once it has landed: links, answers, heals in need; set by aftermath.ts. */
let onTaken: ((target: any, damage: number, from: HitFrom | null, toHealth: number) => void) | null = null;
export const setOnTaken = (fn: typeof onTaken): void => { onTaken = fn; };

/** What those linked to somebody else lose of their damage, in percent; set by aftermath.ts. */
let weakened: (target: any, from: HitFrom | null) => number = () => 0;
export const setWeakened = (fn: typeof weakened): void => { weakened = fn; };

/** Less damage the lower the health, and more the longer a spell is kept going. */
function byItself(target: any, now: number = Date.now()): number {
  const low = Math.min(100, modifierPercent(target, "hurt_low", now));
  const missing = 1 - Math.min(1, Math.max(0, (Number(target.stats?.health) || 0) / Math.max(1, Number(target.stats?.total_max_health) || 1)));
  const grown = carriedBy(target, "keeps_going", now).reduce((sum, { carried }) => sum + carried.value * Math.floor((now - carried.more.since) / 1000), 0);
  return (1 - (low > 0 ? (low * missing) / 100 : 0)) * (1 + grown / 100);
}

/** The minions of a player that can take a part of a hit, and how one takes it; set by the minions. */
export interface MinionShield { count(ownerId: string, of?: string): number; hurt(ownerId: string, amount: number, from: HitFrom | null, of?: string): void }
let minions: MinionShield | null = null;
export const setMinionShield = (shield: MinionShield | null): void => { minions = shield; };

/** Damage of a player that comes later instead of now; set by aftermath.ts. */
let putOff: ((target: any, spell: string, amount: number, seconds: number, fromId?: string) => void) | null = null;
export const setPutOff = (fn: typeof putOff): void => { putOff = fn; };

/** What a heal is worth on this player: what runs on them, and less while they fight other players. */
export const healingFactor = (target: any): number => {
  const percent = setting("pvpHealingPercent");
  return modifierFactor(target, "healing_taken") * (percent < 100 && hurtByPlayer(target, setting("pvpHealingSeconds")) ? percent / 100 : 1);
};
export const healingTaken = (target: any, amount: number): number => Math.round(amount * healingFactor(target));

/** Whether damage is another player's: a creature's comes under the name of one, and what was put off is one's own. */
const fromPlayer = (target: any, from: HitFrom | null): from is HitFrom => !!from && from.id !== String(target.id) && !/^(creature|c):/.test(from.id);

/** What health loses to one other player, once that is more than the most it may in a few seconds. */
function withinLimit(target: any, from: HitFrom, toHealth: number): number {
  const percent = setting("pvpBurstPercent");
  if (!(percent > 0)) return toHealth;
  const most = (Math.max(1, Number(target.stats?.total_max_health) || 1) * percent) / 100;
  const free = Math.max(0, most - lostTo(target, from.id, setting("pvpBurstSeconds")));
  return toHealth <= free ? toHealth : Math.round(free + ((toHealth - free) * setting("pvpBurstRestPercent")) / 100);
}

/** Lands a part of a hit on somebody else who takes it for the player; set by aftermath.ts. */
let passOn: ((other: any, amount: number, from: HitFrom | null, spell: string) => void) | null = null;
export const setPassOn = (fn: typeof passOn): void => { passOn = fn; };

/** Who shares damage under one cast: by its caster and spell. */
const together = new Map<string, Set<string>>();
export function joinShare(player: any, spell: string, casterId: string): void {
  const key = `${casterId}|${spell}`;
  together.set(key, (together.get(key) ?? new Set()).add(String(player.id)));
}
function sharingWith(target: any, spell: string, casterId: string): any[] {
  const key = `${casterId}|${spell}`, all = together.get(key);
  const out: any[] = [];
  for (const id of all ?? []) {
    const p = playerCache.get(id);
    if (!p || !carriedBy(p, "share_damage").some(({ on, carried }) => on.spell === spell && carried.casterId === casterId)) all!.delete(id);
    else if (p !== target && String(p.id) !== String(target.id) && !p.isDead && !p.isGhost && p.stats?.health > 0 && p.location?.map === target.location?.map) out.push(p);
  }
  if (!all?.size) together.delete(key);
  return out;
}

/** What an area of their own party takes off a hit from outside of it, in percent; set by groundaoe.ts. */
let sheltered: (target: any, from: HitFrom | null) => number = () => 0;
export const setSheltered = (fn: typeof sheltered): void => { sheltered = fn; };

/** Uses up what refuses the next harmful spell on a player. False when nothing does. */
export function refuses(target: any): boolean {
  const [ward] = carriedBy(target, "refuse_spell");
  if (ward) endModifier(target, ward.on.id);
  return !!ward;
}

/** Whether a player whose chance to hit is reduced misses. */
export function misses(attacker: any): boolean {
  const less = -modifierPercent(attacker, "hit_chance");
  return less > 0 && Math.random() * 100 < less;
}

/** Those who were saved from death a moment ago: nothing that lands with that blow kills them. */
const saved = new WeakSet<object>();
/** What health may lose at most: something may keep the player from dying of it. */
export function survives(target: any, toHealth: number): number {
  const health = Math.round(Number(target.stats?.health) || 0);
  if (!(toHealth > 0) || toHealth < health) return toHealth;
  const most = Math.max(0, health - 1);
  if (modifierFlag(target, "no_death") || saved.has(target)) return most;
  const [saver] = health > 0 ? carriedBy(target, "saves") : [];
  if (!saver) return toHealth;
  saved.add(target);
  endModifier(target, saver.on.id);
  // Once the hit has landed.
  setImmediate(() => {
    saved.delete(target);
    if (target.isDead || target.isGhost || !(target.stats.health > 0)) return;
    restore(target, Math.round((target.stats.total_max_health * saver.carried.value) / 100) - target.stats.health, playerCache.get(saver.carried.casterId) ?? null, saver.on.spell);
  });
  return most;
}

/** The part of a hit others take for the player. */
function sharedOut(target: any, amount: number, from: HitFrom | null): number {
  let out = 0;
  // One whom a duel keeps out of this hit takes no part of it: it would be refused there, and be nobody's (duels.ts).
  const mayTake = (other: any): boolean => !from || !duelShields(from.id, other.id);
  for (const { on, carried } of carriedBy(target, "share_damage")) {
    const part = (amount * Math.min(100, carried.value)) / 100;
    if (carried.more?.with === "linked") {
      // (the links themselves pass it on: aftermath.ts)
      if (tiesOf(String(target.id), "link").some((t) => t.target.startsWith("c:") || !duelShields(target.id, t.target))) out += part;
    } else if (carried.more?.with === "party") {
      const others = sharingWith(target, on.spell, carried.casterId).filter(mayTake), each = part / (others.length + 1);
      for (const other of others) passOn?.(other, each, from, on.spell);
      out += each * others.length;
    } else if (carried.more?.with === "caster") {
      const other = playerCache.get(carried.casterId);
      if (!other || other.isDead || other.isGhost || String(other.id) === String(target.id) || String(other.location?.map) !== String(target.location?.map) || !mayTake(other)) continue;
      passOn?.(other, part, from, on.spell);
      out += part;
      // (its last hit ends it once this one has landed)
      if (carried.more.left > 0 && --carried.more.left === 0) setImmediate(() => { endModifier(target, on.id); });
    } else if (minions?.count(String(target.id), carried.more?.of)) {
      minions.hurt(String(target.id), part, from, carried.more?.of);
      out += part;
    }
  }
  return Math.min(amount, out);
}

/** The percent a player's Resilience takes off what other players do to them. */
export function resilienceOf(target: any): number {
  const has = Number(target.stats?.stat_resilience) || 0;
  return has > 0 ? Math.min(setting("resilienceMaxPercent"), has / setting("resiliencePerPercent")) : 0;
}

/** Told what a shield gives back to who struck it; set by aftermath.ts. */
let onReturned: ((target: any, strikerId: string, amount: number, spell: string) => void) | null = null;
export const setOnReturned = (fn: typeof onReturned): void => { onReturned = fn; };

/**
 * A hit on a player, after avoidance and armor: what runs on them makes it more or less, their shields take of it, and
 * what is meant to answer a hit does. The caller takes `toHealth` off. A heal (below 0) is worth what it is on them.
 */
export function takeHit(target: any, amount: number, from: HitFrom | null = null): TakenHit {
  if (amount < 0) {
    // Nobody outside a duel heals one of its two.
    if (from && duelShields(from.id, target.id, false)) return { damage: 0, absorbed: 0, toHealth: 0 };
    const healed = healingTaken(target, -amount);
    return { damage: -healed, absorbed: 0, toHealth: -healed };
  }
  if (!(amount > 0)) return { damage: amount, absorbed: 0, toHealth: amount };
  // A duel keeps out every blow that has no part in it, before a shield is spent on it (duels.ts).
  if (from && duelShields(from.id, target.id)) return { damage: 0, absorbed: 0, toHealth: 0 };
  if (from) noteDuelAttack(from.id, target.id);
  const passed = !!from?.passed;
  if (from && !from.periodic && !passed && from.id !== String(target.id)) rememberAttacker(target, from.id);
  let worth = modifierFlag(target, "no_damage") && !from?.body ? 0 : amount * modifierFactor(target, "damage_taken") * (from?.crit ? modifierFactor(target, "crit_taken") : 1) * Math.max(0, 1 + whenPercent(target, "damage_taken", from) / 100) * (1 - Math.min(100, passed ? 0 : sheltered(target, from)) / 100) * byItself(target) * (1 - Math.min(100, weakened(target, from)) / 100);
  if (!passed && worth > 0 && fromPlayer(target, from)) worth *= 1 - resilienceOf(target) / 100;
  const whole = worth;
  if (!passed && worth > 0) worth -= sharedOut(target, worth, from);
  let damage = Math.round(worth);
  const absorbed = consumeBarrier(target, damage, passed ? undefined : (amount, spell) => { if (from) onReturned?.(target, from.id, amount, spell); });
  if (absorbed > 0) broadcastEffectsUpdate(target);
  let toHealth = damage - absorbed;
  if (fromPlayer(target, from)) {
    const left = withinLimit(target, from, toHealth);
    damage -= toHealth - left;
    toHealth = left;
    rememberPlayerDamage(target, from.id, toHealth);
  }
  if (!passed && toHealth > 0) {
    for (const { on, carried } of carriedBy(target, "delay_damage")) {
      const later = Math.min(toHealth, Math.round((toHealth * carried.value) / 100));
      if (!(later > 0) || !putOff) continue;
      const comes = Math.round(later * (1 - (Number(carried.more?.gone) || 0) / 100));
      // (whose hit it was goes along: a duel that ends takes back what its two still owe each other, aftermath.ts)
      if (comes > 0) putOff(target, on.spell, comes, Number(carried.more?.over) || 1, from?.id);
      toHealth -= later;
      damage -= later;
    }
  }
  toHealth = survives(target, toHealth);
  if (from) {
    // Between the two of a duel health never loses its last point.
    const kept = duelClamp(from.id, target, toHealth);
    damage -= toHealth - kept;
    toHealth = kept;
  }
  if (damage > 0) {
    rememberDamage(target, damage);
    const answers = passed ? [] : guardsAnswer(target);
    if (answers.length) {
      // Once the hit has landed: it heals who is still standing.
      setImmediate(() => {
        for (const a of answers) healPlayer(target, a.heal, playerCache.get(a.casterId) ?? null, a.spell);
        broadcastEffectsUpdate(target);
      });
    }
  }
  if (whole > 0) onTaken?.(target, whole, from, toHealth);
  return { damage, absorbed, toHealth };
}

/** How much of a heal a player who missed `missing` health got: what goes past full health is not in it. */
export const restoredOf = (healing: number, missing: number): number => Math.max(0, Math.min(healing, Math.round(missing)));

/** Heals a player outside a heal spell (a drain, an answer to a hit, a share of damage over time). What it restored. */
export function healPlayer(target: any, amount: number, caster: any, source: string): number {
  return restore(target, healingTaken(target, amount), caster, source);
}

function restore(target: any, healing: number, caster: any, source: string): number {
  if (!target?.stats || target.isDead || target.isGhost || !(target.stats.health > 0) || healing <= 0) return 0;
  const before = target.stats.health;
  target.stats.health = Math.round(Math.min(before + healing, target.stats.total_max_health));
  const healed = Math.max(0, target.stats.health - before);
  if (healed <= 0) return 0;
  try {
    listener.emit(Events.PLAYER_HEALED, { caster: caster || target, target, amount: healed, source } as any);
    broadcastToAOIBestEffort(target, packetManager.updateStats({ id: caster?.id ?? target.id, target: target.id, stats: target.stats, isCrit: false, damage: -healed }));
    partyStats?.(target);
  } catch (error) {
    log.error(`A heal of ${target.username} was not shown: ${error}`);
  }
  return healed;
}

/** The share of a tick of damage over time that heals who cast it. */
export function leech(casterId: string, dealt: number, source: string): void {
  if (!(dealt > 0)) return;
  const caster = playerCache.get(casterId);
  const percent = caster ? leechPercent(caster) : 0;
  if (percent > 0) healPlayer(caster, (dealt * percent) / 100, caster, source);
}

/** A share of the damage a player deals that heals them, while a spell gives it to them. */
export function leechAll(caster: any, dealt: number): void {
  const percent = caster && dealt > 0 ? modifierPercent(caster, "damage_leech") : 0;
  if (percent > 0) healPlayer(caster, (dealt * percent) / 100, caster, "damage_leech");
}
