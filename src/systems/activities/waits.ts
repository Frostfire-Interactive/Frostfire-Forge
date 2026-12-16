// How long a player waits before they may try an activity again, as the ending of their last try says. Kept by name, so it
// outlives a new login, and told to the region's other servers, so it holds wherever they go. A restart forgets it.
import { onPeerNews, tellPeers } from "../../cluster/peernews";
import { LIMITS } from "./model";

/** username -> activity -> when it is over */
const waits = new Map<string, Map<number, number>>();
const SWEEP_MS = 60_000;
let sweptAt = 0;

const lower = (value: unknown) => String(value ?? "").toLowerCase();

/** Forgets those that have run out, of everyone. */
function sweep(now: number): void {
  if (now - sweptAt < SWEEP_MS) return;
  sweptAt = now;
  for (const [username, own] of waits) {
    for (const [activity, until] of own) if (until <= now) own.delete(activity);
    if (!own.size) waits.delete(username);
  }
}

/** Keeps a wait. Whether there is a new one: none of no time, and none shorter than the one under way. */
function keep(username: string, activity: number, ms: number, now: number): boolean {
  if (!(ms > 0) || waitLeft(username, activity, now) >= ms) return false;
  sweep(now);
  const own = waits.get(username) ?? new Map<number, number>();
  waits.set(username, own.set(activity, now + ms));
  return true;
}

/** How long (ms) a player still waits before they may try an activity again. */
export function waitLeft(username: string, activity: number, now = Date.now()): number {
  const own = waits.get(lower(username)), until = own?.get(activity);
  if (until === undefined) return 0;
  if (until > now) return until - now;
  own!.delete(activity);
  return 0;
}

/** Starts a player's wait, here and on the region's other servers. */
export function startWait(username: string, activity: number, ms: number, now = Date.now()): void {
  const name = lower(username);
  if (keep(name, activity, ms, now)) void tellPeers("activity-wait", { username: name, activity, ms });
}

onPeerNews("activity-wait", (data) => {
  const ms = Number(data?.ms), activity = Number(data?.activity);
  if (data?.username && Number.isInteger(activity) && ms <= LIMITS.wait) keep(lower(data.username), activity, ms, Date.now());
});

const UNITS = [["second", 1000], ["minute", 60_000], ["hour", 3_600_000], ["day", 86_400_000]] as const;

/** A time as a player is told it: "45 seconds", "2 minutes". Rounded up. */
export function timeWords(ms: number): string {
  // in the next bigger unit past 90 of one
  const [unit, size] = UNITS.find(([, size], at) => Math.ceil(ms / size) <= 90 && (at < 2 || ms <= 48 * size)) ?? UNITS[3];
  const n = Math.max(1, Math.ceil(ms / size));
  return `${n} ${unit}${n === 1 ? "" : "s"}`;
}
