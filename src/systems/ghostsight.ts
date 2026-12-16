// What a ghost is shown: only the players and creatures near its body (game setting ghostSightRadius), so a released
// spirit cannot run ahead to scout. Kept on the server: what is never sent cannot be shown by a changed client.

import { setting } from "./gamesettings/store";

/** The circle a ghost sees inside, as a centre and its radius squared; r2 below 0 sees nothing (the body is on another map). */
export type Sight = { x: number; y: number; r2: number };

const mapName = (name: unknown): string => String(name ?? "").replace(/\.json$/, "");

/** The ghost's sight, or null when nothing is held back (not a ghost, no body known, or the setting is 0). */
export function ghostSight(viewer: any): Sight | null {
  if (!viewer?.isGhost) return null;
  const radius = setting("ghostSightRadius");
  if (!(radius > 0)) return null;
  const corpse = viewer.corpse;
  if (!corpse || typeof corpse.x !== "number" || typeof corpse.y !== "number") return null;
  if (mapName(corpse.map) !== mapName(viewer.location?.map)) return { x: 0, y: 0, r2: -1 };
  return { x: corpse.x, y: corpse.y, r2: radius * radius };
}

export function inSight(sight: Sight | null | undefined, x: number, y: number): boolean {
  if (!sight) return true;
  const dx = x - sight.x;
  const dy = y - sight.y;
  return dx * dx + dy * dy <= sight.r2;
}
