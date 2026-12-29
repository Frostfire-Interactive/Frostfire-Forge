import log from "../../modules/logger";
import { hasName } from "../../modules/names";
import { copyBook } from "../dungeons/copybook";
import parties from "../parties";
import { nonRaidCap } from "../partyrules";
import type { FinderParty } from "./index";
import type { Entry } from "./queue";

/** Making one party of the players the finder put together, and room for it in its dungeon. */

export async function partyById(id: number): Promise<FinderParty | null> {
    const members = await parties.getPartyMembers(id);
    return members.length ? { id, leader: (await parties.getPartyLeader(id)) ?? members[0]!, members } : null;
}

export interface PartyMaking {
    /** Whether a player is online; null when that is not known. */
    online(name: string): Promise<boolean | null>;
    /** A player is in the party now: everyone in it is to be shown. */
    joined(name: string, partyId: number, members: string[]): Promise<void>;
}

const sameNames = (a: string[], b: string[]) => a.length === b.length && a.every((name) => hasName(b, name));

/** Whether everyone is still there, in the party they queued with or in none. */
async function asQueued(entry: Entry, online: PartyMaking["online"]): Promise<boolean> {
    const names = entry.seats.map((seat) => seat.name);
    for (const name of names) if ((await online(name)) === false) return false;
    if (entry.partyId === null) return (await parties.getPartyId(names[0]!)) === null;
    const party = await partyById(entry.partyId);
    return !!party && sameNames(party.members, names);
}

/** One party of all these players: the one that looks for others, else the largest that queued together, else a new one led by whoever waited longest. Its id, or null when it could not be made. */
export async function makeParty(entries: Entry[], { online, joined }: PartyMaking): Promise<number | null> {
    for (const entry of entries) if (!(await asQueued(entry, online))) return null;
    const rank = (entry: Entry) => (entry.partyId === null ? 0 : entry.refill ? 1000 : entry.seats.length);
    const [first, ...rest] = [...entries].sort((a, b) => rank(b) - rank(a) || a.since - b.since);
    if (!first) return null;
    const newcomers = rest.flatMap((entry) => entry.seats.map((seat) => seat.name)), joiners = [...newcomers];
    for (const entry of rest) if (entry.partyId !== null) await parties.delete(entry.partyId);

    let partyId = first.partyId;
    if (partyId === null) {
        const leader = first.seats[0]!.name, second = joiners.shift();
        if (!second || !(await parties.create(leader, second))) return null;
        partyId = await parties.getPartyId(leader);
        if (partyId === null) return null;
    }
    // More than a party holds is a raid group.
    if (entries.reduce((n, entry) => n + entry.seats.length, 0) > nonRaidCap()) await parties.setRaid(partyId);
    for (const name of joiners) {
        if (!(await parties.add(name, partyId)).length) log.warn(`The group finder could not put ${name} in party ${partyId}`);
    }
    const members = await parties.getPartyMembers(partyId);
    for (const name of newcomers) if (hasName(members, name)) await joined(name, partyId, members);
    return partyId;
}

/** Gives a group its place in a dungeon's copies (FinderDeps.freePlaces). */
export async function freePlaces(dungeonId: number, party: string[], stay: string[]): Promise<void> {
    const book = copyBook();
    await book.locked(dungeonId, async () => {
        const copies = (await book.list(dungeonId)).sort((a, b) => b.openedAt - a.openedAt);
        const home = stay.length ? copies.find((copy) => copy.entered.some((name) => hasName(stay, name))) : undefined;
        for (const copy of copies) {
            const entered = copy.entered.filter((name) => hasName(party, name) === (copy === home));
            if (entered.length !== copy.entered.length) await book.put({ ...copy, entered });
        }
    });
}
