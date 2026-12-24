// The time of day the game shows: the real one (the weather's place, or this computer's), moved on or back by /time.
// Only the hour of the day moves. Whatever measures time (cooldowns, daily resets, how long something lasts) goes by the
// real clock and never notices.
import { clockOffsetSeconds as realOffsetSeconds, utcOffsetSeconds } from "./weatherapi";

const DAY = 86_400;

/** How far /time has moved the clock, in seconds: 0 while it shows the real time. */
let shift = 0;

export const clockShift = (): number => shift;

export function setClockShift(seconds: unknown): void {
  const value = Number(seconds);
  shift = Number.isFinite(value) ? Math.round(value) % DAY : 0;
}

/** How far the game's clock is ahead of UTC, in seconds. */
export const clockOffsetSeconds = (now = new Date()): number => realOffsetSeconds(now) + shift;

/** The same as clients are told it: null leaves each on its own local time, as long as no place and no /time says another. */
export const shownOffsetSeconds = (now = new Date()): number | null => (shift === 0 ? utcOffsetSeconds() : clockOffsetSeconds(now));

/** The time of day now, in seconds since midnight. */
export const timeOfDay = (now = new Date()): number => (((Math.floor(now.getTime() / 1000) + clockOffsetSeconds(now)) % DAY) + DAY) % DAY;

/** Moves the clock the short way round to a time of day (seconds since midnight). It runs on from there. */
export function setTimeOfDay(seconds: number, now = new Date()): void {
  const real = timeOfDay(now) - shift;
  const ahead = (((seconds - real) % DAY) + DAY) % DAY;
  shift = ahead > DAY / 2 ? ahead - DAY : ahead;
}

/** "21:30", "9pm", "9:30 pm", "21", "day" (noon) or "night" (midnight), as seconds since midnight. Null when it is none of them. */
export function parseTimeOfDay(words: string): number | null {
  const text = words.trim().toLowerCase();
  if (text === "day") return DAY / 2;
  if (text === "night") return 0;
  const match = /^(\d{1,2})(?::(\d{2}))?\s*(am|pm)?$/.exec(text);
  if (!match) return null;
  let hour = Number(match[1]);
  const minute = Number(match[2] ?? 0), half = match[3];
  if (minute > 59 || (half ? hour < 1 || hour > 12 : hour > 23)) return null;
  if (half) hour = (hour % 12) + (half === "pm" ? 12 : 0);
  return hour * 3600 + minute * 60;
}

/** As the clients' clock writes it: "9:30 PM". */
export function writtenTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60), hour = Math.floor(minutes / 60);
  return `${hour % 12 || 12}:${String(minutes % 60).padStart(2, "0")} ${hour < 12 ? "AM" : "PM"}`;
}
