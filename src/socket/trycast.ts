// A player's try at something they can use: which activity is meant, what stands in the way, its steps, and the one write
// once they are through. What they use is the caller's: a tile (tilecast.ts), a dead creature or nothing at all
// (bodycast.ts). The player, the clock and the sending are handed in (receiver.ts), so it can be tested.
import log from "../modules/logger";
import { messagesOf, plan, settle, stillAllowed, write, type Attempt, type Written } from "../systems/activities/attempt";
import { BLANK, fill, startsStill, type Activity, type TextKey } from "../systems/activities/model";
import { choose, type Offer } from "../systems/activities/tiles";
import { Refused } from "../systems/professions";
import { hasRoomForAll } from "../systems/vendors";
import { castingLine, dropLine, type Caught, type LineHooks } from "./linecast";
import { playSteps } from "./stepcast";

/** What can be meant, and what a pick is sent back with: the tile ({ x, y }) or the body ({ creature }). */
export type TryChoices = Record<string, unknown> & { options: { id: number; name: string }[] };

export interface TryHooks extends LineHooks {
  inCombat(player: any): boolean;
  /** More than one activity is meant: the player picks. */
  ask(player: any, choices: TryChoices): void;
  /** How an item looks, held up at the end of a line. */
  look(item: string): Promise<Caught>;
  /** A try was written: what follows for the player, whether it failed or not. */
  written(player: any, attempt: Attempt, written: Written | null, messages: string[]): Promise<void>;
}

/** What is used. */
export interface Target {
  x: number;
  y: number;
  /** The map it is on. */
  map: unknown;
  offers: Offer[];
  /** Whether it counts how far the player is. */
  reach: boolean;
  /** False: it is no thing to face, only where the player began, and its steps turn them nowhere. */
  faces?: false;
  /** What a choice between its activities says of it. */
  choice: Record<string, unknown>;
  /** What else stands in the way there: asked before the steps and after them. */
  bars?(activity: Activity): TextKey | null;
  /** Before the steps, once the player may: why they may not after all, or null. `end` follows, whatever comes of it. */
  begin?(attempt: Attempt): Promise<TextKey | null>;
  end?(attempt: Attempt): void;
  /** Around the write of a try that did not fail: what was written (null: it was written before), or why nothing was. */
  write?(attempt: Attempt, write: () => Promise<Written>): Promise<Written | null | TextKey>;
}

/** Whether a player may begin a try: in another cast nothing happens, and nothing is said; a line that is out can be cast anew. */
export const free = (who: any): boolean => !!who?.location?.position && (!who.casting || castingLine(who));

const distance = (player: any, x: number, y: number) => Math.hypot(x - Number(player.location.position.x), y - Number(player.location.position.y));

/** Why a player as they are now can't do it there, or null. */
function hindered(hooks: TryHooks, player: any, activity: Activity, target: Target, starting: boolean): TextKey | null {
  if (player.isDead || player.isGhost) return "dead";
  if (hooks.stunned(player)) return "stunned";
  if (activity.peace && hooks.inCombat(player)) return "combat";
  if (target.reach && distance(player, target.x, target.y) > activity.reach) return "far";
  return starting && player.moving && startsStill(activity) ? "moving" : target.bars?.(activity) ?? null;
}

/** The players whose try is between its press and its steps: a second press meanwhile is the same press. */
const starting = new Set<string>();

/** A try of a player at `target`. `wanted`: the activity they picked, when they were asked. */
export async function castAt(hooks: TryHooks, player: any, target: Target, wanted: unknown): Promise<void> {
  const id = String(player.id);
  if (starting.has(id) || !free(hooks.live(id))) return;
  starting.add(id);
  // the steps mark them casting; a line that is out may be cast again, so they are let go then and not at the end
  const begun = () => starting.delete(id);
  try {
    await tryAt(hooks, player, target, wanted, begun);
  } finally {
    begun();
  }
}

async function tryAt(hooks: TryHooks, player: any, target: Target, wanted: unknown, begun: () => void): Promise<void> {
  const { offers, map } = target, id = String(player.id), now = hooks.live(id);
  let offer: Offer | undefined;
  if (wanted !== undefined) offer = offers.find((one) => one.activity.id === wanted);
  else if (offers.length) {
    const meant = await choose(now, offers);
    if ("ask" in meant) return hooks.ask(now, { ...target.choice, options: meant.ask.map(({ activity }) => ({ id: activity.id, name: activity.name })) });
    offer = meant.offer;
  }
  if (!offer) return hooks.say(now, fill(BLANK.texts.gone, { verb: BLANK.verb }));
  const { activity, rule } = offer, { verb, texts } = activity;
  const say = (key: TextKey) => hooks.say(now, fill(texts[key], { verb }));
  const why = hindered(hooks, now, activity, target, true);
  if (why) return say(why);
  if (!rule || (activity.tool !== "none" && !rule.tools.length)) return say("unready");
  const { attempt, refused } = await plan(now, activity, rule);
  if (refused) return hooks.say(now, refused);
  if (!(await hasRoomForAll(now.username, attempt.gives))) return say("full");

  // the checks were awaited: a cast that began meanwhile, or another map, wins
  const ready = () => {
    const before = hooks.live(id);
    return free(before) && before.location.map === map && !hindered(hooks, before, activity, target, true) ? before : null;
  };
  if (!ready()) return;
  try {
    const stopped = await target.begin?.(attempt);
    if (stopped) return say(stopped);
    const before = ready();
    if (!before) return;
    if (castingLine(before)) dropLine(id, 0).catch(() => {});
    const line = { hooks, activity, tool: attempt.tool, missed: () => settle(attempt) };
    const steps = playSteps(hooks, before, activity.steps, target, "gatherCastId", line);
    begun();
    const played = await steps;
    if (!played) return;
    if (played.failed) Object.assign(attempt, { failed: true, gives: [] });

    const caught = await land(hooks, played.player, attempt, target, !!played.end);
    await played.end?.(caught);
  } finally {
    target.end?.(attempt);
  }
}

/** Writes a try whose steps are done, and tells the player. Answers what is held up on the line, if anything came of it. */
async function land(hooks: TryHooks, player: any, attempt: Attempt, target: Target, lined: boolean): Promise<Caught | null> {
  const { activity: { texts, verb }, activity, gives } = attempt;
  const say = (...keys: TextKey[]) => void hooks.say(player, keys.map((key) => fill(texts[key], { verb })).join(" "));
  // a line has its own say in how far one may go from it
  const hasLine = activity.steps.some((step) => step.kind === "line");
  const why = hasLine ? null : hindered(hooks, player, activity, target, false);
  if (why) return say(why), null;
  let written: Written | null;
  try {
    const refused = await stillAllowed(player, attempt);
    if (refused) return hooks.say(player, refused), null;
    if (!(await hasRoomForAll(player.username, gives))) return say(...(lined ? ["full", "missed"] as const : ["full"] as const)), null;
    const kept = () => write(player, attempt, gives);
    const outcome = target.write && !attempt.failed ? await target.write(attempt, kept) : await kept();
    if (typeof outcome === "string") return say(outcome), null;
    written = outcome;
  } catch (error) {
    if (error instanceof Refused) return hooks.say(player, error.message), null;
    log.error(`[Activities] ${activity.name} of ${player.username} could not be written: ${error}`);
    return say("failed"), null;
  }
  // it is written, whatever telling them of it does
  hooks.written(player, attempt, written, messagesOf(attempt, written)).catch((error) => log.error(`[Activities] ${player.username} was not told of a try: ${error}`));
  return gives[0] ? hooks.look(gives[0].item) : null;
}
