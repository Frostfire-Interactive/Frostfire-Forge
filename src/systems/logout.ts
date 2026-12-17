import { isInnkeeper } from "./homes";

/** What a logout leads to: the start page (LOGOUT) or the character list (DISCONNECT). */
export type LogoutMode = "logout" | "character";

/** The packets refused while a logout counts down: a stray key or click neither moves, casts nor starts anything. */
export const BLOCKED_WHILE_LOGGING_OUT: ReadonlySet<string> = new Set([
  "MOVEXY", "TELEPORTXY", "MOUNT", "HOTBAR", "USE_ITEM", "GATHER", "TILE_USE", "BODY_USE", "ACTIVITY_START", "CRAFT_MAKE",
]);

const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** Whether a visible innkeeper stands on the player's map within `reach` px: inside the inn, as logout counts it. */
export function nearInnkeeper(
  p: { location?: { map?: string; position?: { x?: number; y?: number } } } | null | undefined,
  npcs: Iterable<Pick<Npc, "innkeeper" | "hidden" | "map" | "position">> | null | undefined,
  reach: number,
): boolean {
  const map = mapName(p?.location?.map);
  const x = Number(p?.location?.position?.x);
  const y = Number(p?.location?.position?.y);
  if (!map || !Number.isFinite(x) || !Number.isFinite(y)) return false;
  for (const npc of npcs ?? []) {
    if (!isInnkeeper(npc) || mapName(npc.map) !== map) continue;
    if (Math.hypot(Number(npc.position?.x) - x, Number(npc.position?.y) - y) <= reach) return true;
  }
  return false;
}

/** What a Log Out or Switch Character request does: leave now, refuse (in combat), or count down. */
export function logoutRuling(ctx: { isAdmin: boolean; nearInn: boolean; inCombat: boolean }): "now" | "combat" | "countdown" {
  if (ctx.isAdmin || ctx.nearInn) return "now";
  if (ctx.inCombat) return "combat";
  return "countdown";
}

/** Whether a closed connection leaves its character held in the world: only a close nobody chose, away from an inn. */
export function shouldHold(ctx: { closedByServer: boolean; nearInn: boolean; finishedLogout: boolean }): boolean {
  return !ctx.closedByServer && !ctx.nearInn && !ctx.finishedLogout;
}

/** Whether a held character leaves now: the hold time has passed and it is out of combat. */
export function holdOver(heldSince: number, now: number, holdMs: number, inCombat: boolean): boolean {
  return now - heldSince >= holdMs && !inCombat;
}

/**
 * The id of the held character of the account a connection's ticket is for (the ticket's account binding, kept on
 * the hold), which that reconnect takes back; null when it has none.
 */
export function heldIdFor(account: string, players: Iterable<any>): string | null {
  const binding = String(account ?? "");
  if (!binding) return null;
  for (const p of players) {
    if (p?.held && p.held.account === binding) return String(p.id);
  }
  return null;
}

/**
 * A reconnect taking its held character back logs in where that character stands, with its stats as they are: the
 * row the login read from the database is as old as the last save. Copies, as the held character is dropped next.
 */
export function takeBackInto(
  row: { location?: any; stats?: any },
  held: { location?: { map?: string; position?: { x?: number; y?: number; direction?: string } } | null; stats?: any },
): void {
  const at = held.location;
  if (at?.map && at.position) {
    row.location = {
      map: String(at.map).replace(/\.json$/i, ""),
      position: { x: Number(at.position.x) || 0, y: Number(at.position.y) || 0, direction: at.position.direction || "down" },
    };
  }
  if (held.stats && typeof held.stats === "object") row.stats = { ...held.stats };
}
