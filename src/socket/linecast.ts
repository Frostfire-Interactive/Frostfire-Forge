// The line step of an activity done on tiles: a line is cast, something bites, it is reeled in and landed. One not reeled in
// time is missed and the wait begins again; one held too long makes the try fail. The player, the clock and the sending are
// handed in (receiver.ts), so it can be tested. How it is drawn is the client's (core/fishing.ts).
import { fill, type Activity, type LineStep } from "../systems/activities/model";
import type { StepHooks } from "./stepcast";

/** What those who see a player are told of their line. `staff`: it hangs from a casting staff. `reel`: the shortest it takes, in ms. */
export interface LineNews {
  state: "cast" | "bite" | "reel" | "escape" | "catch" | "end";
  x?: number;
  y?: number;
  staff?: boolean;
  reel?: number;
  item?: string;
  icon?: string | null;
  quality?: string;
}
export type Caught = Pick<LineNews, "item" | "icon" | "quality">;

export interface LineHooks extends StepHooks {
  show(player: any, news: LineNews): void;
  say(player: any, text: string): void;
  /** Whether they have a tool in the hand now. */
  holds(player: any, tool: string): boolean;
}

/** A line of a try: `tool` is the one it is cast with, and `missed` settles anew what will bite. */
export interface LineRun { hooks: LineHooks; activity: Activity; tool: string | null; missed(): void }

/** How long what was caught is held up, and how long a line takes to come in (ms): the length of what the client draws. */
export const CATCH_HOLD_MS = 950, LINE_IN_MS = 700;

interface Line {
  run: LineRun;
  step: LineStep;
  castId: number;
  map: string;
  from: { x: number; y: number };
  bit: boolean;
  reeled: boolean;
  reel(): void;
  land(): void;
  over(): void;
  /** Takes them out of the cast, when it is still theirs. */
  release(): Promise<void>;
}
const lines = new Map<string, Line>();

/** Whether a player has a line out, or is bringing it in: its cast is the one they are in. */
export const castingLine = (player: any): boolean => !!player?.casting && player.lineCastId !== undefined && player.lineCastId === player.castId;

const mapOf = (player: any) => String(player?.location?.map ?? "").replaceAll(".json", "");
const inCast = (player: any, castId: number) => !!player?.casting && player.castId === castId;

/** A promise, and what settles it. */
function gate(): [Promise<true>, () => void] {
  let open!: () => void;
  return [new Promise<true>((resolve) => { open = () => resolve(true); }), open];
}

export interface Casting { player: any; step: LineStep; castId: number; target: { x: number; y: number }; release(): Promise<void> }

/** Plays a line of a player in the cast `castId`: landed, failed (held too long), or null when it was taken in or broken. */
export async function playLine(run: LineRun, { player, step, castId, target, release }: Casting): Promise<"landed" | "failed" | null> {
  const { hooks, activity } = run, id = String(player.id);
  // another cast took the place of this one as it began
  if (!inCast(hooks.live(id), castId)) return null;
  const { x, y } = player.location.position;
  const [over, end] = gate();
  const line: Line = { run, step, castId, map: mapOf(player), from: { x: Number(x), y: Number(y) }, bit: false, reeled: false, reel: () => {}, land: () => {}, over: end, release };
  lines.set(id, line);
  const until = (...first: Promise<true | "late">[]): Promise<true | "late" | "over"> => Promise.race([over.then(() => "over" as const), ...first]);
  const pause = (ms: number) => hooks.wait(ms).then(() => "late" as const);
  try {
    hooks.show(player, { state: "cast", x: target.x, y: target.y, staff: step.animation === "cast_*", reel: step.reel_from });
    for (;;) {
      if (await until(pause(step.bite_from + Math.round(Math.random() * (step.bite_to - step.bite_from)))) === "over") return null;
      const [reeled, reel] = gate(), [landed, land] = gate();
      Object.assign(line, { bit: true, reeled: false, reel, land });
      // counted from the bite, however soon it is landed
      const ready = pause(step.reel_from);
      hooks.show(player, { state: "bite" });
      const bite = await until(reeled, pause(step.react));
      if (bite === "over") return null;
      if (bite === "late") {
        line.bit = false;
        run.missed();
        hooks.say(hooks.live(id) ?? player, fill(activity.texts.missed, { verb: activity.verb }));
        hooks.show(player, { state: "escape" });
        continue;
      }
      hooks.show(player, { state: "reel" });
      const held = await until(landed, pause(step.reel_to));
      if (held === "over") return null;
      if (held === "late") return "failed";
      if ((await until(ready)) === "over" || left(id, line)) return null;
      return "landed";
    }
  } finally {
    if (lines.get(id) === line) lines.delete(id);
  }
}

/** The player began reeling in what bit. */
export function reelLine(playerId: string): void {
  const line = lines.get(String(playerId));
  if (!line?.bit || line.reeled) return;
  line.reeled = true;
  line.reel();
}

/** The player has it in: a land is a reel too. */
export function landLine(playerId: string): void {
  reelLine(playerId);
  const line = lines.get(String(playerId));
  if (line?.bit) line.land();
}

/** Ends a player's line with nobody told: they left. */
export function forgetLine(playerId: string): void {
  const id = String(playerId), line = lines.get(id);
  if (!line) return;
  lines.delete(id);
  line.over();
}

/** Takes a player's line in without a catch. They stay drawn as they are for `hold` ms, while it comes in. */
export async function dropLine(playerId: string, hold = LINE_IN_MS): Promise<void> {
  const line = lines.get(String(playerId));
  if (!line) return;
  const { hooks } = line.run;
  forgetLine(playerId);
  const player = hooks.live(playerId);
  if (player) hooks.show(player, { state: "end" });
  if (hold > 0) await hooks.wait(hold);
  await line.release();
}

/** Whether a player left their line, which takes it in: too far from where they cast it, or the tool put away. */
function left(id: string, line: Line): boolean {
  const { run: { hooks, activity, tool }, step, from } = line, player = hooks.live(id);
  if (!inCast(player, line.castId)) {
    dropLine(id, 0).catch(() => {});
    return true;
  }
  const { x, y } = player.location.position;
  const strayed = mapOf(player) !== line.map || Math.hypot(Number(x) - from.x, Number(y) - from.y) > step.walk;
  const stowed = activity.tool === "hand" && tool !== null && !hooks.holds(player, tool);
  if (!strayed && !stowed) return false;
  hooks.say(player, fill(stowed ? activity.texts.stowed : activity.texts.strayed, { verb: activity.verb, tool: tool ?? "" }));
  dropLine(id, 0).catch(() => {});
  return true;
}

/** Takes in the lines that were left. Asked many times a second. */
export function checkLines(): void {
  for (const [id, line] of [...lines]) left(id, line);
}
