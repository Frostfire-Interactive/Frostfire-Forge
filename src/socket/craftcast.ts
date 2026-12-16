// Making something at a station, or anywhere: each craft plays the steps of its recipe's activity (stepcast.ts), one of them
// as long as the recipe takes, and a count is made one craft after another, each in a transaction of its own. Moving, dying, a stun, leaving reach or asking to stop ends it;
// what was made by then is kept. The player, the clock and the sending are handed in (receiver.ts), so it can be tested.
import { fill, type Activity } from "../systems/activities/model";
import { CRAFT_COUNT_MAX, cannotCraft, craft, craftActivity, craftSteps, recipeById, type CraftAnswer } from "../systems/crafting";
import { startWait } from "../systems/activities/waits";
import { playSteps, type StepHooks } from "./stepcast";

type Made = Extract<CraftAnswer, { ok: true }>;

export interface CraftProgress {
  recipeId: number;
  /** How many of the count are made. */
  done: number;
  count: number;
  /** How long one craft takes. */
  ms: number;
  /** False once it has ended, whatever ended it. */
  active: boolean;
}

export interface CraftHooks extends StepHooks {
  /** Why they cannot craft at `station` where they are now (reach, dead, trading, combat), in the words of the activity, or null. */
  refused(player: any, station: string, activity: Activity): Promise<string | null>;
  /** Where the station they are at stands, for steps that turn to it. */
  at?(player: any, station: string): Promise<{ x: number; y: number } | null>;
  progress(player: any, progress: CraftProgress): void;
  result(player: any, result: { ok: boolean; message: string }): void;
  /** Something was made: their bags, skill and recipes are sent again. */
  made(player: any, answer: Made, station: string): Promise<void>;
}

// Who is making something now, by player id. Taking a player out stops theirs before its next craft.
const running = new Map<string, symbol>();

/** Whether a player is in the cast of a craft now. */
export const castingCraft = (player: any): boolean => !!player?.casting && player.craftCastId !== undefined && player.craftCastId === player.castId;

/** Ends what a player is making after the craft under way; break their cast as well to end that too. */
export function stopCraft(playerId: string): void {
  running.delete(playerId);
}

/** What a player is told of a craft. */
const madeOf = ({ made, item }: Made, recipe: string, { success, verb }: Activity) => fill(success.message, { verb, recipe, item: `${made} ${item}` });

const spot = (player: any) => `${player?.location?.map} ${Number(player?.location?.position?.x)} ${Number(player?.location?.position?.y)}`;

export async function castCraft(hooks: CraftHooks, player: any, recipeId: unknown, count: unknown, station: string): Promise<void> {
  const id = String(player.id);
  if (running.has(id) || player.casting) return;
  const run = Symbol(id);
  running.set(id, run);
  try {
    await make(hooks, player, recipeId, count, station, () => running.get(id) === run);
  } finally {
    if (running.get(id) === run) running.delete(id);
  }
}

async function make(hooks: CraftHooks, player: any, recipeId: unknown, count: unknown, station: string, wanted: () => boolean): Promise<void> {
  const refuse = (message: string) => hooks.result(player, { ok: false, message });
  const times = Number(count);
  if (!Number.isInteger(times) || times < 1 || times > CRAFT_COUNT_MAX) return refuse("That is not an amount.");
  const activity = await craftActivity((await recipeById(recipeId)) ?? { activity_id: null });
  const tooFar = await hooks.refused(player, station, activity);
  if (tooFar) return refuse(tooFar);
  const ready = await cannotCraft(player.username, recipeId, station);
  if (!ready.ok) return refuse(ready.message);
  const { recipe } = ready, steps = craftSteps(activity, recipe), ms = steps.reduce((all, step) => all + (step.kind === "cast" ? step.ms : 0), 0);

  // the wait before the next one begins once for a count, whatever ended it
  const wait = ({ wait: ms }: { wait: number }) => startWait(player.username, activity.id, ms);
  const finish = async (who: any, amount: number): Promise<boolean> => {
    const answer = await craft(who.username, recipe.id, amount, station, undefined, activity);
    hooks.result(who, { ok: answer.ok, message: answer.ok ? madeOf(answer, recipe.name, activity) : answer.message });
    if (answer.ok) await hooks.made(who, answer, station);
    return answer.ok;
  };
  if (steps.length === 0) {
    if (await finish(player, times)) wait(activity.success);
    return;
  }

  const from = spot(player), still = steps.some((step) => step.kind === "timing" || step.still);
  let done = 0;
  const tell = (who: any, active: boolean) => hooks.progress(who, { recipeId: recipe.id, done, count: times, ms, active });
  while (done < times && wanted()) {
    const before = hooks.live(player.id);
    // they left, began something else or moved on since the last one
    if (!before || before.casting || (still && spot(before) !== from)) break;
    if (done > 0) {
      const may = await cannotCraft(before.username, recipe.id, station);
      const cannot = (await hooks.refused(before, station, activity)) ?? (may.ok ? null : may.message);
      if (cannot) {
        hooks.result(before, { ok: false, message: cannot });
        break;
      }
    }
    tell(before, true);
    const target = (await hooks.at?.(before, station)) ?? before.location.position;
    const played = await playSteps(hooks, before, steps, target, "craftCastId");
    if (!played) break;
    const after = played.player, gone = await hooks.refused(after, station, activity);
    if (gone) {
      hooks.result(after, { ok: false, message: gone });
      break;
    }
    if (played.failed) {
      hooks.result(after, { ok: false, message: fill(activity.failure.message || activity.texts.failed, { verb: activity.verb, recipe: recipe.name }) });
      wait(activity.failure);
      break;
    }
    if (!(await finish(after, 1))) break;
    done += 1;
  }
  if (done) wait(activity.success);
  const last = hooks.live(player.id);
  if (last) tell(last, false);
}
