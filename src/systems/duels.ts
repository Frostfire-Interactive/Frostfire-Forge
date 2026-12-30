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
import layerManager from "../services/layermanager";

// ── Types ──

/**
 * Why a duel ended.
 * - defeat: one was brought to 1 health.
 * - forfeit: one gave up.
 * - left_radius: one left the duel's ground, or its map.
 * - no_action: one did not go at the other in time. Both: nobody wins.
 * - death: one died of something that was not the duel (a creature, a fall).
 * - disconnect: one left the game, or this server node.
 * - cancelled: it ended before it began (during the countdown), or staff took one of the two away. Nobody wins.
 */
export type DuelEndReason = "defeat" | "forfeit" | "left_radius" | "no_action" | "death" | "disconnect" | "cancelled";

export interface Duel {
  id: string;
  challengerId: string;
  challengerUsername: string;
  acceptorId: string;
  acceptorUsername: string;
  map: string;
  /** The layer of the map it is held on: the two see and reach each other only while both are on it. Null: the map has none. */
  layerId: string | null;
  center: { x: number; y: number };
  radiusPx: number;
  state: "countdown" | "active" | "ended";
  countdownEndsAt: number;
  startedAt: number;
  /** playerId → when they last went at the other */
  lastOffensiveAction: Record<string, number>;
  /** Whether the avoidance rules (the radius, and going without an attack) hold in it: as the setting was when it was made. */
  avoidance: boolean;
  /** How long a duelist may go without an attack; 0: as long as they like. */
  forfeitTimeoutMs: number;
  /**
   * The hit that leaves one of the two at 1 health has landed. The duel ends a moment later (once that hit has been
   * taken off, duelClamp), and nothing harmful passes between the two in that moment: what the finishing hit would
   * leave on the loser (damage over time, a stun, a slow) is put on after the hit, and would otherwise come after
   * the end of the duel has taken everything off them.
   */
  decided?: boolean;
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
export function duelStriker(attackerId: unknown): string | null {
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
 * - The two of a duel: nothing harmful before it has begun, nor once it is decided, nor for a moment after it is over.
 * - A duelist and anyone else (a player outside, or one of another duel): nothing harmful either way, and no help
 *   for the duelist from outside.
 * A creature of the world is not held back: it hurts a duelist as it hurts anyone.
 */
export function duelShields(attackerId: unknown, targetId: unknown, harmful: boolean = true): boolean {
  if (playerToDuel.size === 0 && truces.size === 0) return false;
  const a = duelStriker(attackerId), t = String(targetId ?? "");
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
  if (mine && mine === theirs) return harmful && (mine.state !== "active" || !!mine.decided);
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
  if (mine && mine === theirs) return mine.decided ? "The duel is over." : "The duel has not begun yet.";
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
  const a = duelStriker(attackerId), t = String(target?.id ?? "");
  if (!a || !areDueling(a, t)) return toHealth;
  const room = Math.max(0, Math.round(Number(target.stats?.health) || 0) - 1);
  if (toHealth < room) return toHealth;
  const duelId = playerToDuel.get(t)!;
  // Decided from this hit on: duelShields lets nothing harmful pass between the two any more. The end itself has to
  // wait until the hit has been taken off (the loser is at 1 health then), and what this hit's spell leaves on its
  // target is put on in between: without the mark it would land after the end had cleared the loser.
  duels.get(duelId)!.decided = true;
  queueMicrotask(() => endDuel(duelId, a, "defeat"));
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
  const a = duelStriker(attackerId);
  if (!a || !areDueling(a, String(targetId))) return;
  duelOf(a)!.lastOffensiveAction[a] = Date.now();
}

/** Returns the duel ID the player is in, or null. */
export function getDuelId(playerId: string): string | null {
  return playerToDuel.get(String(playerId)) ?? null;
}

// ── Duel lifecycle ──

/** How far the ground of a duel reaches from its middle on a map, in px (the duelRadiusTiles setting). */
export function duelRadiusPx(map: string): number {
  const tileWidth = getWorldMap(String(map).replace(".json", ""))?.tileWidth ?? 16;
  return setting("duelRadiusTiles") * tileWidth;
}

/** The layer of their map a player is on; null where there is none. */
const layerOf = (playerId: string): string | null => layerManager.getPlayerLayer(playerId) ?? null;

/** Start a new duel between two players. Called when the invitation is accepted. False when it could not be made. */
export function startDuel(challenger: any, acceptor: any): boolean {
  const cPos = challenger?.location?.position;
  const aPos = acceptor?.location?.position;
  if (!cPos || !aPos) return false;
  const cId = String(challenger.id), aId = String(acceptor.id);
  if (cId === aId || playerToDuel.has(cId) || playerToDuel.has(aId)) return false;
  // Two on different layers of a map are not there for each other.
  const layerId = layerOf(cId);
  if (layerOf(aId) !== layerId) return false;

  // Everything that can fail is read before the duel is registered: a duel half made would hold both players in it.
  const map = String(challenger.location.map).replace(".json", "");
  const center = {
    x: Math.round((cPos.x + aPos.x) / 2),
    y: Math.round((cPos.y + aPos.y) / 2),
  };
  const countdownSeconds = setting("duelCountdownSeconds");
  const inactivitySeconds = setting("duelInactivitySeconds");
  const avoidance = !!setting("duelAvoidanceEnabled");
  const radiusPx = duelRadiusPx(map);
  const markerRaw = textSetting("duelCenterMarker").trim();
  const centerMarker = markerRaw && markerRaw.toLowerCase() !== "flag" ? markerRaw : undefined;

  const now = Date.now();
  const id = `duel_${nextDuelId++}_${now}`;

  const duel: Duel = {
    id,
    challengerId: cId,
    challengerUsername: challenger.username,
    acceptorId: aId,
    acceptorUsername: acceptor.username,
    map,
    layerId,
    center,
    radiusPx,
    state: "countdown",
    countdownEndsAt: now + countdownSeconds * 1000,
    startedAt: 0,
    lastOffensiveAction: { [cId]: now, [aId]: now },
    avoidance,
    forfeitTimeoutMs: avoidance && inactivitySeconds > 0 ? inactivitySeconds * 1000 : 0,
  };

  duels.set(id, duel);
  playerToDuel.set(cId, id);
  playerToDuel.set(aId, id);

  // Both are told at once: the client shows the countdown, and the duel's ground and marker from this moment.
  const pkt = packetManager.duelCountdown({
    duelId: id,
    challengerId: cId,
    challengerUsername: challenger.username,
    acceptorId: aId,
    acceptorUsername: acceptor.username,
    center,
    radiusPx,
    countdownSeconds,
    avoidance,
    centerMarker,
  });
  sendPacket(challenger, pkt);
  sendPacket(acceptor, pkt);

  ensureTick();
  return true;
}

const otherOf = (duel: Duel, playerId: string): string => (duel.challengerId === playerId ? duel.acceptorId : duel.challengerId);
const nameIn = (duel: Duel, playerId: string): string => (duel.challengerId === playerId ? duel.challengerUsername : duel.acceptorUsername);
/** A duelist as the events give them: the player, or what is known of one who is gone. */
const duelistOf = (duel: Duel, playerId: string): any => playerCache.get(playerId) ?? { id: playerId, username: nameIn(duel, playerId) };

/**
 * Ends a duel. `winnerId` null: nobody won it (it was cancelled before it began, or both lost it at once).
 * A duel that had not begun always ends as "cancelled", with no winner, whatever ended it.
 */
function endDuel(duelId: string, winnerId: string | null, reason: DuelEndReason): void {
  const duel = duels.get(duelId);
  if (!duel || duel.state === "ended") return;
  const fought = duel.state === "active";
  duel.state = "ended";
  if (!fought) {
    winnerId = null;
    reason = "cancelled";
  }

  playerToDuel.delete(duel.challengerId);
  playerToDuel.delete(duel.acceptorId);
  duels.delete(duelId);

  // What was already on its way must not land on who was left at 1 health.
  const now = Date.now();
  if (fought) {
    for (const [key, until] of truces) if (until <= now) truces.delete(key);
    truces.set(pairKey(duel.challengerId, duel.acceptorId), now + DUEL_GRACE_MS);
  }

  // What the two left on each other (damage over time, areas on the ground) goes with the duel.
  for (const hook of overHooks) {
    try {
      hook(duel.challengerId, duel.acceptorId);
    } catch { /* one that fails does not keep the duel from ending */ }
  }

  const loserId = winnerId ? otherOf(duel, winnerId) : null;
  const challenger = duelistOf(duel, duel.challengerId);
  const acceptor = duelistOf(duel, duel.acceptorId);
  const winner = winnerId ? duelistOf(duel, winnerId) : null;
  const loser = loserId ? duelistOf(duel, loserId) : null;

  const pkt = packetManager.duelEnded({
    duelId,
    winnerId,
    loserId,
    winnerUsername: winner?.username ?? null,
    loserUsername: loser?.username ?? null,
    reason,
  });
  sendPacket(challenger, pkt);
  sendPacket(acceptor, pkt);

  listener.emit(Events.DUEL_ENDED, {
    duelId,
    time: now,
    reason,
    players: [challenger, acceptor],
    winner,
    loser,
  });

  stopTickIfIdle();
}

/** A duelist left the game: the other wins. */
export function onPlayerDisconnect(playerId: string): void {
  const pid = String(playerId);
  const duel = duelOf(pid);
  if (duel) endDuel(duel.id, otherOf(duel, pid), "disconnect");
}

/** A duelist gives up: the other wins. Before the duel has begun it is called off, and nobody wins. */
export function forfeitDuel(playerId: string): void {
  const pid = String(playerId);
  const duel = duelOf(pid);
  if (duel) endDuel(duel.id, otherOf(duel, pid), "forfeit");
}

/**
 * Calls a player's duel off for something that is neither duelist's doing: staff takes one of them away (an admin's
 * summon or teleport). Nobody wins, whether it had begun or not, and nobody loses a duel they did not leave. Whether
 * there was a duel to call off.
 */
export function cancelDuel(playerId: unknown): boolean {
  const duel = duelOf(String(playerId ?? ""));
  if (!duel) return false;
  endDuel(duel.id, null, "cancelled");
  return true;
}

/** A duelist died of something that was not the duel: the other wins. */
function onDuelistDeath(playerId: unknown): void {
  const pid = String(playerId ?? "");
  const duel = duelOf(pid);
  if (duel) endDuel(duel.id, otherOf(duel, pid), "death");
}
listener.on(Events.PLAYER_DEATH, (event: any) => onDuelistDeath(event?.player?.id));

// ── Tick ──

/** Why a duelist is out of their duel at this moment; null while they are in it. */
function outOf(duel: Duel, playerId: string, now: number): DuelEndReason | null {
  const p = playerCache.get(playerId);
  // Gone from this node: left the game, or handed to another node (duels are held on one).
  if (!p || p.handoff || p.wt?.data?.handedOff) return "disconnect";
  if (p.isDead || p.isGhost || Number(p.stats?.health) <= 0) return "death";
  if (String(p.location?.map ?? "").replace(".json", "") !== duel.map) return "left_radius";
  // On another layer of the map: gone from the duel's ground as surely as by walking off it. Nothing should get a
  // duelist here: what moves players between layers by itself leaves them where they are (aoi.ts), a summon by a
  // player is refused (summonstones.ts) and one by staff calls the duel off first (cancelDuel). It is kept so that a
  // duel whose two can no longer reach each other ends at once, whatever moved one of them, and does not hang.
  if (layerOf(playerId) !== duel.layerId) return "left_radius";
  if (!duel.avoidance) return null;
  const pos = p.location?.position;
  if (pos && Math.hypot(pos.x - duel.center.x, pos.y - duel.center.y) > duel.radiusPx) return "left_radius";
  if (duel.state === "active" && duel.forfeitTimeoutMs > 0 && now - (duel.lastOffensiveAction[playerId] ?? duel.startedAt) > duel.forfeitTimeoutMs) return "no_action";
  return null;
}

/**
 * One pass over the duels. A duelist who is gone, dead or off the map ends it, with the avoidance rules on or off;
 * the radius and going without an attack end it while they are on. Both out at once: nobody wins. Then the
 * countdowns that are over begin.
 */
export function duelTick(now: number = Date.now()): void {
  for (const [duelId, duel] of [...duels]) {
    if (duel.state === "ended") continue;

    const challengerOut = outOf(duel, duel.challengerId, now);
    const acceptorOut = outOf(duel, duel.acceptorId, now);
    if (challengerOut && acceptorOut) {
      endDuel(duelId, null, challengerOut);
      continue;
    }
    if (challengerOut || acceptorOut) {
      endDuel(duelId, challengerOut ? duel.acceptorId : duel.challengerId, (challengerOut ?? acceptorOut)!);
      continue;
    }

    if (duel.state === "countdown" && now >= duel.countdownEndsAt) {
      duel.state = "active";
      duel.startedAt = now;
      // The time without an attack is counted from the start of the fight.
      duel.lastOffensiveAction[duel.challengerId] = now;
      duel.lastOffensiveAction[duel.acceptorId] = now;

      const challenger = duelistOf(duel, duel.challengerId);
      const acceptor = duelistOf(duel, duel.acceptorId);
      const pkt = packetManager.duelStarted({ duelId });
      sendPacket(challenger, pkt);
      sendPacket(acceptor, pkt);

      listener.emit(Events.DUEL_STARTED, {
        duelId,
        time: now,
        players: [challenger, acceptor],
        challenger,
        acceptor,
        map: duel.map,
        center: duel.center,
        radius: duel.radiusPx,
      });
    }
  }

  stopTickIfIdle();
}
