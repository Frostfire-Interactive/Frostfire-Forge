import playerCache from "../services/playermanager";
import { registerSpellEffect, registerEffectsPayloadProvider, broadcastEffectsUpdate, resolveParticleNames, cancelEffect, getVanishedEffectId } from "./spelleffects";
import { packetManager } from "../socket/packet_manager";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import { listener } from "../modules/event_bus";
import { Events, setPlayerCombat } from "./events";
import log from "../modules/logger";
import { withPeriodicBonus } from "./spellmath";
import { broadcastToAOIBestEffort } from "../socket/aoi";
import { isHeld } from "./cutsceneheld";
import { healingFactor, healPlayer, leech, restoredOf, takeHit } from "./hits";
import { armorOf, modifierFlag, setBroughtStats } from "./modifiers";
import { againstPlayers } from "./spellpower";
import { attackedBy } from "./selfstate";
import { duelShields, duelStriker, onDuelOver } from "./duels";
import { momentOf, strongestBrought, type BroughtStat, type LaterDot } from "./modifierstats";
import { tiesOn } from "./ties";

export interface DotInstance {
  id: string;
  spell: string;
  icon: string | null;
  casterId: string;
  casterUsername: string;
  damagePerTick: number;
  interval: number;
  duration: number;
  stackable: boolean;
  maxStacks: number;
  stacks: number;
  expiresAt: number;
  nextTickAt: number;
  particles: Particle[] | null;
  /** What it makes of its target's stats while it is on them, in percent. */
  brings?: BroughtStat[];
  /** When it is stronger: in its second half, or while its target walks. */
  later?: LaterDot[];
  /** Below this percent of health its target does not lose it: it starts over. */
  holds?: number;
  /** Until then nothing takes it off. */
  sealedUntil?: number;
  /** What the caster's resource gets when its target dies with it. */
  pays?: number;
  /** It came from another player when it was over there: it does not go on to a third. */
  passed?: boolean;
}

/** How many times as fast a caster's damage over time ticks on somebody. `target`: as ties.ts names them. */
export const paceOn = (target: string, casterId: string, now: number): number =>
  1 + Math.max(0, ...tiesOn(target, "haste", now).filter((t) => t.casterId === casterId).map((t) => t.value)) / 100;

/** What a caster's damage over time did: a tick of it hurt somebody, or it ran its whole time. `target`: as ties.ts names them. */
export type DotNews = "tick" | "expires";
let onDotNews: ((casterId: string, spell: string, news: DotNews, target: string) => void) | null = null;
/** Set by spellthen.ts. */
export const setOnDotNews = (fn: typeof onDotNews): void => { onDotNews = fn; };
export const dotNews = (casterId: string, spell: string, news: DotNews, target: string): void => onDotNews?.(casterId, spell, news, target);

/** Told of a heal over time that ran its whole time on a player; set by spellthen.ts. */
let onHotOver: ((dot: DotInstance, target: string) => void) | null = null;
export const setOnHotOver = (fn: typeof onHotOver): void => { onHotOver = fn; };

const DEFAULT_MAX_STACKS = 5;
const SCHEDULER_INTERVAL_MS = 250;

const playerDots = new Map<string, DotInstance[]>();

let schedulerTimer: ReturnType<typeof setInterval> | null = null;

type PlayerDeathHandler = (target: any, killer: any, info: { damage: number; isCrit: boolean }) => Promise<void>;
let playerDeathHandler: PlayerDeathHandler | null = null;

export function setPlayerDeathHandler(fn: PlayerDeathHandler) {
  playerDeathHandler = fn;
}

/** What a DoT tick does for a caster who is not on this node (cells phase 6): kill credit and a killer to name. */
export interface RemoteDotCaster {
  /** A tick of a DoT whose caster is not on this node landed on `target`; `killed` when it was the last. */
  credit(dot: DotInstance, target: any, killed: boolean): void;
  /** The killer handlePlayerDeath is given when the caster is not on this node. */
  killer(dot: DotInstance): any;
}
let remoteCaster: RemoteDotCaster | null = null;

/** Set by the cluster (Task 13). Answers the one set before, so a test can put it back. */
export function setRemoteDotCaster(remote: RemoteDotCaster | null): RemoteDotCaster | null {
  const previous = remoteCaster;
  remoteCaster = remote;
  return previous;
}


function sendEffectsToTarget(target: any) {
  broadcastEffectsUpdate(target);
}

function ensureScheduler() {
  if (schedulerTimer) return;
  schedulerTimer = setInterval(processDotTicks, SCHEDULER_INTERVAL_MS);
}

function stopSchedulerIfIdle() {
  if (playerDots.size === 0 && schedulerTimer) {
    clearInterval(schedulerTimer);
    schedulerTimer = null;
  }
}

export async function applyDot(caster: any, target: any, spell: SpellData, baseEffect: SpellEffect) {
  // a heal over time grows with Healing, a damage over time with Damage
  const effect = withPeriodicBonus(baseEffect, (baseEffect.type === "heal_over_time" ? caster?.stats?.stat_healing : caster?.stats?.stat_damage) || 0);
  // A player's spell can be worth more or less against another player.
  const versus = Number(effect.value) > 0 && caster?.stats && !caster.isCreature && String(caster.id) !== String(target?.id) ? againstPlayers(spell) : 1;
  const valuePerTick = Math.trunc((Number(effect.value) || 0) * (effect.power ?? 1) * versus);
  const durationSec = Number(effect.duration) || 0;
  const intervalSec = Number(effect.interval) || 1;
  if (valuePerTick === 0 || durationSec <= 0 || intervalSec <= 0) return;

  // (counted as that of another spell, it is one more of those)
  const other = String(effect.as ?? "");
  const spellName = other || spell?.name || "damage_over_time";
  const atOnce = Math.max(1, Math.floor(Number(effect.stacks) || 1));
  const stackable = effect.stackable === true;
  const maxStacks = stackable ? Math.max(1, Number(effect.max_stacks) || DEFAULT_MAX_STACKS) : 1;
  const atMost = Math.max(maxStacks, Number(effect.over) || 0);
  const now = Date.now();

  const resolvedParticles = await resolveParticleNames(effect.target_particles);

  // Creature DoTs live in the creature aura system; this store is players only.
  if (!target?.stats) return;
  // The duel of the two may have been decided or have ended while that was looked up. What the end of a duel took
  // off the loser must not be put back on them a moment later: at 1 health its first tick would kill.
  if (valuePerTick > 0 && duelShields(caster?.id, target.id)) return;
  const key = String(target.id);
  let list = playerDots.get(key);
  if (!list) {
    list = [];
    playerDots.set(key, list);
  }

  const existing = list.find((d) => d.id === spellName);
  if (existing) {
    const stronger = !!other && existing.damagePerTick > valuePerTick;
    existing.stacks = stackable ? Math.min(existing.stacks + atOnce, atMost) : 1;
    if (!stronger) {
      existing.damagePerTick = valuePerTick;
      existing.interval = intervalSec;
    }
    if (!other || now + durationSec * 1000 > existing.expiresAt) {
      existing.duration = durationSec;
      existing.expiresAt = now + durationSec * 1000;
    }
    existing.casterId = String(caster?.id ?? existing.casterId);
    existing.casterUsername = caster?.username || existing.casterUsername;
    if (resolvedParticles) existing.particles = resolvedParticles;
    delete existing.passed;
    existing.brings = effect.brings;
    existing.later = effect.later;
    existing.pays = effect.pays;
    existing.holds = effect.holds;
    if (effect.sealed) existing.sealedUntil = now + effect.sealed * 1000;
  } else {
    list.push({
      id: spellName,
      spell: spellName,
      icon: getSpriteUrl(spell?.icon || null),
      casterId: String(caster?.id ?? ""),
      casterUsername: caster?.username || "",
      damagePerTick: valuePerTick,
      interval: intervalSec,
      duration: durationSec,
      stackable,
      maxStacks,
      stacks: stackable ? Math.min(atOnce, atMost) : 1,
      expiresAt: now + durationSec * 1000,
      nextTickAt: now + intervalSec * 1000,
      particles: resolvedParticles,
      ...(effect.brings ? { brings: effect.brings } : {}),
      ...(effect.later ? { later: effect.later } : {}),
      ...(effect.pays ? { pays: effect.pays } : {}),
      ...(effect.holds ? { holds: effect.holds } : {}),
      ...(effect.sealed ? { sealedUntil: now + effect.sealed * 1000 } : {}),
    });
  }

  ensureScheduler();
  sendEffectsToTarget(target);
}

/** The caster's damage over time on a player. */
export const dotsBy = (target: any, casterId: string, now: number = Date.now()): DotInstance[] =>
  (playerDots.get(String(target?.id)) ?? []).filter((d) => d.damagePerTick > 0 && d.casterId === String(casterId) && d.expiresAt > now);

/** The players a caster has damage over time on. */
export const dottedBy = (casterId: string, now: number = Date.now()): string[] =>
  [...playerDots].filter(([, list]) => list.some((d) => d.damagePerTick > 0 && d.casterId === String(casterId) && d.expiresAt > now)).map(([id]) => id);

/** Whether a player has a heal over time of the caster's. */
export const hasHotBy = (target: any, casterId: string, now: number = Date.now()): boolean =>
  (playerDots.get(String(target?.id)) ?? []).some((d) => d.damagePerTick < 0 && d.casterId === String(casterId) && d.expiresAt > now);

/** Whether a caster's heal over time of one spell runs on a player. */
export const hasHotOf = (target: any, casterId: string, spell: string, now: number = Date.now()): boolean =>
  (playerDots.get(String(target?.id)) ?? []).some((d) => d.damagePerTick < 0 && d.casterId === casterId && d.id === spell && d.expiresAt > now);

setBroughtStats((target, stat, now) => {
  const list = playerDots.get(String(target?.id));
  return list ? strongestBrought(list, stat, now) : 0;
});

export const dotDebuffs = (target: any): DotInstance[] => (playerDots.get(String(target?.id)) ?? []).filter((d) => d.damagePerTick > 0);

/** Takes one off that heals. Whoever calls shows the change. */
export function removeDot(target: any, id: string): void {
  const list = playerDots.get(String(target?.id));
  const at = list?.findIndex((d) => d.id === id) ?? -1;
  if (!list || at === -1) return;
  const [gone] = list.splice(at, 1);
  listener.emit(Events.PLAYER_BUFF_REMOVED, { player: target, effectId: `dot:${gone!.spell}`, effectType: "heal_over_time", spellName: gone!.spell } as any);
}

/** Healing that comes again, bit by bit: what is left of the last joins the new. */
export function addEcho(target: any, caster: any, name: string, amount: number, seconds: number): void {
  if (!target?.stats || !(amount > 0) || !(seconds > 0)) return;
  const now = Date.now();
  const list = playerDots.get(String(target.id)) ?? [];
  const before = list.find((d) => d.id === name);
  const total = Math.floor(amount - (before ? dotLeft(before) : 0));
  const ticks = Math.min(Math.floor(seconds), total);
  if (ticks < 1) return;
  const interval = seconds / ticks;
  const echo: DotInstance = {
    id: name, spell: name, icon: null, casterId: String(caster?.id ?? target.id), casterUsername: caster?.username || "", damagePerTick: -Math.round(total / ticks), interval, duration: seconds,
    stackable: false, maxStacks: 1, stacks: 1, expiresAt: now + seconds * 1000, nextTickAt: now + interval * 1000, particles: null,
  };
  playerDots.set(String(target.id), [...list.filter((d) => d !== before), echo]);
  ensureScheduler();
  sendEffectsToTarget(target);
}

/** Takes one off. Whoever calls shows the change. */
export function dropDot(target: any, id: string): boolean {
  const list = playerDots.get(String(target?.id));
  const at = list?.findIndex((d) => d.id === id) ?? -1;
  if (!list || at === -1) return false;
  const [gone] = list.splice(at, 1);
  listener.emit(Events.PLAYER_DEBUFF_REMOVED, { player: target, effectId: `dot:${gone!.spell}`, effectType: "damage_over_time", spellName: gone!.spell } as any);
  return true;
}

/** What a damage over time still has to deal. */
export const dotLeft = (d: DotInstance): number =>
  d.expiresAt < d.nextTickAt ? 0 : (Math.floor((d.expiresAt - d.nextTickAt) / (d.interval * 1000)) + 1) * d.damagePerTick * d.stacks;

/** The caster's damage over time on a player lasts longer: `ms`, or all of its time again and that. Whoever calls shows the change. */
export function extendDots(target: any, casterId: string, ms: number, restart: boolean, only?: ReadonlySet<string>, now: number = Date.now()): boolean {
  const theirs = dotsBy(target, casterId, now).filter((d) => !only || only.has(d.id.toLowerCase()));
  for (const d of theirs) d.expiresAt = (restart ? Math.max(d.expiresAt, now + d.duration * 1000) : d.expiresAt) + ms;
  return theirs.length > 0;
}

/** A caster's damage over time on a player has at least so long left (ms). */
export function holdDots(target: any, casterId: string, ms: number, now: number = Date.now()): boolean {
  const ending = dotsBy(target, casterId, now).filter((d) => d.expiresAt < now + ms);
  for (const d of ending) d.expiresAt = now + ms;
  return ending.length > 0;
}

/** The caster's heals over time on a player last longer: `ms`, or all of their time again and that. `only`: those of one spell. */
export function extendHots(target: any, casterId: string, ms: number, restart: boolean, only = "", now: number = Date.now()): boolean {
  const theirs = (playerDots.get(String(target?.id)) ?? []).filter((d) => d.damagePerTick < 0 && d.casterId === casterId && d.expiresAt > now && (!only || d.id.toLowerCase() === only.toLowerCase()));
  for (const d of theirs) d.expiresAt = (restart ? Math.max(d.expiresAt, now + d.duration * 1000) : d.expiresAt) + ms;
  return theirs.length > 0;
}

/** Puts a copy of a damage over time on another player, with the time it has left. */
export function copyDot(dot: DotInstance, target: any): void {
  if (!target?.stats) return;
  const key = String(target.id);
  const list = playerDots.get(key) ?? [];
  playerDots.set(key, [...list.filter((d) => d.id !== dot.id), { ...dot }]);
  ensureScheduler();
  sendEffectsToTarget(target);
}

export function clearDots(targetId: string | number) {
  const key = String(targetId);
  if (playerDots.delete(key)) {
    const target = playerCache.get(key);
    if (target) sendEffectsToTarget(target);
  }
  stopSchedulerIfIdle();
}

export function getDotsPayload(player: any) {
  const list = playerDots.get(String(player?.id));
  if (!list || list.length === 0) return [];
  const now = Date.now();
  return list
    .filter((d) => d.expiresAt > now)
    .map((d) => ({
      id: `dot:${d.spell}`,
      spell: d.spell,
      kind: "dot",
      icon: d.icon,
      duration: d.duration,
      remaining: Math.max(0, Math.ceil((d.expiresAt - now) / 1000)),
      interval: d.interval,
      stacks: d.stacks,
      value: Math.abs(d.damagePerTick),
      particles: d.particles || null,
      isDebuff: d.damagePerTick > 0,
    }));
}

async function tickPlayerDot(targetKey: string, dot: DotInstance): Promise<boolean> {
  const target = playerCache.get(targetKey);
  if (!target?.stats || target.stats.health <= 0) return false;

  const caster = playerCache.get(dot.casterId);
  const isHeal = dot.damagePerTick < 0;
  const amount = Math.round(Math.abs(dot.damagePerTick) * dot.stacks * (isHeal ? healingFactor(target) : momentOf(dot.later, dot.expiresAt - Date.now(), dot.duration * 1000, !!target.moving, (100 * target.stats.health) / Math.max(1, target.stats.total_max_health), !!target.combat && !!caster && !attackedBy(caster, String(target.id)))));

  // A duel keeps out what has no part in it: the tick passes, and the effect runs out as usual (duels.ts).
  if (duelShields(dot.casterId, targetKey, !isHeal)) return true;
  if (isHeal) {
    const missing = target.stats.total_max_health - target.stats.health;
    target.stats.health = Math.round(Math.min(target.stats.health + amount, target.stats.total_max_health));
    listener.emit(Events.PLAYER_HEALED, { caster: caster || target, target, amount, restored: restoredOf(amount, missing), source: dot.spell } as any);
    broadcastToAOIBestEffort(target, packetManager.updateStats({
      id: dot.casterId,
      target: target.id,
      stats: target.stats,
      isCrit: false,
      damage: -amount,
    }));
    return true;
  }

  // A player held in a cutscene is out of harm's way: the tick passes, and the effect runs out as usual.
  if (isHeld(target)) return true;

  if (modifierFlag(target, "dots_heal")) {
    healPlayer(target, amount, null, dot.spell);
    return true;
  }

  // Avoidance check - DoT ticks can be dodged like direct damage
  let damage = amount;
  const targetAvoidance = target.stats?.stat_avoidance || 0;
  if (Math.random() * 100 < targetAvoidance) {
    damage = 0;
  }

  // Armor mitigation
  if (damage > 0) {
    const targetArmor = armorOf(target);
    damage = Math.floor(damage * (1 - Math.min(targetArmor, 75) / 100));
  }

  const taken = takeHit(target, damage, { id: dot.casterId, periodic: true });
  damage = taken.damage;
  target.stats.health = Math.round(target.stats.health - taken.toHealth);
  if (caster) leech(dot.casterId, damage, dot.spell);
  if (caster && damage > 0) dotNews(dot.casterId, dot.spell, "tick", targetKey);

  listener.emit(Events.PLAYER_DAMAGED, { attacker: caster || null, target, damage, isCrit: false });

  if (caster && caster.id !== target.id) {
    setPlayerCombat(target, true);
    target.last_attack = performance.now();
    setPlayerCombat(caster, true);
    caster.last_attack = performance.now();
  }
  const remote = !caster && dot.casterId && dot.casterId !== String(target.id) ? remoteCaster : null;
  if (remote) {
    setPlayerCombat(target, true);
    target.last_attack = performance.now();
    remote.credit(dot, target, target.stats.health <= 0);
  }

  if (damage > 0 && target.isVanished) {
    const vanishId = getVanishedEffectId(target);
    if (vanishId) {
      cancelEffect(target, vanishId);
      broadcastEffectsUpdate(target);
    }
  }

  if (target.stats.health <= 0) {
    playerDots.delete(targetKey);
    if (playerDeathHandler) {
      try {
        await playerDeathHandler(target, caster || remote?.killer(dot) || null, { damage, isCrit: false });
      } catch (e) {
        log.error(`DoT death handler failed: ${e}`);
      }
    } else {
      target.stats.health = 1;
    }
    return false;
  }

  broadcastToAOIBestEffort(target, packetManager.updateStats({
    id: dot.casterId,
    target: target.id,
    stats: target.stats,
    isCrit: false,
    damage,
  }));
  return true;
}

/** Exported for tests; the scheduler calls it. */
export async function processDotTicks() {
  const now = Date.now();

  for (const [key, list] of playerDots) {
    if (!playerCache.get(key)) {
      playerDots.delete(key);
      continue;
    }
    let changed = false;
    for (let i = list.length - 1; i >= 0; i--) {
      const dot = list[i];
      if (dot.nextTickAt <= now && dot.expiresAt >= dot.nextTickAt) {
        dot.nextTickAt += (dot.interval * 1000) / (dot.damagePerTick > 0 ? paceOn(key, dot.casterId, now) : 1);
        const alive = await tickPlayerDot(key, dot);
        if (!alive) break;
      }
      if (dot.expiresAt <= now) {
        const dotTarget = playerCache.get(key);
        if (dot.holds && dotTarget?.stats && 100 * dotTarget.stats.health < dot.holds * dotTarget.stats.total_max_health) {
          dot.expiresAt = now + dot.duration * 1000;
          changed = true;
          continue;
        }
        list.splice(i, 1);
        changed = true;
        if (dot.damagePerTick > 0) dotNews(dot.casterId, dot.spell, "expires", key);
        else onHotOver?.(dot, key);
        if (dotTarget) {
          const isHostile = dot.damagePerTick > 0;
          listener.emit(
            isHostile ? Events.PLAYER_DEBUFF_REMOVED : Events.PLAYER_BUFF_REMOVED,
            { player: dotTarget, effectId: `dot:${dot.spell}`, effectType: isHostile ? "damage_over_time" : "heal_over_time", spellName: dot.spell } as any
          );
        }
      }
    }
    if (playerDots.has(key) && list.length === 0) {
      playerDots.delete(key);
      changed = true;
    }
    if (changed) {
      const target = playerCache.get(key);
      if (target) sendEffectsToTarget(target);
    }
  }

  stopSchedulerIfIdle();
}

registerEffectsPayloadProvider(getDotsPayload);

registerSpellEffect("damage_over_time", ({ caster, target, spell, effect }) => {
  if (!target) return;
  applyDot(caster, target, spell, effect);
});

registerSpellEffect("heal_over_time", ({ caster, target, spell, effect }) => {
  if (!target) return;
  const healEffect = { ...effect, value: -Math.abs(Number(effect.value) || 0) };
  applyDot(caster, target, spell, healEffect);
});

// A duel is over: the damage over time its two players left on each other goes with it.
onDuelOver((aId, bId) => {
  for (const [targetId, casterId] of [[aId, bId], [bId, aId]]) {
    const dots = playerDots.get(targetId);
    if (!dots) continue;
    // (what a minion left is its owner's)
    const kept = dots.filter((d) => duelStriker(d.casterId) !== casterId || d.damagePerTick < 0);
    if (kept.length === dots.length) continue;
    if (kept.length) playerDots.set(targetId, kept);
    else playerDots.delete(targetId);
    const target = playerCache.get(targetId);
    if (target) sendEffectsToTarget(target);
  }
  stopSchedulerIfIdle();
});

export function getPlayerDots(playerId: string): DotInstance[] | undefined {
  return playerDots.get(playerId);
}

export function setPlayerDots(playerId: string, dots: DotInstance[]) {
  if (dots.length === 0) {
    playerDots.delete(playerId);
  } else {
    playerDots.set(playerId, dots);
    ensureScheduler();
  }
}

// Re-export: dot system can be prodded back to life after login restoration
export { ensureScheduler };

export default { applyDot, clearDots, getDotsPayload, setPlayerDeathHandler, getPlayerDots, setPlayerDots };

