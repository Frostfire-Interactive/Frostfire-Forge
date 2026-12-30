/**
 * What a player owns as it is taken into the game at login: every row of it, however many there are. The number of bag slots
 * is no limit for it: worn gear is among the items, and a piece left out here would give none of its stats.
 */
export function heldAtLogin(data: { inventory?: unknown; friends?: unknown; collectables?: unknown }): { inventory: any[]; friends: any[]; collectables: any[] } {
  const list = (rows: unknown): any[] => (Array.isArray(rows) ? rows : []);
  return { inventory: list(data.inventory), friends: list(data.friends), collectables: list(data.collectables) };
}
