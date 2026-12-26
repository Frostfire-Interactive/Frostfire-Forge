// What a player did with each of their spells so far: how often in a row at the same target, and how long they walked since.

interface Past { targetId: string; row: number; walkedMs: number }

const past = new Map<string, Map<string, Past>>();
const walkedMs = new Map<string, number>();

/** Notes a cast. `targetId`: a player's id, or "c:" and a creature's; "" for a cast at nobody. */
export function noteCast(playerId: string, spell: string, targetId = ""): void {
  let spells = past.get(playerId);
  if (!spells) past.set(playerId, (spells = new Map()));
  const row = targetId === "" ? 0 : inARow(playerId, spell, targetId) + 1;
  spells.set(spell.toLowerCase(), { targetId, row, walkedMs: walkedMs.get(playerId) ?? 0 });
}

/** How many casts of the spell in a row went at this target, the last ones. */
export function inARow(playerId: string, spell: string, targetId: string | undefined): number {
  const last = past.get(playerId)?.get(spell.toLowerCase());
  return last && targetId && last.targetId === targetId ? last.row : 0;
}

/** How many whole seconds the player walked since their last cast of the spell. */
export const walkedSince = (playerId: string, spell: string): number =>
  Math.floor(((walkedMs.get(playerId) ?? 0) - (past.get(playerId)?.get(spell.toLowerCase())?.walkedMs ?? 0)) / 1000);

export function noteWalk(playerIds: Iterable<string>, ms: number): void {
  for (const id of playerIds) walkedMs.set(id, (walkedMs.get(id) ?? 0) + ms);
}

export function forgetCasts(playerId: string): void {
  past.delete(playerId);
  walkedMs.delete(playerId);
}
