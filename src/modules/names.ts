// Player names are compared in lowercase everywhere: an account keeps the case it was made with, while lists of names
// (party, friends, guild, invitations) and what players type may hold any case.

/** A player name as it is compared: lowercased. */
export const nameKey = (name: unknown): string => String(name ?? "").toLowerCase();

/** Whether two player names are the same player's, in any case. An empty name matches nothing. */
export function sameName(a: unknown, b: unknown): boolean {
  const key = nameKey(a);
  return key !== "" && key === nameKey(b);
}

/** Whether a list of player names holds `name`, in any case. */
export function hasName(list: unknown, name: unknown): boolean {
  const key = nameKey(name);
  return key !== "" && Array.isArray(list) && list.some((entry) => nameKey(entry) === key);
}
