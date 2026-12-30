// How the server is doing, for the control panel's Server insights card: the errors and warnings it wrote to its log, and
// how late its event loop runs. All of it is of this process, and starts again when it does.
import { monitorEventLoopDelay } from "node:perf_hooks";

export type ProblemLevel = "error" | "warn";
/** An error or warning, told once however often it came. Times are in ms since the epoch. */
export interface Problem { level: ProblemLevel; message: string; count: number; first: number; last: number }

/** How many different ones are kept: past that, the one not seen for longest goes. */
export const PROBLEMS_KEPT = 100;
/** Longest message kept: the log file has all of it. */
const MESSAGE_MAX = 1000;

const problems = new Map<string, Problem>();
let totals: Record<ProblemLevel, number> = { error: 0, warn: 0 };

/** Without what a panel should not show: addresses, and anything that reads like a key. */
const withoutSecrets = (message: string): string => message
  .replace(/\b(password|passphrase|secret|token|auth_?key|api_?key)(["']?\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;&}]+)/gi, "$1$2[hidden]")
  .replace(/[\w.+-]+@[\w-]+\.[\w.-]+/g, "[email]")
  .replace(/\b(?:\d{1,3}\.){3}\d{1,3}\b/g, "[address]")
  .replace(/\b(?=[\w-]*\d)[\w-]{40,}\b/g, "[hidden]");

function keep(level: ProblemLevel, message: string, now: number): void {
  const whole = withoutSecrets(message.trim());
  const text = whole.length > MESSAGE_MAX ? `${whole.slice(0, MESSAGE_MAX - 3)}...` : whole;
  // The same trouble with another id, time or amount in it is the same one.
  const key = `${level}:${text.replace(/\d+/g, "#")}`;
  const held = problems.get(key);
  problems.delete(key);
  problems.set(key, { level, message: text, count: (held?.count ?? 0) + 1, first: held?.first ?? now, last: now });
  totals[level]++;
  if (problems.size > PROBLEMS_KEPT) problems.delete(problems.keys().next().value!);
}

const CHANNEL = "server-problems";
let channel: BroadcastChannel | null = null;

/** Notes what is being written to the log. A worker thread hands it to the main one, which has the panel. */
export function noteProblem(level: ProblemLevel, message: string, now = Date.now()): void {
  if (Bun.isMainThread) return keep(level, message, now);
  channel ??= new BroadcastChannel(CHANNEL);
  channel.postMessage({ level, message, now });
}

/** The errors and warnings, the one that came last first, and how many there were in all. */
export function problemsNow(): { errors: number; warnings: number; problems: Problem[] } {
  return { errors: totals.error, warnings: totals.warn, problems: [...problems.values()].reverse().map((problem) => ({ ...problem })) };
}

// ---------------------------------------------------------------- event loop

/** How late the event loop ran on average, and the longest it was held up at once, both in ms (monitorEventLoopDelay). */
export interface LoopLoad { delayMs: number | null; stallMs: number | null }

/** How often the delay is looked at: what a timer is late by, beyond this, the loop was held up. */
const DELAY_EVERY_MS = 10;
/** A stretch shorter than this says little: the one before it is told instead. */
const SHORTEST_MS = 1000;

let delay: ReturnType<typeof monitorEventLoopDelay> | null = null;
/** When the stretch being measured began. */
let mark: number | null = null;
let before: LoopLoad = { delayMs: null, stallMs: null };

/** A figure of the histogram (nanoseconds between two looks) as what it was late by, in ms. */
const lateBy = (nanoseconds: number): number | null => {
  const late = Number(nanoseconds) / 1e6 - DELAY_EVERY_MS;
  return Number.isFinite(late) ? Math.max(0, late) : null;
};

/** Starts measuring the event loop. Called when the server is up: what loading holds up while nobody can play says nothing of the game. */
export function watchLoop(): void {
  if (delay) return;
  delay = monitorEventLoopDelay({ resolution: DELAY_EVERY_MS });
  delay.enable();
  mark = performance.now();
}

/** Starts hearing of the worker threads' problems. */
export function watchServer(): void {
  if (channel) return;
  channel = new BroadcastChannel(CHANNEL);
  channel.onmessage = ({ data }: MessageEvent) => keep(data.level === "error" ? "error" : "warn", String(data.message), Number(data.now) || Date.now());
  // Never what keeps the process alive.
  (channel as unknown as { unref?: () => void }).unref?.();
}

/** How late the event loop has run since the last reading. */
export function loopLoad(): LoopLoad {
  if (!delay || mark === null || performance.now() - mark < SHORTEST_MS) return before;
  const mean = lateBy(delay.mean), longest = lateBy(delay.max);
  return { delayMs: mean === null ? null : Math.round(mean * 10) / 10, stallMs: longest === null ? null : Math.round(longest) };
}

/** Takes a reading: how late it has run since the one before, and starts the next stretch. */
export function readLoop(): LoopLoad {
  before = loopLoad();
  if (delay && mark !== null && performance.now() - mark >= SHORTEST_MS) {
    mark = performance.now();
    delay.reset();
  }
  return before;
}

/** Forgets every problem: a clean slate for the tests. */
export function forgetProblems(): void {
  problems.clear();
  totals = { error: 0, warn: 0 };
}
