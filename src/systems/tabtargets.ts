// What Tab targets (handlers/targeting.ts): one list of the players and creatures that can be attacked, on every side.
// Those already fighting the player come first, so nothing new is pulled in the middle of a fight, then the nearest.
// Each press goes to one that had no turn yet. The order would not do for that: a cast turns the player to the target and
// everyone moves, so the next in an order is often the one before.

import { setting } from "./gamesettings/store";
import { FACING } from "./selfstate";

export interface TabCandidate { /** A player's id, or `c:<id>` of a creature. */ key: string; x: number; y: number; fighting: boolean }
/** The part of the world the player sees. */
export interface TabView { left: number; top: number; right: number; bottom: number }

interface Turns { had: Set<string>; at: number }
const turns = new Map<string, Turns>();
export const forgetTabTurns = (playerId: string): void => { turns.delete(playerId); };

/** What the client says it sees; null when it says nothing that can be right (then only the range counts). */
export function readTabView(raw: any): TabView | null {
  if (!Array.isArray(raw) || raw.length !== 4 || !raw.every((n) => typeof n === "number" && Number.isFinite(n))) return null;
  const [left, top, right, bottom] = raw as [number, number, number, number];
  return right > left && bottom > top ? { left, top, right, bottom } : null;
}

/** Whether (x, y) is within `angle` degrees about the way the player faces. */
export function withinAngle(self: { x: number; y: number; direction?: string }, at: { x: number; y: number }, angle: number): boolean {
  if (angle >= 360) return true;
  const way = FACING[self.direction ?? "down"] ?? FACING.down!, dx = at.x - self.x, dy = at.y - self.y, far = Math.hypot(dx, dy);
  if (far === 0) return true;
  const cosine = Math.min(1, Math.max(-1, (dx * way.x + dy * way.y) / far));
  return (Math.acos(cosine) * 180) / Math.PI <= angle / 2 + 1e-6;
}

/** The next target of a player, or null when there is none, or none but the one they have. */
export function nextTabTarget(
  playerId: string, self: { x: number; y: number; direction?: string }, candidates: TabCandidate[],
  current: string | null, range: number, view: TabView | null, now: number = Date.now(),
): string | null {
  const angle = setting("tabTargetAngle");
  const there = candidates.filter((c) => Math.hypot(c.x - self.x, c.y - self.y) <= range && withinAngle(self, c, angle)
    && (!view || (c.x >= view.left && c.x <= view.right && c.y >= view.top && c.y <= view.bottom)));
  let mine = turns.get(playerId);
  // Without a target, or after a while, it starts over with the first
  if (!mine || current === null || now - mine.at > setting("tabTargetForgetSeconds") * 1000) turns.set(playerId, (mine = { had: new Set(), at: now }));
  mine.at = now;
  if (current !== null) mine.had.add(current);
  let left = there.filter((c) => !mine.had.has(c.key));
  if (left.length === 0) {
    // everyone had a turn: around again
    mine.had = new Set(current === null ? [] : [current]);
    left = there.filter((c) => c.key !== current);
  }
  const far = (c: TabCandidate): number => Math.hypot(c.x - self.x, c.y - self.y);
  let next: TabCandidate | null = null;
  for (const c of left) if (!next || (c.fighting !== next.fighting ? c.fighting : far(c) < far(next))) next = c;
  if (!next) return null;
  mine.had.add(next.key);
  return next.key;
}
