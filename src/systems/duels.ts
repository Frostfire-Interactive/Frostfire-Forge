// Player duel system: 1v1 combat to 1 HP with countdown, radius, and inactivity rules.

import playerCache from "../services/playermanager";
import { packetManager } from "../socket/packet_manager";
import { listener } from "../modules/event_bus";
import { Events } from "./events";
import { setting, textSetting } from "./gamesettings/store";
import { getWorldMap } from "../modules/worldmaps";
import { clearDots, getPlayerDots, setPlayerDots } from "./dots";
import { broadcastEffectsUpdate } from "./spelleffects";
import log from "../modules/logger";

// ── Types ──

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
}

function stopTickIfIdle(): void {
  if (duels.size === 0 && tickTimer) {
    clearInterval(tickTimer);
    tickTimer = null;
  }
}

// ── Query functions (called from combat paths) ──

/** Whether the player is in a duel (countdown or active). */
export function isInDuel(playerId: string): boolean {
  return playerToDuel.has(String(playerId));
}

/** Whether two players are in the same *active* duel. */
export function areDueling(attackerId: string, targetId: string): boolean {
  const duelId = playerToDuel.get(String(attackerId));
  if (!duelId) return false;
  const duel = duels.get(duelId);
  if (!duel || duel.state !== "active") return false;
  const tid = String(targetId);
  return (duel.challengerId === tid || duel.acceptorId === tid) && duelId === playerToDuel.get(tid);
}

/**
 * Filters damage in the context of duels.
 * - Duel opponent: clamp so health stops at 1. If health would hit ≤1, duel ends.
 * - Outsider → duelist: blocked.
 * - No duel involvement: passthrough.
 */
export function duelDamageFilter(
  attackerId: string,
  targetId: string,
  currentHealth: number,
  rawDamage: number,
): { damage: number; blocked: boolean; duelEnded: boolean } {
  const aId = String(attackerId);
  const tId = String(targetId);

  // Both in the same active duel — clamp to 1 HP
  if (areDueling(aId, tId)) {
    if (rawDamage <= 0) return { damage: rawDamage, blocked: false, duelEnded: false };
    const maxDamage = Math.max(0, currentHealth - 1);
    const clamped = Math.min(rawDamage, maxDamage);
    const wouldEnd = currentHealth - rawDamage <= 1;
    if (wouldEnd) {
      const duelId = playerToDuel.get(tId)!;
      // Defer the actual end until after damage is applied
      queueMicrotask(() => endDuel(duelId, aId, tId, "defeat"));
    }
    return { damage: clamped, blocked: false, duelEnded: wouldEnd };
  }

  // Outsider attacking a duelist — block
  if (isInDuel(tId) && !isInDuel(aId)) {
    return { damage: 0, blocked: true, duelEnded: false };
  }
  // Duelist attacking an outsider — block (keep duelists focused)
  if (isInDuel(aId) && !isInDuel(tId)) {
    return { damage: 0, blocked: true, duelEnded: false };
  }

  // No duel involvement
  return { damage: rawDamage, blocked: false, duelEnded: false };
}

/**
 * Block heals from outsiders on duelists. Self-heals are allowed.
 * Returns true if the heal should be blocked.
 */
export function duelHealFilter(healerId: string, targetId: string): boolean {
  const hId = String(healerId);
  const tId = String(targetId);
  if (!isInDuel(tId)) return false;
  if (hId === tId) return false; // self-heal allowed
  if (areDueling(hId, tId)) return false; // opponent healing is odd but let spell system decide
  return true; // outsider heal blocked
}

/** Record an offensive action timestamp for inactivity tracking. */
export function recordOffensiveAction(playerId: string): void {
  const duelId = playerToDuel.get(String(playerId));
  if (!duelId) return;
  const duel = duels.get(duelId);
  if (!duel || duel.state !== "active") return;
  duel.lastOffensiveAction[String(playerId)] = Date.now();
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
function endDuel(duelId: string, winnerId: string, loserId: string, reason: Duel["state"] extends string ? "defeat" | "left_radius" | "no_action" | "disconnect" | "cancelled" : never): void {
  const duel = duels.get(duelId);
  if (!duel || duel.state === "ended") return;
  duel.state = "ended";

  // Clean up indices
  playerToDuel.delete(duel.challengerId);
  playerToDuel.delete(duel.acceptorId);
  duels.delete(duelId);

  const winner = playerCache.get(winnerId);
  const loser = playerCache.get(loserId);

  // Clear DoTs/effects between the two duelists
  clearDuelEffects(duel.challengerId, duel.acceptorId);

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

/** Remove DoTs and periodic effects each duelist has on the other. */
function clearDuelEffects(playerAId: string, playerBId: string): void {
  for (const [ownerId, opponentId] of [[playerAId, playerBId], [playerBId, playerAId]]) {
    const target = playerCache.get(ownerId);
    if (!target) continue;
    const dots = getPlayerDots(ownerId);
    if (dots) {
      const cleaned = dots.filter((d) => d.casterId !== opponentId);
      if (cleaned.length !== dots.length) {
        setPlayerDots(ownerId, cleaned);
        broadcastEffectsUpdate(target);
      }
    }
  }
}

/** Handle player disconnect/logout — forfeit if in duel. */
export function onPlayerDisconnect(playerId: string): void {
  const pid = String(playerId);
  const duelId = playerToDuel.get(pid);
  if (!duelId) return;
  const duel = duels.get(duelId);
  if (!duel) return;
  const opponentId = duel.challengerId === pid ? duel.acceptorId : duel.challengerId;
  endDuel(duelId, opponentId, pid, "disconnect");
}

/** Cancel a duel (used for forfeit command). */
export function forfeitDuel(playerId: string): void {
  const pid = String(playerId);
  const duelId = playerToDuel.get(pid);
  if (!duelId) return;
  const duel = duels.get(duelId);
  if (!duel) return;

  if (duel.state === "countdown") {
    // Cancel during countdown
    endDuel(duelId, duel.challengerId === pid ? duel.acceptorId : duel.challengerId, pid, "cancelled");
  } else if (duel.state === "active") {
    const opponentId = duel.challengerId === pid ? duel.acceptorId : duel.challengerId;
    endDuel(duelId, opponentId, pid, "cancelled");
  }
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
