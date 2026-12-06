// How a "random" world's weather turns from one stretch's weather to the next (systems/weathercycle.ts) instead of
// jumping: before rain or snow the clouds build, the wind picks up and the light dims a little; the rain or snow starts
// light and builds; near the end it tapers off; afterwards the sky clears slowly. Worked out from the time alone, in
// steps of STEP_MS, so every node holding part of the world shows the same weather at the same moment.

/** How often the weather moves on during a turn. */
export const STEP_MS = 30_000;
/** The longest a turn takes, at each end of a stretch. */
export const TURN_MAX_MS = 5 * 60_000;

/** The weathers that rain or snow. */
const WET = new Set(["rainy", "thunderstorm", "snowy", "tornado"]);

/** How long a turn takes for a stretch `cycle` long: a quarter of it at most, in whole steps; none for a short cycle. */
export function turnMs(cycle: number): number {
  return Math.min(TURN_MAX_MS, Math.floor(cycle / 4 / STEP_MS) * STEP_MS);
}

/** Whether a weather rains or snows. */
export function isWet(row: WeatherData | null | undefined): boolean {
  return !!row && WET.has(row.name) && (Number(row.precipitation) || 0) > 0;
}

/** How much of the sky is cloud, 0 to 100: the row's `clouds`, else a guess from its name (as the client guesses). */
export function coverOf(row: WeatherData | null | undefined): number {
  const clouds = Number(row?.clouds);
  if (row?.clouds != null && Number.isFinite(clouds)) return Math.min(100, Math.max(0, clouds));
  switch (row?.name) {
    case "partial_cloudy": return 45;
    case "cloudy": case "rainy": case "tornado": return 85;
    case "snowy": return 80;
    case "thunderstorm": case "blizzard": return 95;
    case "fog": return 60;
    case "sandstorm": return 30;
    case "darkness": return 0;
    default: return 20;
  }
}

const lerp = (a: number, b: number, p: number) => a + (b - a) * p;
const num = (v: unknown) => Number(v) || 0;
/** How far into a turn `at` is, 0 to just under 1, in whole steps. */
const progress = (at: number, start: number, length: number) =>
  Math.min(1, Math.max(0, Math.floor((at - start) / STEP_MS) * STEP_MS / length));

/**
 * The weather a "random" world shows at `at`, in the stretch from `from` to `until` that settled on `current`, between
 * `previous` (the stretch before) and `next` (the stretch after). Outside a turn it is `current` as it is.
 */
export function weatherAt(
  previous: WeatherData | null, current: WeatherData, next: WeatherData | null, at: number, from: number, until: number,
): WeatherData {
  const turn = turnMs(until - from);
  if (turn <= 0) return current;
  const out: WeatherData = { ...current };
  const wet = isWet(current);

  if (wet && previous && !isWet(previous) && at < from + turn) {
    // It starts light and builds.
    const p = progress(at, from, turn);
    out.precipitation = Math.round(num(current.precipitation) * lerp(0.15, 1, p));
    out.ambience = round2(num(current.ambience) * lerp(0.4, 1, p));
    out.wind_speed = Math.round(num(current.wind_speed) * lerp(0.7, 1, p));
  } else if (wet && next && !isWet(next) && at >= until - turn) {
    // It tapers off.
    const p = progress(at, until - turn, turn);
    out.precipitation = Math.round(num(current.precipitation) * lerp(1, 0.2, p));
    out.ambience = round2(num(current.ambience) * lerp(1, 0.4, p));
    out.wind_speed = Math.round(num(current.wind_speed) * lerp(1, 0.7, p));
  } else if (!wet && previous && isWet(previous) && at < from + turn) {
    // The sky clears slowly.
    const p = progress(at, from, turn);
    out.clouds = Math.round(lerp(Math.max(coverOf(previous), coverOf(current)), coverOf(current), p));
    out.ambience = round2(lerp(Math.max(num(current.ambience), num(previous.ambience) * 0.3), num(current.ambience), p));
    out.humidity = Math.round(lerp(num(previous.humidity), num(current.humidity), p));
  } else if (!wet && next && isWet(next) && at >= until - turn) {
    // The clouds build, the wind picks up and the light dims a little before it.
    const p = progress(at, until - turn, turn);
    out.clouds = Math.round(lerp(coverOf(current), Math.max(coverOf(current), coverOf(next)), p));
    out.ambience = round2(lerp(num(current.ambience), Math.max(num(current.ambience), num(next.ambience) * 0.4), p));
    out.humidity = Math.round(lerp(num(current.humidity), Math.max(num(current.humidity), num(next.humidity)), p));
    const wind = Math.round(lerp(num(current.wind_speed), Math.max(num(current.wind_speed), num(next.wind_speed) * 0.7), p));
    out.wind_speed = wind;
    // (a still day's wind comes from where the weather on its way blows)
    if (wind > 0 && (!current.wind_direction || current.wind_direction === "none") && next.wind_direction) out.wind_direction = next.wind_direction;
  }
  return out;
}

const round2 = (v: number) => Math.round(v * 100) / 100;
