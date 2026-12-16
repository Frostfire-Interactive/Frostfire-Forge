// How a player at work is drawn. A step names an animation of the character sheet: "mine" is one for standing and walking
// both, "cast_*" is a pair, cast_idle and cast_walk. The sheet is the asset server's, so what there is to pick is read there.
import { getPlayerSpriteSheetData } from "../../modules/spriteSheetManager";

/** False: standing, walking or riding. True: casting. Anything else is the animation of a step. */
export type Pose = boolean | string;

const CASTING = "cast_*";
const DIRECTIONS = new Set(["down", "up", "left", "right", "downleft", "downright", "upleft", "upright"]);

/** The animation of a player, as it is sent. */
export function playerAnimation(direction: string, walking: boolean, mounted = false, mount_type?: string, pose: Pose = false): string {
  const facing = DIRECTIONS.has(direction) ? direction : "down", action = walking ? "walk" : "idle";
  if (pose) return `player_${(pose === true ? CASTING : pose).replace("*", action)}_${facing}.png`;
  return `${mounted ? `mount_${mount_type || "unicorn"}` : "player"}_${action}_${facing}.png`;
}

/** The pose of a player now: that of their step while it is the cast they are in (socket/stepcast.ts). */
export function poseOf(player: any): Pose {
  if (!player?.casting) return false;
  if (player.remote) return player.pose ?? true;
  return player.work && player.work.castId === player.castId ? player.work.animation ?? false : true;
}

export interface AnimationChoice { value: string; label: string }

const titled = (name: string) => name.split("_").filter(Boolean).map((word) => word[0]!.toUpperCase() + word.slice(1)).join(" ");

/** What can be picked of a character sheet: every animation but those of standing, walking and riding. */
export function animationChoices(sheet: any): AnimationChoice[] {
  const names = new Set(Object.keys(sheet?.animations ?? {}));
  const values = new Set([CASTING]);
  for (const name of names) {
    if (name === "idle" || name === "walk" || name.startsWith("mount_")) continue;
    const pair = /^(.+)_(idle|walk)$/.exec(name)?.[1];
    values.add(pair && names.has(`${pair}_idle`) && names.has(`${pair}_walk`) ? `${pair}_*` : name);
  }
  return [...values].sort().map((value) => ({ value, label: titled(value.replace("*", "")) }));
}

const KEPT_MS = 5 * 60 * 1000;
let kept: { at: number; choices: AnimationChoice[] } | null = null;

/** The animations there are to pick. Only casting when the asset server cannot be asked. */
export async function characterAnimations(): Promise<AnimationChoice[]> {
  if (kept && Date.now() - kept.at < KEPT_MS) return kept.choices;
  try {
    const url = (await getPlayerSpriteSheetData("player_idle_down.png")).bodySprite?.templateUrl;
    const answer = url ? await fetch(url, { signal: AbortSignal.timeout(5000) }) : null;
    if (!answer?.ok) return animationChoices(null);
    kept = { at: Date.now(), choices: animationChoices(await answer.json()) };
    return kept.choices;
  } catch {
    return animationChoices(null);
  }
}

/** The character without anything worn, to show an animation on: where its sheets are. Nulls when the asset server has none. */
export async function characterSprites() {
  try {
    const { bodySprite, headSprite } = await getPlayerSpriteSheetData("player_idle_down.png");
    return { body: bodySprite, head: headSprite };
  } catch {
    return { body: null, head: null };
  }
}
