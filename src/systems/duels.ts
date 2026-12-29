// Player duels: two players fight to 1 health after a countdown, and nobody else has a part in it.
//
// This file holds the duels and answers three questions the combat code asks:
//   duelShields  - must this hit, heal or cast not land at all?
//   duelClamp    - how much of this hit may health lose? (never the last point, between the two duelists)
//   duelCastRefusal - why may this cast not be made, in words for the caster?
// It imports nothing of combat, so everything that deals damage can import it.

import playerCache from "../services/playermanager";
import { packetManager } from "../socket/packet_manager";
import { listener } from "../modules/event_bus";
import { Events } from "./events";
import { setting, textSetting } from "./gamesettings/store";
import { getWorldMap } from "../modules/worldmaps";

// ── Types ──

export type DuelEndReason = "defeat" | "left_radius" | "no_action" | "disconnect" | "cancelled";

export interface Duel {
  id: string;
  challengerId: string;
  challengerUsername: string;
  acceptorId: string;
  acceptorUsername: string;
  map: string;
  center: { x: number; y: number };
  radiusPx: number;
  state: "countdown" | "active" | "ended";
  countdownEndsAt: number;
  startedAt: number;
  /** playerId → timestamp of last offensive action */
  lastOffensiveAction: Record<string, number>;
  forfeitTimeoutMs: number;
}

// ── State ──

const duels = new Map<string, Duel>();
/** playerId → duelId */
const playerToDuel = new Map<string, string>();

let tickTimer: ReturnType<typeof setInterval> | null = null;
let nextDuelId = 1;

/** How long after a duel its two players cannot harm each other: a blow already on its way must not kill who was left at 1 health. */
export const DUEL_GRACE_MS = 3000;
/** "a|b" (sorted) → until when the two cannot harm each other. */
const truces = new Map<string, number>();
const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Told when a duel is over, with its two players: what they left on each other is taken away (dots.ts, groundaoe.ts). */
const overHooks: Array<(aId: string, bId: string) => void> = [];
export const onDuelOver = (fn: (aId: string, bId: string) => void): void => { overHooks.push(fn); };

/** The player a creature belongs to (a minion), by the creature's id; set by the receiver. Null: it is nobody's. */
let ownerOf: (creatureId: string) => string | null = () => null;
export const setDuelOwnerOf = (fn: typeof ownerOf): void => { ownerOf = fn; };

// ── Helpers ──

function sendPacket(player: any, pkt: any[]): void {
  if (player?.wt) {
    try {
      for (const frame of pkt) player.wt.send(frame);
    } catch { /* transport closed */ }
  }
}

function ensureTick(): void {
  if (tickTimer) return;
  tickTimer = setInterval(() => duelTick(), 500);
  (tickTimer as any).unref?.();
}

function stopTickIfIdle(): void {
  if (duels.size === 0 && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

const duelOf = (playerId: string): Duel | undefined => {
  const id = playerToDuel.get(playerId);
  return id ? duels.get(id) : undefined;
};

/**
 * The player a blow is from: the player themselves, or the owner of a minion. Null when it is a creature of the
 * world's. Any other id is taken for a player: one of another node is not in this node's cache, and has no part in
 * a duel held here.
 */
function strikerOf(attackerId: unknown): string | null {
  const id = String(attackerId ?? "");
  if (!id) return null;
  if (id.startsWith("creature:") || id.startsWith("c:")) return ownerOf(id.slice(id.indexOf(":") + 1));
  return id;
}

// ── What the combat code asks ──

/** Whether the player is in a duel (countdown or active). */
export function isInDuel(playerId: string): boolean {
  return playerToDuel.has(String(playerId));
}

/** Whether the player is in a duel that has begun. */
export function inActiveDuel(playerId: string): boolean {
  return duelOf(String(playerId))?.state === "active";
}

/** Whether two players are in the same duel, and it has begun. */
export function areDueling(attackerId: string, targetId: string): boolean {
  const a = String(attackerId), t = String(targetId);
  if (a === t) return false;
  const duel = duelOf(a);
  return !!duel && duel.state === "active" && duelOf(t) === duel;
}

/**
 * Whether a hit, a heal or a cast must not land at all.
 * - The two of a duel: nothing harmful before it has begun, nor for a moment after it is over.
 * - A duelist and anyone else (a player outside, or one of another duel): nothing harmful either way, and no help
 *   for the duelist from outside.
 * A creature of the world is not held back: it hurts a duelist as it hurts anyone.
 */
export function duelShields(attackerId: unknown, targetId: unknown, harmful: boolean = true): boolean {
  if (playerToDuel.size === 0 && truces.size === 0) return false;
  const a = strikerOf(attackerId), t = String(targetId ?? "");
  if (!a || !t || a === t) return false;
  const mine = duelOf(a), theirs = duelOf(t);
  if (!mine && !theirs) {
    if (!harmful) return false;
    const key = pairKey(a, t), until = truces.get(key);
    if (until === undefined) return false;
    if (Date.now() < until) return true;
    truces.delete(key);
    return false;
  }
  if (mine && mine === theirs) return harmful && mine.state !== "active";
  return harmful || !!theirs;
}

/**
 * Why a player may not make a cast, in words for them; null when the duels have nothing against it.
 * `targetId` null: a harmful cast that is aimed at nobody (an area), held back only while the caster's duel counts down.
 */
export function duelCastRefusal(casterId: string, targetId: string | null, harmful: boolean): string | null {
  const c = String(casterId);
  const mine = duelOf(c);
  if (targetId === null) return harmful && mine?.state === "countdown" ? "The duel has not begun yet." : null;
  const t = String(targetId);
  if (c === t || !duelShields(c, t, harmful)) return null;
  const theirs = duelOf(t);
  if (mine && mine === theirs) return "The duel has not begun yet.";
  if (!mine && !theirs) return "The duel is over.";
  if (mine && harmful) return "You can only fight your opponent during a duel.";
  return "That player is in a duel.";
}

/**
 * What health may lose of a hit. Between the two of a running duel it never takes the last point: the hit that
 * would is cut to leave 1 health, and ends the duel for who dealt it. Any other hit is left as it is.
 */
export function duelClamp(attackerId: unknown, target: any, toHealth: number): number {
  if (!(toHealth > 0) || playerToDuel.size === 0) return toHealth;
  const a = strikerOf(attackerId), t = String(target?.id ?? "");
  if (!a || !areDueling(a, t)) return toHealth;
  const room = Math.max(0, Math.round(Number(target.stats?.health) || 0) - 1);
  if (toHealth < room) return toHealth;
  const duelId = playerToDuel.get(t)!;
  // Once the hit has been taken off: the duel ends with the loser at 1 health.
  queueMicrotask(() => endDuel(duelId, a, t, "defeat"));
  return room;
}

/** A duelist who may lose no more than leaves 1 health to something that is nobody's blow (damage put off, a debt). */
export function duelSpares(target: any, amount: number): number {
  if (!(amount > 0) || !inActiveDuel(String(target?.id ?? ""))) return amount;
  return Math.min(amount, Math.max(0, Math.round(Number(target.stats?.health) || 0) - 1));
}

/** A duelist went at their opponent (a cast, a hit, whether or not it landed): they are not avoiding the fight. */
export function noteDuelAttack(attackerId: unknown, targetId: unknown): void {
  if (playerToDuel.size === 0) return;
  const a = strikerOf(attackerId);
  if (!a || !areDueling(a, String(targetId))) return;
  duelOf(a)!.lastOffensiveAction[a] = Date.now();
}

/** Returns the duel ID the player is in, or null. */
export function getDuelId(playerId: string): string | null {
  return playerToDuel.get(String(playerId)) ?? null;
}

// ── Duel lifecycle ──

/** Start a new duel between two players. Called when the invitation is accepted. */
export function startDuel(challenger: any, acceptor: any): void {
  const cPos = challenger.location?.position;
  const aPos = acceptor.location?.position;
  if (!cPos || !aPos) return;

  const map = String(challenger.location.map).replace(".json", "");
  const center = {
    x: Math.round((cPos.x + aPos.x) / 2),
    y: Math.round((cPos.y + aPos.y) / 2),
  };

  const countdownSeconds = setting("duelCountdownSeconds");
  const radiusTiles = setting("duelRadiusTiles");
  const inactivitySeconds = setting("duelInactivitySeconds");
  const avoidanceEnabled = setting("duelAvoidanceEnabled");

  // Tiles → pixels
  const world = getWorldMap(map);
  const tileWidth = world?.tileWidth ?? 16;
  const radiusPx = radiusTiles * tileWidth;

  // Everything that can fail is read before the duel is registered: a duel half made would hold both players in it.
  const markerRaw = textSetting("duelCenterMarker").trim();
  const centerMarker = markerRaw && markerRaw.toLowerCase() !== "flag" ? markerRaw : undefined;

  const id = `duel_${nextDuelId++}_${Date.now()}`;
  const now = Date.now();

  const duel: Duel = {
    id,
    challengerId: String(challenger.id),
    challengerUsername: challenger.username,
    acceptorId: String(acceptor.id),
    acceptorUsername: acceptor.username,
    map,
    center,
    radiusPx,
    state: "countdown",
    countdownEndsAt: now + countdownSeconds * 1000,
    startedAt: 0,
    lastOffensiveAction: {
      [String(challenger.id)]: now,
      [String(acceptor.id)]: now,
    },
    forfeitTimeoutMs: avoidanceEnabled && inactivitySeconds > 0 ? inactivitySeconds * 1000 : 0,
  };

  duels.set(id, duel);
  playerToDuel.set(String(challenger.id), id);
  playerToDuel.set(String(acceptor.id), id);

  // Send countdown packet to both
  const pkt = packetManager.duelCountdown({
    duelId: id,
    challengerId: String(challenger.id),
    challengerUsername: challenger.username,
    acceptorId: String(acceptor.id),
    acceptorUsername: acceptor.username,
    center,
    radiusPx,
    countdownSeconds,
    centerMarker,
  });
  sendPacket(challenger, pkt);
  sendPacket(acceptor, pkt);

  ensureTick();
}

/** End a duel. */
function endDuel(duelId: string, winnerId: string, loserId: string, reason: DuelEndReason): void {
  const duel = duels.get(duelId);
  if (!duel || duel.state === "ended") return;
  const fought = duel.state === "active";
  duel.state = "ended";

  // Clean up indices
  playerToDuel.delete(duel.challengerId);
  playerToDuel.delete(duel.acceptorId);
  duels.delete(duelId);

  // What was already on its way must not land on who was left at 1 health.
  if (fought) {
    const now = Date.now();
    for (const [key, until] of truces) if (until <= now) truces.delete(key);
    truces.set(pairKey(duel.challengerId, duel.acceptorId), now + DUEL_GRACE_MS);
  }

  const winner = playerCache.get(winnerId);
  const loser = playerCache.get(loserId);

  // What the two left on each other (damage over time, areas on the ground) goes with the duel.
  for (const hook of overHooks) {
    try {
      hook(duel.challengerId, duel.acceptorId);
    } catch { /* one that fails does not keep the duel from ending */ }
  }

  // Send end packet
  const pkt = packetManager.duelEnded({
    duelId,
    winnerId: String(winnerId),
    loserId: String(loserId),
    winnerUsername: winner?.username ?? (winnerId === duel.challengerId ? duel.challengerUsername : duel.acceptorUsername),
    loserUsername: loser?.username ?? (loserId === duel.challengerId ? duel.challengerUsername : duel.acceptorUsername),
    reason,
  });
  if (winner) sendPacket(winner, pkt);
  if (loser) sendPacket(loser, pkt);

  // Emit event
  listener.emit(Events.DUEL_ENDED, {
    duelId,
    winner,
    loser,
    reason,
  });

  stopTickIfIdle();
}

/** Handle player disconnect/logout — forfeit if in duel. */
export function onPlayerDisconnect(playerId: string): void {
  const pid = String(playerId);
  const duel = duelOf(pid);
  if (!duel) return;
  const opponentId = duel.challengerId === pid ? duel.acceptorId : duel.challengerId;
  endDuel(duel.id, opponentId, pid, "disconnect");
}

/** A duelist gives up: the other wins. */
export function forfeitDuel(playerId: string): void {
  const pid = String(playerId);
  const duel = duelOf(pid);
  if (!duel) return;
  const opponentId = duel.challengerId === pid ? duel.acceptorId : duel.challengerId;
  endDuel(duel.id, opponentId, pid, "cancelled");
}

// ── Tick ──

/** One pass over the running duels: countdowns that are over begin, and the avoidance rules are checked. */
export function duelTick(now: number = Date.now()): void {
  const avoidanceEnabled = setting("duelAvoidanceEnabled");

  for (const [duelId, duel] of duels) {
    if (duel.state === "ended") continue;

    // Countdown → active transition
    if (duel.state === "countdown" && now >= duel.countdownEndsAt) {
      duel.state = "active";
      duel.startedAt = now;
      // Reset offensive action timers at duel start
      duel.lastOffensiveAction[duel.challengerId] = now;
      duel.lastOffensiveAction[duel.acceptorId] = now;

      const pkt = packetManager.duelStarted({ duelId });
      const challenger = playerCache.get(duel.challengerId);
      const acceptor = playerCache.get(duel.acceptorId);
      if (challenger) sendPacket(challenger, pkt);
      if (acceptor) sendPacket(acceptor, pkt);

      listener.emit(Events.DUEL_STARTED, {
        duelId,
        challenger,
        acceptor,
        map: duel.map,
        center: duel.center,
      });
      continue;
    }

    if (duel.state !== "active") continue;

    if (!avoidanceEnabled) continue;

    // Check both players
    for (const pid of [duel.challengerId, duel.acceptorId]) {
      const p = playerCache.get(pid);
      const opponentId = pid === duel.challengerId ? duel.acceptorId : duel.challengerId;

      // Player gone from cache (shouldn't happen but be safe)
      if (!p) {
        endDuel(duelId, opponentId, pid, "disconnect");
        break;
      }

      // Map change = leaving the duel
      const pMap = String(p.location?.map ?? "").replace(".json", "");
      if (pMap !== duel.map) {
        endDuel(duelId, opponentId, pid, "left_radius");
        break;
      }

      // Radius check
      const pos = p.location?.position;
      if (pos) {
        const dx = pos.x - duel.center.x;
        const dy = pos.y - duel.center.y;
        if (Math.hypot(dx, dy) > duel.radiusPx) {
          endDuel(duelId, opponentId, pid, "left_radius");
          break;
        }
      }

      // Inactivity check
      if (duel.forfeitTimeoutMs > 0) {
        const lastAction = duel.lastOffensiveAction[pid] ?? duel.startedAt;
        if (now - lastAction > duel.forfeitTimeoutMs) {
          endDuel(duelId, opponentId, pid, "no_action");
          break;
        }
      }
    }
  }

  stopTickIfIdle();
}
