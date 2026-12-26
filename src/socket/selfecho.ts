import { packetManager } from "./packet_manager";
import { setting } from "../systems/gamesettings/store";
import { speedFactor } from "../systems/modifiers";
import { overriddenSpeed } from "../systems/speedoverride";
import { TICK_MS } from "../services/tickrate";

/**
 * What a walking player is told of their own position. A client that predicts its walk (core/selfpredict.ts in the
 * Gateway) numbers each walk input; the server answers with where it has the player, the input it last applied, how
 * long it has walked that input, the speed it walks the player at and whether the walk has stopped. The client checks
 * its prediction against that and corrects it, so it needs the answer only now and then (the "selfPositionRate" game
 * setting) and at once when the walk stops or its speed changes. A client that does not number its input is answered
 * on every step, as before.
 */

/** px per 30 Hz tick, from the live walk speed setting (180 px a second is 6); scaledStep keeps that speed at any TICK_RATE. */
export const baseSpeed = (): number => setting("walkSpeed") / 30;

/** A turn is blended from the old direction to the new over this long (the client's walk does the same, selfpredict.ts). */
export const TURN_BLEND_MS = 50;
/**
 * A walk superseded by a newer input goes on stepping while that input is handled (its handler awaits before it takes the
 * walk over), as the client's walk does until the turn; one left this long with no new walk is stopped.
 */
export const SUPERSEDED_WALK_MS = 1000;

/**
 * How far through the turn the walk was, on average, between `t0` and `t1` (0: the old direction, 1: the new one): the
 * share a step over that time takes of the new direction. The turn begins at `turnAt` and blends over `blendMs`. The
 * client works its frames out the same way, so a step that straddles the turn walks what the client walked.
 */
/**
 * Where a walking player is at `now`, between steps: their last step (with its sub-px carry) and the walk since, at
 * this moment's blend of a turn. The server steps at its ticks; a stop comes between them.
 */
export function walkAheadOf(
  p: any,
  now: number,
  units: Readonly<Record<string, { dx: number; dy: number }>>,
  tickMs: number = TICK_MS,
): { x: number; y: number } {
  const pos = p?.location?.position ?? { x: 0, y: 0 };
  const x = Number(pos.x) + (Number(p?._stepCarry?.x) || 0);
  const y = Number(pos.y) + (Number(p?._stepCarry?.y) || 0);
  const last = Number(p?._lastStepAt);
  const state = p?._movementState;
  if (!Number.isFinite(last) || !state || !p?.moving) return { x, y };
  const since = Math.max(0, Math.min(now - last, tickMs));
  const from = units[state.currentDirection] ?? { dx: 0, dy: 0 };
  const to = units[state.targetDirection] ?? from;
  const w = turnWeight(now - since, now, Number(state.directionChangeTime) || 0);
  const px = (walkPxPerSecond(p) * since) / 1000;
  return { x: x + (from.dx + (to.dx - from.dx) * w) * px, y: y + (from.dy + (to.dy - from.dy) * w) * px };
}

/** At most this many ticks of time a step of a timed walk covers (a late tick walks what it missed, no more). */
export const TIMED_STEP_MAX_TICKS = 3;

export function turnWeight(t0: number, t1: number, turnAt: number, blendMs: number = TURN_BLEND_MS): number {
  const p = (t: number) => (blendMs <= 0 ? (t >= turnAt ? 1 : 0) : Math.max(0, Math.min(1, (t - turnAt) / blendMs)));
  if (!(t1 > t0)) return p(t1);
  const area = (t: number) => {
    const s = t - turnAt;
    if (s <= 0) return 0;
    if (blendMs <= 0 || s >= blendMs) return blendMs / 2 + (s - Math.max(0, blendMs));
    return (s * s) / (2 * blendMs);
  };
  return Math.max(0, Math.min(1, (area(t1) - area(t0)) / (t1 - t0)));
}

/** The px a 30 Hz tick of walking takes the player: more mounted or as a ghost, less when slowed. */
export function walkSpeedOf(currentPlayer: any): number {
  // An admin's /speed: their whole speed, in place of mount, ghost and slows (overriddenSpeed holds it to 30 px a tick)
  const override = overriddenSpeed(currentPlayer, baseSpeed());
  if (override !== null) return override;
  const multiplier = currentPlayer.mounted ? setting("mountSpeedMultiplier") : currentPlayer.isGhost ? setting("ghostSpeedMultiplier") : 1;
  return baseSpeed() * multiplier * (currentPlayer.slowMultiplier || 1) * speedFactor(currentPlayer);
}

/** The px a second the engine walks the player at: scaledStep rounds the 30 Hz step to whole px, so this is what it steps. */
export function walkPxPerSecond(currentPlayer: any): number {
  return Math.round(walkSpeedOf(currentPlayer)) * 30;
}

export interface MoveInput {
  /** Lower case: one of the eight directions, "abort", or anything else (ignored by the handler). */
  direction: string;
  /** The client's number for the input (0 to 65535), or null from a client that does not predict. */
  seq: number | null;
}

/** A MOVEXY's data: a direction ("UP", "ABORT"), or { d: direction, q: input number } from a client that predicts. */
export function moveInputOf(data: unknown): MoveInput {
  if (data && typeof data === "object") {
    const raw = data as { d?: unknown; q?: unknown };
    const seq = Number(raw.q);
    return { direction: String(raw.d ?? "").toLowerCase(), seq: Number.isInteger(seq) && seq >= 0 && seq <= 0xffff ? seq : null };
  }
  return { direction: String(data ?? "").toLowerCase(), seq: null };
}

/** Where a predicting client stopped its walk ({ d: "ABORT", q, x, y }), or null when it does not say. */
/** A node takes a handoff claim (handoffClaimOf) only this long after the player landed on it, and only once. */
export const HANDOFF_CLAIM_MS = 2000;

/**
 * The spot a predicting client says its walk has the player at as a node swap ends (a MOVEXY with `h: 1`): the walk
 * goes on from it on the new node when near enough (agreedHandoff), so the player does not slip back after the swap.
 */
export function handoffClaimOf(data: unknown): { x: number; y: number } | null {
  if (!data || typeof data !== "object" || (data as { h?: unknown }).h !== 1) return null;
  return stopClaimOf(data);
}

/** Whether this connection may still make its handoff claim (once, HANDOFF_CLAIM_MS after landing): taken by asking. */
export function takeHandoffClaim(wt: any, now: number): boolean {
  const until = wt?.data?.handoffClaimUntil;
  if (typeof until !== "number" || !(now <= until)) return false;
  wt.data.handoffClaimUntil = undefined;
  return true;
}

/** The claimed spot when it is within `allowancePx` on each axis of where the walk is (walkAheadOf) and open; else null. */
export function agreedHandoff(expected: { x: number; y: number }, claim: { x: number; y: number } | null, allowancePx: number, blocked: (x: number, y: number) => boolean): { x: number; y: number } | null {
  if (!claim || !(allowancePx > 0)) return null;
  if (Math.abs(claim.x - expected.x) > allowancePx || Math.abs(claim.y - expected.y) > allowancePx) return null;
  return blocked(claim.x, claim.y) ? null : { x: claim.x, y: claim.y };
}

export function stopClaimOf(data: unknown): { x: number; y: number } | null {
  if (!data || typeof data !== "object") return null;
  const raw = data as { x?: unknown; y?: unknown };
  const x = Number(raw.x);
  const y = Number(raw.y);
  return Number.isInteger(x) && Number.isInteger(y) ? { x, y } : null;
}

/**
 * Where a walk a predicting client stopped ends. The engine steps whole ticks at its own beat and the client walks
 * smoothly, so the two stop up to about half a step apart (more with jitter on the way); the client's point is taken when
 * it is within "stopAgreementPx" of the engine's on each axis and nothing blocks it, else the engine's stands and the
 * client is moved to it. 0 turns it off.
 */
export function agreedStop(at: { x: number; y: number }, claim: { x: number; y: number } | null, allowancePx: number, blocked: (x: number, y: number) => boolean, reach: WalkReach | null, expected: { x: number; y: number } = at): { x: number; y: number } | null {
  if (!claim || !(allowancePx > 0) || !reach) return null;
  // Weighed against where the walk is as the stop comes (walkAheadOf): the last step was up to a tick before it.
  if (Math.abs(claim.x - expected.x) > allowancePx || Math.abs(claim.y - expected.y) > allowancePx) return null;
  // Never further from where the walk began than it could have gone at the player's speed: stops cannot add distance.
  if (Math.abs(claim.x - reach.x) > reach.px || Math.abs(claim.y - reach.y) > reach.px) return null;
  if ((claim.x !== at.x || claim.y !== at.y) && blocked(claim.x, claim.y)) return null;
  return { x: claim.x, y: claim.y };
}

/** Where a walk began and the most px on each axis it can have gone from there (a diagonal steps full speed on both). */
export interface WalkReach { x: number; y: number; px: number }

/**
 * How far the player's walk can have gone, from where and when it began (_walkStart, set as it starts): its first step
 * as the input arrives, then the walk speed for the time since, and a px for rounding. Null when no walk is known.
 */
export function walkReachOf(currentPlayer: any, now: number, tickMs: number = TICK_MS): WalkReach | null {
  const start = currentPlayer?._walkStart;
  if (!start || typeof start.at !== "number") return null;
  const px = (walkPxPerSecond(currentPlayer) * (Math.max(0, now - start.at) + tickMs)) / 1000 + 1;
  return { x: Number(start.x), y: Number(start.y), px };
}

/** Takes a numbered input: the connection predicts from now on, and the echoes are counted from this input. */
export function noteInput(wt: any, currentPlayer: any, input: MoveInput, now: number): void {
  if (input.seq === null || !currentPlayer) return;
  if (wt?.data) wt.data.predicts = true;
  currentPlayer._inputSeq = input.seq;
  currentPlayer._inputAt = now;
}

export const predicts = (wt: any): boolean => wt?.data?.predicts === true;

/** Whether this step's position is sent to the player themselves. */
export function selfEchoDue(wt: any, currentPlayer: any, now: number, rate: number = setting("selfPositionRate"), tickMs: number = TICK_MS): boolean {
  if (!predicts(wt)) return true;
  if (walkPxPerSecond(currentPlayer) !== currentPlayer._echoSpeed) return true;
  const last = currentPlayer._selfEchoAt;
  return typeof last !== "number" || now - last >= 1000 / Math.max(1, rate) - tickMs / 2;
}

/** The player's position as an answer to their numbered input (packetManager.moveXY with its self part). */
export function selfEchoPacket(wt: any, currentPlayer: any, now: number, revision: number, stopped: boolean): any[] {
  const position = currentPlayer.location?.position ?? {};
  return packetManager.moveXY({
    i: wt.data.id,
    d: { x: Number(position.x), y: Number(position.y), dr: position.direction },
    r: revision,
    s: currentPlayer.isStealth ? 1 : 0,
    self: {
      q: Number(currentPlayer._inputSeq) || 0,
      e: typeof currentPlayer._inputAt === "number" ? Math.max(0, now - currentPlayer._inputAt) : 0,
      v: walkPxPerSecond(currentPlayer),
      stopped,
    },
  });
}

type Send = (wt: any, packet: any) => void;

export function sendSelfEcho(wt: any, currentPlayer: any, send: Send, now: number, revision: number, stopped = false): void {
  if (!wt || wt.readyState !== 1 || !wt.data) return;
  currentPlayer._selfEchoAt = now;
  currentPlayer._echoSpeed = walkPxPerSecond(currentPlayer);
  send(wt, selfEchoPacket(wt, currentPlayer, now, revision, stopped));
}

/** How long after a stop its answer is sent again: it travels as a datagram, and a lost one would leave the client walking. */
export const STOP_ECHO_AGAIN_MS = 200;

/**
 * Tells a predicting player their walk stopped here (the key let go, a wall, a stun, death, anything that ends it), and
 * again STOP_ECHO_AGAIN_MS later while it is still stopped on the same input.
 */
export function sendStopEcho(wt: any, currentPlayer: any, send: Send, revision: () => number, timer: typeof setTimeout = setTimeout): void {
  if (!predicts(wt) || !currentPlayer || wt.readyState !== 1) return;
  sendSelfEcho(wt, currentPlayer, send, performance.now(), revision(), true);
  const seq = currentPlayer._inputSeq;
  const again: any = timer(() => {
    if (wt.readyState !== 1 || currentPlayer.moving || currentPlayer._inputSeq !== seq) return;
    sendSelfEcho(wt, currentPlayer, send, performance.now(), revision(), true);
  }, STOP_ECHO_AGAIN_MS);
  again?.unref?.();
}
