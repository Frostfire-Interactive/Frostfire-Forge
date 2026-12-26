import { modifierFactor } from "./modifiers";

/** How small and how large /zoom draws an admin, as a multiple of the usual size. Looks only: reach and collision stay. */
export const MIN_BODY_SIZE = 0.1;
export const MAX_BODY_SIZE = 3;

/** The size a player is drawn at, or undefined for the usual one (packets then leave it out). */
export function bodySizeOf(value: unknown): number | undefined {
  const size = Number(value);
  if (!Number.isFinite(size) || size <= 0 || size === 1) return undefined;
  return Math.min(MAX_BODY_SIZE, Math.max(MIN_BODY_SIZE, size));
}

/** The size a player is drawn at now: their own, and what spells make of it. */
export const shownSize = (player: any): number | undefined => (player?.remote ? player.bodySize : bodySizeOf((Number(player?.bodySize) || 1) * modifierFactor(player, "body_size")));
