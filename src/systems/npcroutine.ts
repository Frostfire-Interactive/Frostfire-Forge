// The day and the night of an NPC with a routine: by day it is on its day path, at the night hour it finishes the round it
// is on, walks home and spends the night there, and at the day hour it comes back out. All of it follows from the clock,
// so the server and every client work it out alike and nothing is sent. The client has the same file (npcroutine.ts).

export interface RoutineHours {
  /** The hour (0 to 24) NPCs begin their day, and the one they begin their night. Both the same: always day. */
  day: number;
  night: number;
  /** Each NPC begins up to this many minutes later than the hour, always as much. */
  spread: number;
  /** The place's clock ahead of UTC, in seconds. */
  utcOffset: number;
}
/** What a round of the day path and of the night path takes, and the way between them, in ms. 0 for a path of one point: it stands. */
export interface RoutineTimes { day: number; night: number; way: number }
/**
 * Which path an NPC is on and how far into it (ms): its day path, the way home, its night path or the way back out.
 * `resting`: it stands where its day or its night is spent, for a while.
 */
export interface RoutineSpot { part: "day" | "home" | "night" | "out"; progress: number; resting: boolean }

const DAY_MS = 86_400_000, HOUR_MS = 3_600_000;

export const keepsRoutine = (hours: RoutineHours | null | undefined): hours is RoutineHours =>
  !!hours && Number.isFinite(hours.day) && Number.isFinite(hours.night) && (hours.day - hours.night) % 24 !== 0;

/** How much later than the hour an NPC begins, in ms: ids one after another are spread evenly. */
export const spreadOf = (id: number, minutes: number): number => ((Math.imul(id, 0x9e3779b1) >>> 0) / 2 ** 32) * Math.max(0, minutes) * 60_000;

/** The part of the routine under way at `local` (the place's clock, ms), and the one before it. */
function windowAt(id: number, times: RoutineTimes, hours: RoutineHours, local: number) {
  const late = spreadOf(id, hours.spread);
  const last = (hour: number): number => {
    const at = hour * HOUR_MS + late;
    return Math.floor((local - at) / DAY_MS) * DAY_MS + at;
  };
  const day = last(hours.day), night = last(hours.night);
  const now: "day" | "night" = day > night ? "day" : "night", then: "day" | "night" = now === "day" ? "night" : "day";
  const from = Math.max(day, night), before = Math.min(day, night);
  // A path is walked from a fixed time after its hour, by when anybody has come from the other: the round they were on
  // done, and the way walked. So where they are never depends on the days before.
  const startedThen = before + times[now] + times.way;
  const round = times[then];
  const left = round > 0 ? startedThen + Math.ceil(Math.max(0, from - startedThen) / round) * round : Math.max(from, startedThen);
  return { now, then, from, before, next: before + DAY_MS, startedThen, left, arrived: left + times.way, starts: from + round + times.way };
}

/** Where an NPC is in its routine at `clock` (ms, UTC). */
export function routineAt(id: number, times: RoutineTimes, hours: RoutineHours, clock: number): RoutineSpot {
  const local = clock + hours.utcOffset * 1000, w = windowAt(id, times, hours, local);
  if (local < w.left) return { part: w.then, progress: Math.max(0, local - w.startedThen), resting: times[w.then] === 0 };
  if (local < w.arrived) return { part: w.now === "night" ? "home" : "out", progress: local - w.left, resting: false };
  return { part: w.now, progress: Math.max(0, local - w.starts), resting: times[w.now] === 0 || local < w.starts };
}

/**
 * The time an NPC with a routine lives by at `now`: behind the clock by the stops made for it (a talk, giving way), until
 * it has next stood still for longer than that, where the time is made up unseen. `progress` and `at` are its anchor's.
 */
export function routineClock(id: number, times: RoutineTimes, hours: RoutineHours, anchor: { progress: number; at: number }, now: number): number {
  const clock = anchor.progress + Math.max(0, now - anchor.at), late = now - clock;
  if (now < anchor.at || late <= 0) return clock;
  const offset = hours.utcOffset * 1000, local = clock + offset, since = anchor.progress + offset;
  const w = windowAt(id, times, hours, local);
  const madeUp = (stands: boolean, from: number, to: number): boolean => {
    const start = Math.max(from, since);
    return stands && start <= local && start + late < to;
  };
  return madeUp(times[w.now] === 0, w.arrived, w.next)
    || madeUp(times[w.then] === 0, w.startedThen, w.from)
    || madeUp(times[w.now] === 0, w.from - DAY_MS + times[w.then] + times.way, w.before)
    ? now : clock;
}
