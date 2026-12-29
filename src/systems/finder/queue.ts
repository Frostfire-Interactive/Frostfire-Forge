import { MODE_LABELS, type DungeonMode } from "../dungeons/modes";
import type { Listing } from "./board";

/** The group finder's queue (Easy): who waits for what, which groups are being asked whether they are ready, and what each group was made for. */

/** What the group finder offers: Easy, a queue whose groups are taken inside (at the normal difficulty), and a list of players and groups for each difficulty (board.ts). */
export const FINDER_MODES = ["lfg", "normal", "heroic", "mythic"] as const;
export type FinderMode = (typeof FINDER_MODES)[number];
export const FINDER_MODE_LABELS: Record<FinderMode, string> = { lfg: "Easy", ...MODE_LABELS };
/** The difficulty a group plays at. */
export const difficultyOf = (mode: FinderMode): DungeonMode => mode === "lfg" ? "normal" : mode;

export const FINDER_ROLES = ["tank", "healer", "damage"] as const;
export type FinderRole = (typeof FINDER_ROLES)[number];
/** How many of each role a group has. */
export type Slots = Record<FinderRole, number>;

export interface Seat { name: string; role: FinderRole }
/** A player, or a party that queues together. */
export interface Entry {
    id: string;
    /** The party it is, or null for a player on their own. */
    partyId: number | null;
    /** Whoever queued it first: a party's leader. */
    seats: Seat[];
    dungeonId: number;
    since: number;
    /** A group the finder made that looks for someone in place of one who left: it is not asked again. */
    refill: boolean;
}
/** Players put together, waiting for each to say they are ready. */
export interface Match { id: string; dungeonId: number; entries: Entry[]; accepted: string[]; until: number }
/** A group of the finder, and where it is going: one the queue made, or one that is or was on the list. */
export interface Group {
    partyId: number; dungeonId: number; mode: FinderMode;
    /** Who was in it when it was last looked at. */
    members: string[];
}
export interface FinderState {
    entries: Entry[]; matches: Match[]; groups: Group[]; listings: Listing[];
    /** Who waits or is listed but was not there, and since when (ms). */
    away: Record<string, number>;
}

export const emptyState = (): FinderState => ({ entries: [], matches: [], groups: [], listings: [], away: {} });
export const asRole = (value: unknown): FinderRole | null => (FINDER_ROLES as readonly unknown[]).includes(value) ? value as FinderRole : null;
export const groupSize = (slots: Slots): number => FINDER_ROLES.reduce((n, role) => n + slots[role], 0);
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
const holds = (entry: Entry, name: string) => entry.seats.some((seat) => same(seat.name, name));

/** What a subclass's role is to the finder. Anyone else deals damage. */
export function roleOfSubclass(role: string | null | undefined): FinderRole {
    const name = String(role ?? "");
    return /tank/i.test(name) ? "tank" : /heal/i.test(name) ? "healer" : "damage";
}

/** The roles a player can queue as: their subclass's, and damage. */
export const rolesOpen = (own: FinderRole): FinderRole[] => own === "damage" ? ["damage"] : [own, "damage"];

/** The members of a party on a group's places: whoever finds their own role taken deals damage. Null when the group has no room for them. */
export function seatParty(members: Seat[], slots: Slots): Seat[] | null {
    const left = { ...slots };
    const seats = members.map((member): Seat => {
        const role = left[member.role] > 0 ? member.role : "damage";
        left[role]--;
        return { name: member.name, role };
    });
    return FINDER_ROLES.every((role) => left[role] >= 0) ? seats : null;
}

export const entryOf = (state: FinderState, name: string): Entry | null => state.entries.find((entry) => holds(entry, name)) ?? null;
export const matchOf = (state: FinderState, name: string): Match | null => state.matches.find((match) => match.entries.some((entry) => holds(entry, name))) ?? null;

function without(left: Slots, entry: Entry): Slots | null {
    const next = { ...left };
    for (const seat of entry.seats) if (--next[seat.role] < 0) return null;
    return next;
}

/** The entries, longest waiting first, that fill `left` exactly; `first` is in it. Null when there are none. */
function fill(first: Entry, others: Entry[], slots: Slots): Entry[] | null {
    const start = without(slots, first);
    if (!start) return null;
    const failed = new Set<string>();
    const step = (left: Slots, from: number, refill: boolean): Entry[] | null => {
        if (groupSize(left) === 0) return [];
        const key = `${left.tank},${left.healer},${left.damage},${from},${refill}`;
        if (failed.has(key)) return null;
        for (let i = from; i < others.length; i++) {
            const entry = others[i]!;
            // Two groups that are on their way already are not made one.
            const next = refill && entry.refill ? null : without(left, entry);
            const rest = next && step(next, i + 1, refill || entry.refill);
            if (rest) return [entry, ...rest];
        }
        failed.add(key);
        return null;
    };
    const rest = step(start, 0, first.refill);
    return rest && [first, ...rest];
}

/** Whether these entries have enough of every role for a group. */
const enough = (entries: Entry[], slots: Slots): boolean =>
    FINDER_ROLES.every((role) => entries.reduce((n, entry) => n + entry.seats.filter((seat) => seat.role === role).length, 0) >= slots[role]);

/** The places of a group for a dungeon; null when there is no such dungeon. */
export type SlotsOf = (dungeonId: number) => Slots | null;

/** The next group the queue can make: the one whose longest waiting player has waited longest. */
function nextGroup(state: FinderState, slotsOf: SlotsOf): Entry[] | null {
    const lists = new Map<number, Entry[]>();
    for (const entry of [...state.entries].sort((a, b) => a.since - b.since)) {
        const list = lists.get(entry.dungeonId);
        if (list) list.push(entry); else lists.set(entry.dungeonId, [entry]);
    }
    let best: Entry[] | null = null;
    for (const entries of lists.values()) {
        const slots = slotsOf(entries[0]!.dungeonId);
        if (!slots) continue;
        for (let i = 0; i < entries.length; i++) {
            if (best && entries[i]!.since >= best[0]!.since) break;
            const rest = entries.slice(i + 1);
            if (!enough([entries[i]!, ...rest], slots)) break;
            const group = fill(entries[i]!, rest, slots);
            if (!group) continue;
            best = group;
            break;
        }
    }
    return best;
}

/** Takes every group that can be made out of the queue and asks each whether it is ready. */
export function makeMatches(state: FinderState, slotsOf: SlotsOf, now: number, readyMs: number, newId: () => string): Match[] {
    const made: Match[] = [];
    for (;;) {
        const found = nextGroup(state, slotsOf);
        if (!found) return made;
        const taken = new Set(found);
        state.entries = state.entries.filter((entry) => !taken.has(entry));
        const match: Match = {
            id: newId(), dungeonId: found[0]!.dungeonId, entries: found,
            accepted: found.filter((entry) => entry.refill).flatMap((entry) => entry.seats.map((seat) => seat.name)), until: now + readyMs,
        };
        state.matches.push(match);
        made.push(match);
    }
}

export const namesOf = (match: Match): string[] => match.entries.flatMap((entry) => entry.seats.map((seat) => seat.name));
const missing = (match: Match): string[] => namesOf(match).filter((name) => !match.accepted.some((other) => same(other, name)));

/** The match is over: whoever `stays` waits on from where they were. */
function putBack(state: FinderState, match: Match, stays: (entry: Entry) => boolean): Entry[] {
    state.matches = state.matches.filter((other) => other !== match);
    state.entries.push(...match.entries.filter(stays));
    return match.entries.filter((entry) => !stays(entry));
}

export type Answered = { kind: "none" } | { kind: "waiting"; match: Match } | { kind: "made"; match: Match } | { kind: "declined"; match: Match; out: Entry[] };

/** A player's answer to whether they are ready. One who is not takes their own party out of the queue, and nobody else. */
export function answer(state: FinderState, id: unknown, name: string, ready: boolean): Answered {
    const match = state.matches.find((other) => other.id === id && namesOf(other).some((one) => same(one, name)));
    if (!match) return { kind: "none" };
    if (!ready) return { kind: "declined", match, out: putBack(state, match, (entry) => !holds(entry, name)) };
    if (missing(match).some((one) => same(one, name))) match.accepted.push(name);
    if (missing(match).length) return { kind: "waiting", match };
    state.matches = state.matches.filter((other) => other !== match);
    return { kind: "made", match };
}

/** The matches whose time to answer is over: whoever did not is out of the queue, with their party. */
export function expire(state: FinderState, now: number): Array<{ match: Match; out: Entry[] }> {
    return state.matches.filter((match) => now >= match.until).map((match) => {
        const late = missing(match);
        return { match, out: putBack(state, match, (entry) => !late.some((name) => holds(entry, name))) };
    });
}

/** Takes a player, and the party they queued with, out of the queue. The names it took out and, when they were in a match, the names that wait on. */
export function drop(state: FinderState, name: string): { out: string[]; back: string[] } {
    const entry = entryOf(state, name);
    if (entry) {
        state.entries = state.entries.filter((other) => other !== entry);
        return { out: entry.seats.map((seat) => seat.name), back: [] };
    }
    const match = matchOf(state, name);
    if (!match) return { out: [], back: [] };
    const out = putBack(state, match, (other) => !holds(other, name)).flatMap((other) => other.seats.map((seat) => seat.name));
    return { out, back: namesOf(match).filter((one) => !out.includes(one)) };
}

/** Everyone who waits, is listed or asks in. */
export const waitingIn = (state: FinderState): string[] => [
    ...[...state.entries, ...state.matches.flatMap((match) => match.entries)].flatMap((entry) => entry.seats.map((seat) => seat.name)),
    ...state.listings.flatMap((listing) => [listing.name, ...listing.asks.map((ask) => ask.name)]),
];

/** Which of those who wait, are listed or ask in have been gone for `graceMs`, given who is there now. */
export function goneTooLong(state: FinderState, there: ReadonlySet<string>, now: number, graceMs: number): string[] {
    const waiting = waitingIn(state);
    const away: Record<string, number> = {};
    for (const name of waiting) if (!there.has(name)) away[name] = state.away[name] ?? now;
    state.away = away;
    return Object.keys(away).filter((name) => now - away[name]! >= graceMs);
}
