import { ATTACKER_COUNTS_MS } from "./effectrules";
import { hasOf } from "./modifiers";
import { isStunned } from "./spelleffects";

// What a player is in themselves, for the rules that wait for it (stat_when), and what they went through a moment ago.

/** Where a blow comes from. */
export interface From { id: string; at?: { x: number; y: number } | null }

const REMEMBERED_MS = 20_000;
interface Past { attackers: Map<string, number>; taken: { at: number; amount: number }[]; byPlayers: { at: number; id: string; amount: number }[]; playerAt: number }
/** Goes with the player object: a new login starts without one. */
const past = new WeakMap<object, Past>();

function pastOf(player: any): Past {
  let found = past.get(player);
  if (!found) past.set(player, (found = { attackers: new Map(), taken: [], byPlayers: [], playerAt: 0 }));
  return found;
}

export function rememberAttacker(player: any, id: string, now: number = Date.now()): void {
  const { attackers } = pastOf(player);
  for (const [who, at] of attackers) if (now - at > ATTACKER_COUNTS_MS) attackers.delete(who);
  attackers.set(id, now);
}

export const attackersOf = (player: any, now: number = Date.now()): number =>
  [...(past.get(player)?.attackers.values() ?? [])].filter((at) => now - at <= ATTACKER_COUNTS_MS).length;

export function rememberDamage(player: any, amount: number, now: number = Date.now()): void {
  const p = pastOf(player);
  p.taken = p.taken.filter((t) => now - t.at <= REMEMBERED_MS);
  p.taken.push({ at: now, amount });
}

/** The damage a player took in the last seconds. */
export const damageTaken = (player: any, seconds: number, now: number = Date.now()): number =>
  (past.get(player)?.taken ?? []).reduce((sum, t) => (now - t.at <= seconds * 1000 ? sum + t.amount : sum), 0);

/** Health lost to another player, for the limits between players. */
export function rememberPlayerDamage(player: any, id: string, amount: number, now: number = Date.now()): void {
  const p = pastOf(player);
  p.playerAt = now;
  if (!(amount > 0)) return;
  p.byPlayers = p.byPlayers.filter((t) => now - t.at <= REMEMBERED_MS);
  p.byPlayers.push({ at: now, id, amount });
}

/** The health a player lost to one other player in the last seconds. */
export const lostTo = (player: any, id: string, seconds: number, now: number = Date.now()): number =>
  (past.get(player)?.byPlayers ?? []).reduce((sum, t) => (t.id === id && now - t.at <= seconds * 1000 ? sum + t.amount : sum), 0);

/** The players who attacked one a moment ago. */
export const attackersNear = (player: any, now: number = Date.now()): string[] =>
  [...(past.get(player)?.attackers ?? [])].filter(([id, at]) => now - at <= ATTACKER_COUNTS_MS && !id.includes(":")).map(([id]) => id);

/** Whether `id` attacked the player a moment ago. */
export const attackedBy = (player: any, id: string, now: number = Date.now()): boolean =>
  now - (past.get(player)?.attackers.get(id) ?? -Infinity) <= ATTACKER_COUNTS_MS;
/** Whether another player hurt them in the last seconds. */
export const hurtByPlayer = (player: any, seconds: number, now: number = Date.now()): boolean =>
  now - (past.get(player)?.playerAt ?? 0) <= seconds * 1000;

const D = Math.SQRT1_2;
export const FACING: Record<string, { x: number; y: number }> = {
  up: { x: 0, y: -1 }, down: { x: 0, y: 1 }, left: { x: -1, y: 0 }, right: { x: 1, y: 0 },
  upleft: { x: -D, y: -D }, upright: { x: D, y: -D }, downleft: { x: -D, y: D }, downright: { x: D, y: D },
};

/** Whether something at a point is behind somebody who faces a direction: not merely beside them. */
export function isBehind(who: { x: number; y: number }, facing: string | undefined, at: { x: number; y: number }): boolean {
  const way = FACING[facing ?? "down"] ?? FACING.down!;
  const dx = at.x - who.x, dy = at.y - who.y, far = Math.hypot(dx, dy);
  return far > 1 && (dx * way.x + dy * way.y) / far < -0.38;
}

/** Whether a minion of the player's that draws creatures stands; set by the minions. */
let guarded: (player: any) => boolean = () => false;
export const setGuarded = (fn: typeof guarded): void => { guarded = fn; };

/** Whether damage a player put off is still to come; set by aftermath.ts. */
let owing: (player: any, now: number) => boolean = () => false;
export const setOwing = (fn: typeof owing): void => { owing = fn; };

/** Whether a player stands in an area of their own, of one spell or of any; set by groundaoe.ts. */
let inOwnArea: (player: any, spell: string, now: number) => boolean = () => false;
export const setInOwnArea = (fn: typeof inOwnArea): void => { inOwnArea = fn; };

function isSo(player: any, rule: any, from: From | null, now: number): boolean {
  const slowed = () => (Number(player.slowMultiplier) || 1) < 1;
  switch (rule.when) {
    case "stunned": return isStunned(player, now);
    case "slowed": return slowed();
    case "held": return slowed() || isStunned(player, now);
    case "behind": return !!from?.at && !!player.location?.position && isBehind(player.location.position, player.location.position.direction, from.at);
    case "one_attacker": return attackersOf(player, now) === 1;
    case "attackers": return attackersOf(player, now) >= 2;
    case "guarded": return guarded(player);
    case "my_spell": return hasOf(player, String(rule.of), now);
    case "delayed": return owing(player, now);
    case "low_health": return ((Number(player.stats?.health) || 0) / Math.max(1, Number(player.stats?.total_max_health) || 1)) * 100 < (Number(rule.threshold) || 0);
    case "own_area": return inOwnArea(player, String(rule.of ?? ""), now);
    default: return false;
  }
}

/** What a player's rules that wait for a moment make of a stat now, in percent: of those that are so, the strongest. */
export function strongestWhen(rules: readonly any[], player: any, stat: string, from: From | null = null, now: number = Date.now()): number {
  let most = 0;
  for (const rule of rules) {
    const value = Number(rule.value) || 0;
    if (rule.stat === stat && Math.abs(value) > Math.abs(most) && isSo(player, rule, from, now)) most = value;
  }
  return most;
}
