import { matchIdOf } from "./battlegrounds/sides";

type Point = { x: number; y: number };

/** Whether PvP is allowed for a character standing at a position (player.isInPvPZone on the spell's map). */
export type PvpAllowed = (position: Point) => Promise<boolean>;

/** The character box the zone is asked with; player.canAttack is called with the same. */
export const PVP_BODY = { width: 24, height: 40 };

/** Whether players may fight on this realm. Who is in a battleground may there, with PvP off too (`username`: who asks). */
export function pvpEnabled(username?: unknown): boolean {
  return (username !== undefined && matchIdOf(username) !== null) || process.env.PVP?.trim().toLowerCase() !== "false";
}

export async function targetedCastRefused(harmful: boolean, caster: Point, target: Point, allowed: PvpAllowed): Promise<boolean> {
  if (!harmful) return false;
  return !(await allowed(target)) || !(await allowed(caster));
}

export async function areaCastRefusal(caster: Point, aim: Point | null, allowed: PvpAllowed): Promise<"caster" | "aim" | null> {
  if (!(await allowed(caster))) return "caster";
  if (aim && !(await allowed(aim))) return "aim";
  return null;
}

/**
 * The players a hostile pick (Tab) may land on: none with PvP off or with the caster in a no-PvP zone,
 * and never one standing in a no-PvP zone. The same rule a harmful targeted cast answers to.
 */
export async function fightablePlayers<T extends { location?: { position?: Point } }>(caster: Point, players: T[], allowed: PvpAllowed, open = pvpEnabled()): Promise<T[]> {
  if (!open || players.length === 0 || !(await allowed(caster))) return [];
  const ok = await Promise.all(players.map((p) => (p.location?.position ? allowed(p.location.position) : false)));
  return players.filter((_, i) => ok[i]);
}

export async function areaSpellHarms(caster: Point | undefined, victim: Point, allowed: PvpAllowed, open = pvpEnabled()): Promise<boolean> {
  if (!open) return false;
  if (caster && !(await allowed(caster))) return false;
  return allowed(victim);
}
