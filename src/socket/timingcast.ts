// The timing bar step of an activity: a marker runs back and forth over a bar, and the player presses while it is in a zone,
// which is somewhere else every round. The server picks the zone and judges each press by when the player says they made it,
// as long as that fits when it came in. The player, the clock and the sending are handed in (receiver.ts), so it can be tested.
import type { TimingStep } from "../systems/activities/model";
import type { StepHooks } from "./stepcast";

/** What a player is told of their bar: a new round, with how the last one went, or its end. */
export interface TimingNews {
  state: "round" | "end";
  text?: string;
  round?: number;
  /** The middle of the zone and how wide it is, of a bar from 0 to 1. */
  at?: number;
  size?: number;
  /** How long the marker takes from one end to the other, and how long the round lasts (ms). */
  cross?: number;
  ms?: number;
  hits?: number;
  need?: number;
  /** How many more misses are allowed. */
  left?: number;
  last?: "hit" | "miss" | null;
  ok?: boolean;
}

interface Press { ms: number; since: number }
interface Bar { castId: number; from: string; hooks: StepHooks; round: number; now: () => number; shown: number; press(press: Press): void; over(): void }
const bars = new Map<string, Bar>();

/** Where the marker is (0 to 1) `ms` after a round was shown. It starts at the left end. */
export function markerAt(ms: number, cross: number): number {
  const way = (ms / cross) % 2;
  return way <= 1 ? way : 2 - way;
}

const spot = (player: any) => `${player?.location?.map} ${Number(player?.location?.position?.x)} ${Number(player?.location?.position?.y)}`;

/** Plays a timing bar of a player in the cast `castId`. Null: it was broken off, by whatever `checkBars` finds. */
export async function playTiming(hooks: StepHooks, { player, step, castId }: { player: any; step: TimingStep; castId: number }): Promise<"done" | "failed" | null> {
  const id = String(player.id), half = step.zone / 200, lag = hooks.lag(), now = hooks.now ?? Date.now;
  let end!: () => void;
  const over = new Promise<"over">((resolve) => { end = () => resolve("over"); });
  const bar: Bar = { castId, from: spot(player), hooks, round: 0, now, shown: 0, press: () => {}, over: end };
  bars.set(id, bar);
  let hits = 0, misses = 0, last: "hit" | "miss" | null = null, ok = false;
  try {
    while (hits < step.hits && misses <= step.misses) {
      const at = half + Math.random() * (1 - 2 * half);
      const pressed = new Promise<Press>((resolve) => { bar.press = resolve; });
      Object.assign(bar, { round: bar.round + 1, shown: now() });
      hooks.timing(player, { state: "round", text: step.text, round: bar.round, at, size: 2 * half, cross: step.cross, ms: step.round, hits, need: step.hits, left: step.misses - misses, last });
      // a press made at the very end may still be on its way
      const press = await Promise.race([over, pressed, hooks.wait(step.round + lag).then(() => null)]);
      if (press === "over" || broken(id, bar)) return null;
      const fits = press && press.ms >= 0 && press.ms <= Math.min(step.round, press.since) && press.since - press.ms <= lag;
      last = fits && Math.abs(markerAt(press.ms, step.cross) - at) <= half + 1e-9 ? "hit" : "miss";
      if (last === "hit") hits++;
      else misses++;
    }
    ok = hits >= step.hits;
    return ok ? "done" : "failed";
  } finally {
    if (bars.get(id) === bar) bars.delete(id);
    hooks.timing(player, { state: "end", ok, last });
  }
}

/** The player pressed, `ms` after the round was shown to them. */
export function pressBar(playerId: string, data: unknown): void {
  const bar = bars.get(String(playerId)), { round, ms } = (data ?? {}) as { round?: unknown; ms?: unknown };
  if (!bar || round !== bar.round) return;
  bar.press({ ms: typeof ms === "number" ? ms : NaN, since: bar.now() - bar.shown });
}

/** Ends a player's bar: they left, or their cast was broken. */
export function forgetBar(playerId: string): void {
  bars.get(String(playerId))?.over();
}

/** Whether a player no longer does what their bar was for. */
function broken(id: string, { hooks, castId, from }: Bar): boolean {
  const player = hooks.live(id);
  return !player?.casting || player.castId !== castId || player.isDead || player.isGhost || spot(player) !== from || hooks.stunned(player);
}

/** Ends the bars that were left. Asked many times a second. */
export function checkBars(): void {
  for (const [id, bar] of [...bars]) if (broken(id, bar)) bar.over();
}
