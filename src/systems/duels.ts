// Player duels: two players fight to 1 health after a countdown, and nobody else has a part in it.
//
// This file holds the duels and answers three questions the combat code asks:
//   duelShields  - must this hit, heal or cast not land at all?
//   duelClamp    - how much of this hit may health lose? (never the last point, between the two duelists)
//   duelCastRefusal - why may this cast not be made, in words for the caster?
// It imports nothing of combat, so everything that deals damage can import it.
//
// With more than one server node ("More than one server node" below) each node that holds one of the two players holds
// a copy of the duel. The questions above are answered from the copy, by player id, so they hold for a hit that comes
// from or goes to another node as for one that stays on this one.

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
/** The same, for what another node says a duel ended with. */
export const DUEL_END_REASONS: ReadonlySet<string> = new Set<DuelEndReason>(["defeat", "forfeit", "left_radius", "no_action", "death", "disconnect", "cancelled"]);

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
  /** An image shown at its middle in place of the flag (the duelCenterMarker setting, as it was when it was made). */
  centerMarker?: string;
  /** How it ended is being settled with the other nodes (endDuel): nothing else ends it meanwhile. */
  ending?: boolean;
  /** When this node last looked whether it ended elsewhere, or whether a duelist who is elsewhere is still in the game. */
  lookedAt?: number;
  /** When this node last wrote it where every node can read it. */
  keptAt?: number;
  /** How many looks running found the duelist who is elsewhere gone from it. */
  awayMissed?: number;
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
/**
 * How much less than the full time without an attack still counts as not having attacked, for a duelist on another node.
 * Each node begins to count at its own tick and by its own clock, so of two who both did nothing one is always a little short.
 */
const DUEL_IDLE_SLACK_MS = 1000;
/** "a|b" (sorted) → until when the two cannot harm each other. */
const truces = new Map<string, number>();
const pairKey = (a: string, b: string): string => (a < b ? `${a}|${b}` : `${b}|${a}`);

/** Told when a duel is over, with its two players: what they left on each other is taken away (dots.ts, groundaoe.ts). */
const overHooks: Array<(aId: string, bId: string) => void> = [];
export const onDuelOver = (fn: (aId: string, bId: string) => void): void => { overHooks.push(fn); };

/**
 * Takes away what two players left on each other in a duel that is over: damage over time, stuns and slows, harmful
 * stat changes, areas on the ground, what one still owes the other, their minions' targets. Only what is of the other
 * of the two goes. It can be asked more than once: a second time finds nothing. Used when a duel ends, and for a
 * player who comes back with what was saved of them, or handed over, while the duel still ran (receiver.ts).
 */
export function endDuelLeftovers(aId: string, bId: string): void {
  for (const hook of overHooks) {
    try {
      hook(String(aId), String(bId));
    } catch { /* one that fails does not keep the rest from going */ }
  }
}

// ── More than one server node ──
//
// The two of a duel can stand on different nodes: a map is split between nodes, and players near a border see and hit
// each other across it. A duel is then not held in one place:
//   - Every node that holds one of the two holds a copy, made from the same record (DuelRecord). It answers the combat
//     code from its copy and tells its own player what happens.
//   - A node judges only the duelist it holds (outOf): it cannot see where the other one stands or whether they fight.
//   - How it ends is settled where every node can read it, and the first to say it decides (DuelCluster.settle). Two
//     nodes can find a reason in the same moment, each for its own player; both then show what was said first.
//   - The record is kept there too, for a node a duelist walks onto: it reads it and goes on with the duel (adoptDuel).
// None of this is used on a single server: `cluster` stays null, and a duel is the one object it always was.

/** A duel as it is given to another node and kept where every node can read it: what a copy is made from. */
export interface DuelRecord {
  id: string;
  challengerId: string;
  challengerUsername: string;
  acceptorId: string;
  acceptorUsername: string;
  map: string;
  layerId: string | null;
  center: { x: number; y: number };
  radiusPx: number;
  /** By the clock (ms since the epoch): every copy begins at this moment. */
  countdownEndsAt: number;
  avoidance: boolean;
  forfeitTimeoutMs: number;
  centerMarker?: string;
}

/** How a duel ended. */
export interface DuelVerdict { winnerId: string | null; reason: DuelEndReason }

/** What the duels need of the cluster; set by the receiver when this server is one node of several. */
export interface DuelCluster {
  /** Writes a duel where every node can read it: when it is made, and again while it runs. */
  keep(record: DuelRecord): void;
  /** Says how a duel ended. The first node to say it decides: what stands, and whether it is this node's word. */
  settle(record: DuelRecord, verdict: DuelVerdict): Promise<{ verdict: DuelVerdict; mine: boolean }>;
  /** Tells the node of a duelist who is not here how it ended. */
  tell(username: string, duelId: string, verdict: DuelVerdict): void;
  /**
   * How it ended, if another node has said so; and whether a duelist who is not here is gone from the duel: they left
   * the game, or play again as somebody the duel does not know (a new login has a new id).
   */
  look(record: DuelRecord, awayUsername: string | null): Promise<{ verdict: DuelVerdict | null; gone: boolean }>;
  /** How long (ms) a duelist who is not here has gone without attacking, as their node knows it; null: not known. */
  idleOf(record: DuelRecord, awayUsername: string): Promise<number | null>;
}
let cluster: DuelCluster | null = null;
/** Answers what was set before. */
export function setDuelCluster(given: DuelCluster | null): DuelCluster | null {
  const was = cluster;
  cluster = given;
  return was;
}

/** How often a node looks whether a duel ended elsewhere without its hearing of it. */
export const DUEL_LOOK_MS = 3000;
/** How often a node writes a running duel again: well within the time it is kept for (cluster/duelbook.ts). */
export const DUEL_KEEP_MS = 60_000;

/** Whether this node holds the player: one of another node is seen here at most as a mirror, which is not in the cache. */
const holds = (playerId: string): boolean => {
  const p = playerCache.get(playerId);
  return !!p && !p.remote;
};
/** Whether this node holds the player and is the one to judge them now: not while it hands them to another node. */
const judges = (playerId: string): boolean => {
  const p = playerCache.get(playerId);
  return !!p && !p.remote && !p.handoff && !p.wt?.data?.handedOff;
};

const recordOf = (duel: Duel): DuelRecord => ({
  id: duel.id, challengerId: duel.challengerId, challengerUsername: duel.challengerUsername, acceptorId: duel.acceptorId, acceptorUsername: duel.acceptorUsername,
  map: duel.map, layerId: duel.layerId, center: { ...duel.center }, radiusPx: duel.radiusPx, countdownEndsAt: duel.countdownEndsAt,
  avoidance: duel.avoidance, forfeitTimeoutMs: duel.forfeitTimeoutMs, ...(duel.centerMarker ? { centerMarker: duel.centerMarker } : {}),
});

/**
 * A record as another node sent it (in answer to a challenge, with a player it hands over, or in the cluster store),
 * when it is one a copy can be made from: null otherwise.
 */
export function duelRecordFrom(raw: any): DuelRecord | null {
  const text = (value: unknown) => typeof value === "string" && value.length > 0 && value.length <= 128;
  const number = (value: unknown) => typeof value === "number" && Number.isFinite(value);
  if (!raw || typeof raw !== "object") return null;
  if (![raw.id, raw.challengerId, raw.challengerUsername, raw.acceptorId, raw.acceptorUsername, raw.map].every(text)) return null;
  if (!(raw.layerId === null || text(raw.layerId)) || !raw.center || ![raw.center.x, raw.center.y, raw.radiusPx, raw.countdownEndsAt, raw.forfeitTimeoutMs].every(number)) return null;
  if (!(raw.radiusPx > 0) || raw.forfeitTimeoutMs < 0 || raw.challengerId === raw.acceptorId) return null;
  return {
    id: raw.id, challengerId: raw.challengerId, challengerUsername: raw.challengerUsername, acceptorId: raw.acceptorId, acceptorUsername: raw.acceptorUsername,
    map: raw.map, layerId: raw.layerId, center: { x: raw.center.x, y: raw.center.y }, radiusPx: raw.radiusPx, countdownEndsAt: raw.countdownEndsAt,
    avoidance: !!raw.avoidance, forfeitTimeoutMs: raw.forfeitTimeoutMs, ...(typeof raw.centerMarker === "string" && raw.centerMarker.length <= 512 ? { centerMarker: raw.centerMarker } : {}),
  };
}

/** The duel a player is in, as another node is given it; null when they are in none. */
export function duelRecordOf(playerId: unknown): DuelRecord | null {
  const duel = duelOf(String(playerId ?? ""));
  return duel ? recordOf(duel) : null;
}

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
/** The same for a player as they are given: one of another node says their layer themselves (cluster/kinds/players.ts). */
const layerOfPlayer = (p: any): string | null => (p?.remote ? p.layerId ?? p.aoi?.layerId ?? null : layerOf(String(p.id)));

/**
 * Start a new duel between two players. Called when the invitation is accepted. False when it could not be made.
 * One of the two may be a player of another node, as this node sees them (a mirror): the duel is made here and the
 * other node is given its record (duelRecordOf). `id`: the id it is to have, when the other node has named one.
 */
export function startDuel(challenger: any, acceptor: any, id?: string): boolean {
  const cPos = challenger?.location?.position;
  const aPos = acceptor?.location?.position;
  if (!cPos || !aPos) return false;
  const cId = String(challenger.id), aId = String(acceptor.id);
  if (cId === aId || playerToDuel.has(cId) || playerToDuel.has(aId)) return false;
  // Two on different layers of a map are not there for each other.
  const layerId = layerOfPlayer(challenger);
  if (layerOfPlayer(acceptor) !== layerId) return false;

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
  // (told apart from the duels of every other node, where its end is written for all of them)
  id ??= `duel_${nextDuelId++}_${now}_${Math.random().toString(36).slice(2, 8)}`;
  if (duels.has(id)) return false;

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
    ...(centerMarker ? { centerMarker } : {}),
  };

  duels.set(id, duel);
  playerToDuel.set(cId, id);
  playerToDuel.set(aId, id);
  duel.keptAt = now;
  cluster?.keep(recordOf(duel));

  // Both are told at once: the client shows the countdown, and the duel's ground and marker from this moment.
  // (one of another node is told by their own node, when it is given the record)
  const pkt = countdownPacket(duel, countdownSeconds);
  sendPacket(challenger, pkt);
  sendPacket(acceptor, pkt);

  ensureTick();
  return true;
}

/** What tells a duelist of the duel and its countdown. `resumed`: they are in it already, and are told again. */
const countdownPacket = (duel: Duel, countdownSeconds: number, resumed = false) => packetManager.duelCountdown({
  duelId: duel.id,
  challengerId: duel.challengerId,
  challengerUsername: duel.challengerUsername,
  acceptorId: duel.acceptorId,
  acceptorUsername: duel.acceptorUsername,
  center: duel.center,
  radiusPx: duel.radiusPx,
  countdownSeconds,
  avoidance: duel.avoidance,
  centerMarker: duel.centerMarker,
  ...(resumed ? { resumed: true } : {}),
});

/**
 * Makes this node's copy of a duel that was made on another node, or that one of its players brought along when they
 * walked onto this node. True when this node holds it afterwards (it may have held it already); false when one of the
 * two is in another duel here. It tells nobody: whoever calls it does (showDuelTo).
 * `arrived`: who came to this node with it. When they last attacked was counted by the node they left, so on a copy this
 * node already has they get a full time to attack again, as on a new one.
 */
export function adoptDuel(record: DuelRecord, now: number = Date.now(), arrived: string | null = null): boolean {
  const known = duels.get(record.id);
  if (known) {
    if (arrived !== null && arrived in known.lastOffensiveAction) known.lastOffensiveAction[arrived] = now;
    return true;
  }
  if (playerToDuel.has(record.challengerId) || playerToDuel.has(record.acceptorId)) return false;
  const begun = now >= record.countdownEndsAt;
  const duel: Duel = {
    id: record.id,
    challengerId: record.challengerId,
    challengerUsername: record.challengerUsername,
    acceptorId: record.acceptorId,
    acceptorUsername: record.acceptorUsername,
    map: record.map,
    layerId: record.layerId,
    center: { x: record.center.x, y: record.center.y },
    radiusPx: record.radiusPx,
    state: begun ? "active" : "countdown",
    countdownEndsAt: record.countdownEndsAt,
    startedAt: begun ? record.countdownEndsAt : 0,
    // (one who arrives in the middle of it has a full time to attack again: when they last did stayed behind)
    lastOffensiveAction: { [record.challengerId]: now, [record.acceptorId]: now },
    avoidance: record.avoidance,
    forfeitTimeoutMs: record.forfeitTimeoutMs,
    ...(record.centerMarker ? { centerMarker: record.centerMarker } : {}),
    lookedAt: now,
    keptAt: now,
  };
  duels.set(duel.id, duel);
  playerToDuel.set(duel.challengerId, duel.id);
  playerToDuel.set(duel.acceptorId, duel.id);
  ensureTick();
  return true;
}

/**
 * Tells a duelist this node holds of their duel as it stands: its ground and what is left of its countdown, and that it
 * has begun when it has. `resumed`: they were in it before they came here (the client keeps what it shows).
 */
export function showDuelTo(player: any, resumed = false, now: number = Date.now()): void {
  const duel = duelOf(String(player?.id ?? ""));
  if (!duel || duel.state === "ended") return;
  sendPacket(player, countdownPacket(duel, Math.max(0, Math.ceil((duel.countdownEndsAt - now) / 1000)), resumed));
  if (duel.state === "active") sendPacket(player, packetManager.duelStarted({ duelId: duel.id, ...(resumed ? { resumed: true } : {}) }));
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
  if (!duel || duel.state === "ended" || duel.ending) return;
  if (duel.state !== "active") {
    winnerId = null;
    reason = "cancelled";
  }
  if (!cluster) {
    finishDuel(duel, { winnerId, reason }, true);
    return;
  }
  // One node of several: another may be ending this duel in the same moment, for a reason of its own player's. How it
  // ended is said where all of them read it, and what was said first stands. Until that is known nothing harmful
  // passes between the two (decided), and nothing else ends it (ending).
  duel.ending = true;
  duel.decided = true;
  // It is over, whichever node's word stands, and nothing harmful passes between the two from here on: what they left
  // on each other goes now and not when the store has answered. A player who is leaving the game is saved in this
  // same moment (server.ts), and would otherwise be saved with the opponent's damage over time still on them.
  if (duel.state === "active") endDuelLeftovers(duel.challengerId, duel.acceptorId);
  const nodes = cluster, record = recordOf(duel);
  const say = (mine: DuelVerdict) => nodes.settle(record, mine).then(
    (settled) => finishDuel(duel, settled.verdict, settled.mine),
    // (the store could not be reached: this node's word is all there is)
    () => finishDuel(duel, mine, true),
  );
  // Its own duelist did not attack in time, and the other is held by another node. This node cannot see whether that
  // one attacked: their node is asked. When neither did, nobody wins, as on one server. Both nodes come here in the
  // same moment then, each for its own duelist, and without the question each would name the other's the winner, with
  // the first to say it deciding. No answer: the one who did not attack here has lost, unless the other is gone.
  if (reason === "no_action" && winnerId !== null && !holds(winnerId)) {
    const awayId = winnerId;
    // (never more than half of a time that is itself very short)
    const enough = duel.forfeitTimeoutMs - Math.min(DUEL_IDLE_SLACK_MS, duel.forfeitTimeoutMs / 2);
    nodes.idleOf(record, nameIn(duel, awayId)).then(
      async (idleMs): Promise<DuelVerdict> => {
        if (idleMs !== null) return { winnerId: duel.forfeitTimeoutMs > 0 && idleMs > enough ? null : awayId, reason };
        // Their node does not say. When that is because they are gone from the duel, they have not won it.
        const { gone } = await nodes.look(record, nameIn(duel, awayId));
        return gone ? { winnerId: otherOf(duel, awayId), reason: "disconnect" } : { winnerId: awayId, reason };
      },
    ).catch((): DuelVerdict => ({ winnerId: awayId, reason })).then(say);
    return;
  }
  say({ winnerId, reason });
}

/**
 * How long a duelist has gone without attacking, in a duel that has begun: null when that is not known here (they are
 * not in that duel on this node). Asked by the node of their opponent before it ends the duel for not attacking.
 */
export function duelIdleMs(playerId: unknown, duelId: unknown, now: number = Date.now()): number | null {
  const pid = String(playerId ?? ""), duel = duels.get(String(duelId ?? ""));
  if (!duel || duel.state !== "active" || (duel.challengerId !== pid && duel.acceptorId !== pid)) return null;
  return Math.max(0, now - (duel.lastOffensiveAction[pid] ?? duel.startedAt));
}

/**
 * A duel ended on another node, which says how: this node's copy ends the same way. Its player is told, and what the
 * two left on each other is taken off them here. Nothing is announced: the node that ended it did.
 */
export function duelOverElsewhere(duelId: string, verdict: DuelVerdict): void {
  const duel = duels.get(String(duelId));
  if (duel) finishDuel(duel, verdict, false);
}

/**
 * The end of a duel on this node: its players here are told, and what the two left on each other is taken off them.
 * `announce`: this node is the one that ended it, so it says so to plugins (DUEL_ENDED, once for a duel however many
 * nodes held a copy) and to the node of a duelist who is elsewhere.
 */
function finishDuel(duel: Duel, verdict: DuelVerdict, announce: boolean): void {
  if (duel.state === "ended") return;
  const duelId = duel.id, { winnerId, reason } = verdict;
  const fought = duel.state === "active";
  duel.state = "ended";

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
  endDuelLeftovers(duel.challengerId, duel.acceptorId);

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

  if (announce) {
    if (cluster) for (const id of [duel.challengerId, duel.acceptorId]) if (!holds(id)) cluster.tell(nameIn(duel, id), duelId, verdict);
    listener.emit(Events.DUEL_ENDED, {
      duelId,
      time: now,
      reason,
      players: [challenger, acceptor],
      winner,
      loser,
    });
  }

  stopTickIfIdle();
}

/** This node holds neither of the two any more (both walked on to other nodes): its copy goes, and the duel goes on there. */
function dropCopy(duel: Duel): void {
  duel.state = "ended";
  if (playerToDuel.get(duel.challengerId) === duel.id) playerToDuel.delete(duel.challengerId);
  if (playerToDuel.get(duel.acceptorId) === duel.id) playerToDuel.delete(duel.acceptorId);
  duels.delete(duel.id);
}

/**
 * One node of several: looks whether the duel ended elsewhere without this node hearing of it (what was sent can be
 * lost, and a duelist can be between two nodes when it is), and whether a duelist who is elsewhere has left the game
 * with nobody to say so (their node died). And writes the duel again from time to time, so that it is kept while it runs.
 */
function lookElsewhere(duel: Duel, now: number): void {
  if (!cluster) return;
  const record = recordOf(duel);
  if (now - (duel.keptAt ?? 0) >= DUEL_KEEP_MS) {
    duel.keptAt = now;
    cluster.keep(record);
  }
  const awayId = [duel.challengerId, duel.acceptorId].find((id) => !holds(id)) ?? null;
  cluster.look(record, awayId ? nameIn(duel, awayId) : null).then((found) => {
    if (duel.state === "ended") return;
    if (found.verdict) finishDuel(duel, found.verdict, false);
    else if (found.gone && awayId && !holds(awayId)) {
      // Found gone twice running: once can be the moment in which the node they walk onto has them but not yet their duel.
      duel.awayMissed = (duel.awayMissed ?? 0) + 1;
      if (duel.awayMissed >= 2) endDuel(duel.id, otherOf(duel, awayId), "disconnect");
    } else duel.awayMissed = 0;
  }, () => { /* not known now: asked again at the next look */ });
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
  if (cluster) {
    // One node of several: a duelist this node does not hold, or is handing to another node, is that node's to judge.
    // One who left the game is said to have by the node they left (onPlayerDisconnect), or found gone (lookElsewhere).
    if (!judges(playerId)) return null;
  } else if (!p || p.handoff || p.wt?.data?.handedOff) {
    // Gone from this server: left the game.
    return "disconnect";
  }
  if (p.isDead || p.isGhost || Number(p.stats?.health) <= 0) return "death";
  if (String(p.location?.map ?? "").replace(".json", "") !== duel.map) return "left_radius";
  // On another layer of the map: gone from the duel's ground as surely as by walking off it. Nothing should get a
  // duelist here: what moves players between layers by itself leaves them where they are (aoi.ts), a summon by a
  // player is refused (summonstones.ts) and one by staff calls the duel off first (cancelDuel). It is kept so that a
  // duel whose two can no longer reach each other ends at once, whatever moved one of them, and does not hang.
  // (one who has no layer at all has just been handed to this node and is not placed yet: they are on none, not on another)
  const layer = layerOf(playerId);
  if (layer !== duel.layerId && !(cluster && layer === null)) return "left_radius";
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
    if (duel.state === "ended" || duel.ending) continue;

    if (cluster) {
      // Both walked on to other nodes: the duel is theirs now, and this copy has nobody to answer for.
      if (!holds(duel.challengerId) && !holds(duel.acceptorId)) {
        dropCopy(duel);
        continue;
      }
      if (now - (duel.lookedAt ?? 0) >= DUEL_LOOK_MS) {
        duel.lookedAt = now;
        lookElsewhere(duel, now);
      }
    }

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

      // Said once for a duel, however many nodes hold a copy: by the node that holds who challenged.
      if (!cluster || holds(duel.challengerId)) listener.emit(Events.DUEL_STARTED, {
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
