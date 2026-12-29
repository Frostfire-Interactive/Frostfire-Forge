import log from "../modules/logger";
import { hasName } from "../modules/names";
import { allies } from "../systems/battlegrounds/sides";

/** Sets the player's party list and party id together. No members: no party, so party_id is null. */
export async function applyPartyMembers(p: any, members: string[], partyIdOf: (username: string) => Promise<number | null>): Promise<void> {
  p.party = members;
  if (members.length === 0) {
    p.party_id = null;
    return;
  }
  let partyId: number | null = null;
  try {
    partyId = await partyIdOf(p.username);
  } catch (error) {
    log.error(`The party id of ${p.username} could not be read: ${error}`);
  }
  // A newer update or a clear replaced the party while the look-up ran: the id of this one is not written.
  if (p.party !== members) return;
  p.party_id = partyId;
}

/**
 * Whether `username` is a friend of the player's: on their party list, in any case (the list holds names lowercased by
 * parties.add/create, a player's username keeps its own case). In a battleground its sides decide instead: a party
 * member on the other side is a foe, and everyone on their own side a friend.
 */
export function inParty(p: { username?: unknown; party?: unknown } | null | undefined, username: unknown): boolean {
  return allies(p?.username, username) ?? hasName(p?.party, username);
}

/** The player's party members (not the player) that none of `viewers` is: they hear of the player's stats only by name. */
export function partyMembersOutOfView(p: { username?: string; party?: string[] }, viewers: Iterable<{ username?: string }>): string[] {
  const self = String(p.username ?? "").toLowerCase();
  const seen = new Set<string>();
  for (const viewer of viewers) seen.add(String(viewer.username ?? "").toLowerCase());
  return (p.party ?? []).filter((member) => {
    const name = String(member).toLowerCase();
    return name !== "" && name !== self && !seen.has(name);
  });
}

export function clearParty(p: any): void {
  p.party = [];
  p.party_id = null;
}

export function cacheIfHeld(cache: { get(id: string): any; set(id: string, value: any): void }, p: any): void {
  if (cache.get(p.id) === p) cache.set(p.id, p);
}
