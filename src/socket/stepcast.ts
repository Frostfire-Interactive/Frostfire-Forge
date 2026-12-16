// The steps of an activity (systems/activities/model.ts), one after another in one cast of the player's, so that whatever
// breaks a cast breaks it. The player, the clock and the sending are handed in (receiver.ts), so it can be tested.
import type { Step } from "../systems/activities/model";
import { CATCH_HOLD_MS, LINE_IN_MS, castingLine, playLine, type Caught, type LineRun } from "./linecast";
import { playTiming, type TimingNews } from "./timingcast";

export interface StepHooks {
  /** The player as they are now, or null when they have left. */
  live(id: string): any;
  stunned(player: any): boolean;
  /** Draws the player as they are (animations.ts poseOf). */
  pose(player: any): Promise<void>;
  bar(player: any, text: string, ms: number): void;
  /** Breaks their cast, and says so to those who see it. */
  interrupt(player: any): Promise<void>;
  wait(ms: number): Promise<void>;
  /** Tells a player of their timing bar. */
  timing(player: any, news: TimingNews): void;
  /** How long (ms) a press may take to come in and still count for when it was made. */
  lag(): number;
  /** The time, where a test keeps its own. */
  now?(): number;
}

const spot = (player: any) => `${player?.location?.map} ${Number(player?.location?.position?.x)} ${Number(player?.location?.position?.y)}`;

const AROUND = ["right", "downright", "down", "downleft", "left", "upleft", "up", "upright"];
/** The way from one point to another, as players face. */
export function directionToward(fromX: number, fromY: number, toX: number, toY: number): string {
  const eighth = Math.floor((Math.atan2(toY - fromY, toX - fromX) / Math.PI) * 4 + 0.5);
  return AROUND[(eighth + 8) % 8]!;
}

/** A player whose steps are done. `failed`: one of them went wrong. `end` brings their line in, with what was caught on it. */
export interface Played { player: any; failed: boolean; end?: (caught: Caught | null) => Promise<void> }

/**
 * Plays `steps` for a player who is in no cast. `mark` is where the id of this cast is kept on them, which says what they
 * are doing; `line` is what a line step goes by. Answers the player as they are when the last step ended, out of the cast
 * unless there is an `end` to call, or null when it was broken off.
 */
export async function playSteps(hooks: StepHooks, player: any, steps: readonly Step[], target: { x: number; y: number; faces?: false }, mark: "gatherCastId" | "craftCastId", line?: LineRun): Promise<Played | null> {
  const castId = (player.castId || 0) + 1;
  const ours = new Set<any>([player]);
  let now = player;
  const release = async () => {
    const live = hooks.live(player.id);
    if (!live?.casting || live.castId !== castId) return;
    for (const held of ours.add(live)) Object.assign(held, { casting: false, interruptableSpell: false, [mark]: undefined, lineCastId: undefined, work: undefined });
    await hooks.pose(live);
  };
  for (const [at, step] of steps.entries()) {
    const { position, map } = now.location, from = spot(now), cast = step.kind !== "line", still = step.kind === "timing" || (step.kind === "cast" && step.still);
    // one who walks faces the way they go, unless they have a line out
    if (step.face && target.faces !== false && !(cast && now.moving) && (position.x !== target.x || position.y !== target.y)) position.direction = directionToward(position.x, position.y, target.x, target.y);
    Object.assign(now, {
      casting: true, castOnSelf: cast || !step.face, interruptableSpell: still, castingSpellId: undefined, castId,
      [mark]: castId, lineCastId: cast ? undefined : castId, mounted: false, work: { castId, animation: step.animation },
    });
    await hooks.pose(now);
    let failed = false;
    if (step.kind === "timing") {
      // what broke it is looked at below, as for a bar that went on to its end
      failed = (await playTiming(hooks, { player: now, step, castId })) !== "done";
    } else if (step.kind === "cast") {
      hooks.bar(now, step.text, step.ms);
      await hooks.wait(step.ms);
    } else {
      if (!line) return release().then(() => null);
      const outcome = await playLine(line, { player: now, step, castId, target, release });
      if (!outcome) return null;
      failed = outcome === "failed";
    }

    const after = hooks.live(player.id);
    // left, or their cast was broken by something else (a step, damage, another cast)
    if (!after || after.castId !== castId || !after.casting) return null;
    if ((still ? spot(after) !== from : after.location?.map !== map) || after.isDead || after.isGhost || hooks.stunned(after)) {
      await hooks.interrupt(after);
      return null;
    }
    now = after;
    ours.add(after);
    if (cast || !line) {
      if (!failed) continue;
      await release();
      return { player: now, failed: true };
    }
    if (failed || at === steps.length - 1) {
      const end = async (caught: Caught | null) => {
        // they may have cast again while it was written
        if (!castingLine(hooks.live(player.id)) || hooks.live(player.id).castId !== castId) return;
        line.hooks.show(now, caught ? { state: "catch", ...caught } : { state: "end" });
        await hooks.wait(caught ? CATCH_HOLD_MS : LINE_IN_MS);
        await release();
      };
      return { player: now, failed, end };
    }
    line.hooks.show(now, { state: "end" });
  }
  await release();
  return { player: now, failed: false };
}
