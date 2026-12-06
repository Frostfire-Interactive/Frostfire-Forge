// Snow that settles on the ground while it snows, per world, kept by the server so it is the same for every player and
// survives a reload. The client draws it (snowcover.ts in the gateway) and moves it on between weather packets by the
// same rules. Only the level is kept here: where it lies (the map editor's Snow tab) is the client's business.

/** Below this (Fahrenheit) snow falls instead of rain, and settled snow does not melt. */
export const FREEZING = 32;
/** How long a full snowfall (precipitation 100) takes to cover the ground, and settled snow takes to melt, in seconds. */
export const COVER_SECONDS = 600, MELT_SECONDS = 300;
/** How far back a world's snow is worked out from its weather when a node first sees it (replaySnow). */
export const REPLAY_MS = 40 * 60_000;

/** How hard it is snowing, 0 to 1, in the weather as the client draws it (its look: "thunderstorm" for a tornado). */
export function snowFalling(look: string | null, data: any): number {
  const temperature = Number(data?.temperature ?? NaN);
  const snowing = look === "snowy" || ((look === "rainy" || look === "thunderstorm") && temperature < FREEZING);
  if (!snowing) return 0;
  const precipitation = Number(data?.precipitation ?? NaN);
  return Number.isFinite(precipitation) ? Math.min(1, Math.max(0, precipitation / 100)) : 0.5;
}

/** The snow on the ground (0 to 1) after `seconds` of `falling` snow at `temperature`. */
export function stepSnowCover(level: number, falling: number, temperature: unknown, seconds: number): number {
  const dt = Math.max(0, seconds);
  if (falling > 0) return Math.min(1, level + (falling * dt) / COVER_SECONDS);
  const t = Number(temperature ?? NaN);
  if (Number.isFinite(t) && t < FREEZING) return level;
  return Math.max(0, level - dt / MELT_SECONDS);
}

interface Kept { level: number; at: number; look: string | null; data: any }
const worlds = new Map<string, Kept>();

/**
 * The snow on `world` at `now`: moved on from when it was last asked by the weather it had then, after which it has
 * `look`/`data`. A world not seen before starts from `start` (its snow worked out from its weather, replaySnow), else
 * bare.
 */
export function snowOn(world: string, look: string | null, data: any, now = Date.now(), start?: () => number): number {
  let kept = worlds.get(world);
  if (!kept) kept = { level: start ? start() : 0, at: now, look, data };
  const level = stepSnowCover(kept.level, snowFalling(kept.look, kept.data), kept.data?.temperature, (now - kept.at) / 1000);
  worlds.set(world, { level, at: Math.max(now, kept.at), look, data });
  return level;
}

/** The snow after the weather `weatherAt` gives at each step from `now - REPLAY_MS` to `now`, starting bare. */
export function replaySnow(weatherAt: (at: number) => { look: string | null; data: any } | null, now: number, stepMs: number): number {
  let level = 0;
  const step = Math.max(1000, stepMs);
  for (let at = now - REPLAY_MS; at < now; at += step) {
    const w = weatherAt(at);
    level = stepSnowCover(level, snowFalling(w?.look ?? null, w?.data), w?.data?.temperature, Math.min(step, now - at) / 1000);
  }
  return level;
}

/** Forget every world's snow (tests). */
export function clearSnow(): void {
  worlds.clear();
}
