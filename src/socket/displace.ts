import gameLoop from "../services/gameloop";
import playerCache from "../services/playermanager";
import { ghosts } from "../cluster/ghosts";
import { isHeld } from "../systems/cutsceneheld";
import player from "../systems/player";
import { reachAlong } from "../systems/reach";
import { modifierFlag } from "../systems/modifiers";
import { combat } from "../systems/creatures";
import { registerSpellEffect } from "../systems/spelleffects";
import { packetManager } from "./packet_manager";
import { broadcastToAOI, shouldUpdateAOI, updatePlayerAOI } from "./aoi";
import { bumpStateRevision, despawnBatchQueue, interruptPlayerCast, resyncNpcChunks, spawnBatchQueue, stateRevision } from "./receiver";

// Spells that move a player at once: a step forward (step), and being thrown or pulled (push). The server alone says how
// far, and what stops them.

/** The body a walking player is tested with. */
const BODY = { width: 24, height: 40 } as any;
/** A pulled player stops this far from who pulls. */
const PULL_STOP_PX = 40;

const D = Math.SQRT1_2;
const WAYS: Record<string, { x: number; y: number }> = {
  up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 },
  upleft: { x: -D, y: -D }, upright: { x: D, y: -D }, downleft: { x: -D, y: D }, downright: { x: D, y: D },
};

/** One step the way a direction goes. */
export const wayOf = (direction: unknown): { x: number; y: number } => WAYS[String(direction ?? "down")] ?? WAYS.down!;

const freeFor = (target: any) => (x: number, y: number): boolean =>
  player.checkCollisionSync(target.location.map, { x, y, direction: target.location.position.direction || "down" } as any, BODY).value === false;

async function moveAtOnce(target: any, way: { x: number; y: number }, px: number): Promise<boolean> {
  const pos = target?.location?.position;
  if (!pos || !(px > 0)) return false;
  const to = reachAlong({ x: Number(pos.x), y: Number(pos.y) }, way, px, freeFor(target));
  if (to.x === Math.round(Number(pos.x)) && to.y === Math.round(Number(pos.y))) return false;
  return putAt(target, to, pos.direction || "down");
}

/** The player is at a spot of their map at once, and everyone sees it. */
async function putAt(target: any, to: { x: number; y: number }, direction: string): Promise<boolean> {
  const pos = target.location.position;
  // A walk under way goes on from the new spot.
  const walksOn = !!target.moving || gameLoop.isPlayerMoving(target.id);
  target.location.position = { ...pos, x: to.x, y: to.y, direction };
  ghosts.touch("player", target.id);
  playerCache.set(target.id, target);
  bumpStateRevision();
  if (shouldUpdateAOI(target)) await updatePlayerAOI(target, spawnBatchQueue, despawnBatchQueue);
  broadcastToAOI(target, packetManager.moveXY({
    i: target.id, d: { x: to.x, y: to.y, dr: direction }, r: stateRevision(), s: target.isStealth ? 1 : 0, w: walksOn ? 1 : 0,
  }), true);
  if (target.wt) await resyncNpcChunks(target, target.wt);
  return true;
}

/** The caster is `px` further the way they face. */
export const stepForward = (caster: any, px: number): Promise<boolean> =>
  moveAtOnce(caster, WAYS[String(caster?.location?.position?.direction ?? "down")] ?? WAYS.down!, px);

/** The caster is `px` further back, still facing the way they did. */
export function stepAway(caster: any, px: number): Promise<boolean> {
  const way = wayOf(caster?.location?.position?.direction);
  return moveAtOnce(caster, { x: -way.x, y: -way.y }, px);
}

/** The caster is beside someone at once, up to `px` away. */
export async function stepBeside(caster: any, at: { x: number; y: number }, px: number): Promise<boolean> {
  const from = caster?.location?.position;
  if (!from) return false;
  const far = Math.hypot(at.x - from.x, at.y - from.y);
  return far > PULL_STOP_PX && moveAtOnce(caster, { x: (at.x - from.x) / far, y: (at.y - from.y) / far }, Math.min(px, far - PULL_STOP_PX));
}

/** Where one stands behind somebody who faces a direction. */
const BEHIND_PX = 40;

/** The caster is behind someone at once, facing them. Beside them when there is no room. */
export async function stepBehind(caster: any, target: { x: number; y: number; direction: string }, px: number): Promise<boolean> {
  const from = caster?.location?.position;
  if (!from || Math.hypot(target.x - from.x, target.y - from.y) > px + BEHIND_PX) return false;
  const way = WAYS[target.direction] ?? WAYS.down!;
  const to = { x: Math.round(target.x - way.x * BEHIND_PX), y: Math.round(target.y - way.y * BEHIND_PX) };
  return freeFor(caster)(to.x, to.y) ? putAt(caster, to, target.direction) : stepBeside(caster, target, px);
}

/** The caster and somebody else are each where the other was. False when that one cannot be moved. */
export async function stepSwap(caster: any, other: { creature?: any; player?: any }): Promise<boolean> {
  const from = caster?.location?.position;
  if (!from) return false;
  const to = other.creature ?? other.player?.location?.position;
  if (other.creature ? !combat.canBeMoved(other.creature) : !to || other.player.remote || isHeld(other.player) || modifierFlag(other.player, "no_push")) return false;
  const mine = { x: Math.round(Number(from.x)), y: Math.round(Number(from.y)) }, theirs = { x: Math.round(Number(to.x)), y: Math.round(Number(to.y)) };
  if (!freeFor(caster)(theirs.x, theirs.y)) return false;
  await putAt(caster, theirs, from.direction || "down");
  if (other.creature) combat.place(other.creature, mine);
  else await putAt(other.player, mine, to.direction || "down");
  return true;
}

/** Somebody is thrown to a spot, as far as nothing is in the way. Whether they moved. */
export async function throwTo(foe: { creature?: any; player?: any }, to: { x: number; y: number }): Promise<boolean> {
  const at = foe.creature ?? foe.player.location.position, far = Math.hypot(to.x - at.x, to.y - at.y);
  if (far < 1) return false;
  const way = { x: (to.x - at.x) / far, y: (to.y - at.y) / far };
  if (foe.creature) return combat.canBeMoved(foe.creature) && combat.push(foe.creature, { x: at.x - way.x * 10, y: at.y - way.y * 10 }, far);
  if (foe.player.remote || isHeld(foe.player) || modifierFlag(foe.player, "no_push")) return false;
  const moved = await moveAtOnce(foe.player, way, far);
  if (moved && foe.player.casting && foe.player.interruptableSpell) await interruptPlayerCast(foe.player);
  return moved;
}

/** A player is at a spot at once. */
export const goTo = (who: any, to: { x: number; y: number }): Promise<boolean> => putAt(who, { x: Math.round(to.x), y: Math.round(to.y) }, who.location.position.direction || "down");

/** The caster is back where they were. */
export const stepBack = (caster: any, to: { x: number; y: number }): Promise<boolean> => putAt(caster, to, caster.location.position.direction || "down");

// (nobody takes the controls from a player: one who would run is pushed away)
registerSpellEffect("flee", async ({ caster, target, effect }) => {
  const from = caster?.location?.position, at = target?.location?.position, px = Number(effect.value) || 0;
  if (!from || !at || !(px > 0) || !target.stats || target.id === caster.id || isHeld(target) || modifierFlag(target, "no_push")) return;
  const far = Math.hypot(at.x - from.x, at.y - from.y);
  const moved = await moveAtOnce(target, far < 1 ? WAYS.down! : { x: (at.x - from.x) / far, y: (at.y - from.y) / far }, px);
  if (moved && target.casting && target.interruptableSpell) await interruptPlayerCast(target);
});

registerSpellEffect("push", async ({ caster, target, effect }) => {
  // (away from the spell's target: only those the spell reaches from there are moved)
  const from = effect.from === "target" ? effect.at : caster?.location?.position;
  const at = target?.location?.position;
  const px = Number(effect.value) || 0;
  if (!from || !at || !px || !target.stats || target.id === caster.id || isHeld(target) || modifierFlag(target, "no_push")) return;
  const far = Math.hypot(at.x - from.x, at.y - from.y);
  const away = far < 1 ? WAYS.down! : { x: (at.x - from.x) / far, y: (at.y - from.y) / far };
  const moved = px > 0
    ? await moveAtOnce(target, away, px)
    : await moveAtOnce(target, { x: -away.x, y: -away.y }, Math.min(-px, Math.max(0, far - PULL_STOP_PX)));
  if (moved && target.casting && target.interruptableSpell) await interruptPlayerCast(target);
});
