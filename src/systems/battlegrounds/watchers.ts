/** Who watches a running battle: from above, in the Live battles tab of the instance editor, or unseen on its map (socket/battlewatch.ts). */

/** The window asks for the list every few seconds and says with it which battle it shows: whoever stops asking is shown no more. */
export const WATCH_MS = 15_000;

export interface Watchers {
  of: Record<string, { battle: string; until: number }>;
  /** Who stands on the map of which battle, and whether they were hidden before they came. */
  inside: Record<string, { battle: string; hidden: boolean }>;
}
export const noWatchers = (): Watchers => ({ of: {}, inside: {} });

export const insideOf = (state: Watchers, battle: string): string[] => Object.entries(state.inside).filter(([, one]) => one.battle === battle).map(([name]) => name);
/** Someone goes onto the map of a battle to watch it. Who goes from one to another was hidden there because they watched. */
export function goInside(state: Watchers, name: string, battle: string, hidden: boolean): void {
  state.inside[name] = { battle, hidden: state.inside[name]?.hidden ?? hidden };
}
/** Someone stops. Whether they were hidden before, or null when they did not watch. */
export function comeOut(state: Watchers, name: string): { hidden: boolean } | null {
  const one = state.inside[name];
  delete state.inside[name];
  return one ? { hidden: one.hidden } : null;
}

/** Who watches a battle now. */
export const watchersOf = (state: Watchers, battle: string, now: number): string[] =>
  Object.entries(state.of).filter(([, one]) => one.battle === battle && one.until > now).map(([name]) => name);

/** Keeps down which battle someone watches (null for none), and forgets those who stopped. */
export function watch(state: Watchers, name: string, battle: string | null, now: number): void {
  for (const [other, one] of Object.entries(state.of)) if (one.until <= now) delete state.of[other];
  if (battle) state.of[name] = { battle, until: now + WATCH_MS };
  else delete state.of[name];
}
