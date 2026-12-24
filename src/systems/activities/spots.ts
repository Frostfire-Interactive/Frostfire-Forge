// The spots on tiles a player has used up: bare to them for a while, and no one else. Kept by name, so they outlive a new
// login, and told to the region's other servers, so they hold wherever the player goes. A restart forgets them.
import { onPeerNews, tellPeers } from "../../cluster/peernews";
import { LIMITS } from "./model";

interface Spot { activity: number; map: string; x: number; y: number; around: number; until: number }

const spots = new Map<string, Spot[]>();
const SWEEP_MS = 60_000;
let sweptAt = 0;

const lower = (value: unknown) => String(value ?? "").toLowerCase();
/** A map by its name alone: it is told with and without its ending. */
const mapName = (map: unknown) => lower(map).replace(/\.json$/, "");

function keep(username: string, spot: Spot, now: number): void {
  if (now - sweptAt >= SWEEP_MS) {
    sweptAt = now;
    for (const [name, own] of spots) {
      const left = own.filter(({ until }) => until > now);
      if (left.length) spots.set(name, left);
      else spots.delete(name);
    }
  }
  const own = spots.get(username);
  if (own) own.push(spot);
  else spots.set(username, [spot]);
}

/** Whether a player has used up what is at a point for an activity. */
export function isBare(username: string, activity: number, map: unknown, x: number, y: number, now = Date.now()): boolean {
  const name = mapName(map);
  return !!spots.get(lower(username))?.some((spot) => spot.until > now && spot.activity === activity && spot.map === name && Math.hypot(spot.x - x, spot.y - y) <= spot.around);
}

/** Uses up a spot for a player, and what is `around` it (px), for `rests` ms: here and on the region's other servers. */
export function useUp(username: string, activity: number, map: unknown, x: number, y: number, { rests, around }: { rests: number; around: number }, now = Date.now()): void {
  if (!(rests > 0)) return;
  const name = lower(username), at = mapName(map);
  keep(name, { activity, map: at, x, y, around, until: now + rests }, now);
  void tellPeers("activity-spot", { username: name, activity, map: at, x, y, rests, around });
}

onPeerNews("activity-spot", (data) => {
  const [activity, x, y, rests, around] = [data?.activity, data?.x, data?.y, data?.rests, data?.around].map(Number) as [number, number, number, number, number];
  if (!data?.username || !data.map || !Number.isInteger(activity) || !Number.isFinite(x) || !Number.isFinite(y)) return;
  if (!(rests > 0 && rests <= LIMITS.rests) || !(around >= 0 && around <= LIMITS.around)) return;
  const now = Date.now();
  keep(lower(data.username), { activity, map: mapName(data.map), x, y, around, until: now + rests }, now);
});
