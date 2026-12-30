import { SIDES, type BattleRole, type Side } from "./types";

/** Who waits for which battleground, who is asked to come in, and how players are put on two even sides. Pure. */

export interface Waiting { name: string; role: BattleRole }
/** A player, or a party that queues together and fights on one side. */
export interface Entry { id: string; partyId: number | null; players: Waiting[]; battlegrounds: number[]; since: number }
/** A player who is asked to come into a battle. */
export interface Invite { match: string; name: string; role: BattleRole; side: Side; until: number }
/** A battle that runs, as the queue knows it. */
export interface Running {
    id: string; battleground: number; key: string; node: string | null;
    /** Whether players can still come in. */
    open: boolean;
    seats: Array<{ name: string; side: Side; role: BattleRole }>;
}
export interface QueueState { entries: Entry[]; invites: Invite[]; running: Running[] }
export interface Sizes { teamSize: number; minPlayers: number }

export const emptyQueue = (): QueueState => ({ entries: [], invites: [], running: [] });
const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

export const entryOf = (state: QueueState, name: string): Entry | null => state.entries.find((entry) => entry.players.some((one) => same(one.name, name))) ?? null;
export const inviteOf = (state: QueueState, name: string): Invite | null => state.invites.find((invite) => same(invite.name, name)) ?? null;
export const runningOf = (state: QueueState, name: string): Running | null => state.running.find((match) => match.seats.some((seat) => same(seat.name, name))) ?? null;

type Team = Waiting[];
const roles = (team: Team, role: BattleRole) => team.filter((one) => one.role === role).length;

/** Puts entries on two sides, the largest parties first, then healers, tanks and the rest, each where it is needed most. Who does not fit is not in it. */
export function divide(entries: readonly Entry[], teamSize: number, start: [Team, Team] = [[], []]): { teams: [Team, Team]; taken: Map<Entry, Side> } {
    const teams: [Team, Team] = [[...start[0]], [...start[1]]], taken = new Map<Entry, Side>();
    const order: Record<BattleRole, number> = { healer: 0, tank: 1, damage: 2 };
    const sorted = [...entries].sort((a, b) => b.players.length - a.players.length || order[a.players[0]!.role] - order[b.players[0]!.role] || a.since - b.since);
    for (const entry of sorted) {
        const role = entry.players[0]!.role, lone = entry.players.length === 1 && role !== "damage";
        const [first] = SIDES.filter((side) => teams[side].length + entry.players.length <= teamSize).sort((a, b) =>
            (lone ? roles(teams[a], role) - roles(teams[b], role) : 0) || teams[a].length - teams[b].length
            || roles(teams[a], "healer") - roles(teams[b], "healer") || a - b);
        if (first === undefined) continue;
        teams[first].push(...entry.players);
        taken.set(entry, first);
    }
    return { teams, taken };
}

/** The seats of a battle that are taken: who is in it and who is asked. */
function seated(state: QueueState, match: Running): [Team, Team] {
    const teams: [Team, Team] = [[], []];
    for (const one of [...match.seats, ...state.invites.filter((invite) => invite.match === match.id)]) teams[one.side].push({ name: one.name, role: one.role });
    return teams;
}

function ask(state: QueueState, match: string, taken: Map<Entry, Side>, until: number): Invite[] {
    const invites = [...taken].flatMap(([entry, side]) => entry.players.map((one): Invite => ({ match, name: one.name, role: one.role, side, until })));
    state.entries = state.entries.filter((entry) => !taken.has(entry));
    state.invites.push(...invites);
    return invites;
}

const waitingFor = (state: QueueState, battleground: number): Entry[] =>
    state.entries.filter((entry) => entry.battlegrounds.includes(battleground)).sort((a, b) => a.since - b.since);

/** How many wait for a battleground. */
export const waitingCount = (state: QueueState, battleground: number): number => waitingFor(state, battleground).reduce((n, entry) => n + entry.players.length, 0);

/** Fills the free places of a running battle from the queue, so that neither side is ahead by more than a party's size. */
export function refill(state: QueueState, match: Running, sizes: Sizes, until: number): Invite[] {
    if (!match.open) return [];
    const teams = seated(state, match), taken = new Map<Entry, Side>();
    for (const entry of waitingFor(state, match.battleground)) {
        const [side, ahead] = teams[0].length <= teams[1].length ? [0 as Side, teams[1]] : [1 as Side, teams[0]];
        const after = teams[side].length + entry.players.length;
        if (after > sizes.teamSize || after > ahead.length + Math.max(1, entry.players.length - 1)) continue;
        teams[side].push(...entry.players);
        taken.set(entry, side);
    }
    return ask(state, match.id, taken, until);
}

/** The players of a new battle, when enough wait for one. */
export function newBattle(state: QueueState, battleground: number, sizes: Sizes): Map<Entry, Side> | null {
    const all = waitingFor(state, battleground);
    if (all.reduce((n, entry) => n + entry.players.length, 0) < sizes.minPlayers * 2) return null;
    const { teams, taken } = divide(all, sizes.teamSize);
    // The last to queue wait on when one side is ahead: nobody starts outnumbered.
    const spare = [...taken].filter(([entry]) => entry.players.length === 1).sort((a, b) => b[0].since - a[0].since);
    for (const [entry, side] of spare) {
        if (teams[side].length <= teams[side === 0 ? 1 : 0].length) continue;
        teams[side] = teams[side].filter((one) => one !== entry.players[0]);
        taken.delete(entry);
    }
    return Math.min(teams[0].length, teams[1].length) >= sizes.minPlayers ? taken : null;
}

export function startBattle(state: QueueState, running: Running, taken: Map<Entry, Side>, until: number): Invite[] {
    state.running.push(running);
    return ask(state, running.id, taken, until);
}

/** A player takes the place they are asked to. */
export function accept(state: QueueState, name: string): { match: Running; side: Side } | null {
    const invite = inviteOf(state, name), match = invite && state.running.find((one) => one.id === invite.match);
    if (!invite || !match?.open) return null;
    state.invites = state.invites.filter((one) => one !== invite);
    match.seats.push({ name: invite.name, side: invite.side, role: invite.role });
    return { match, side: invite.side };
}

/** Takes players who are asked out again: a no, or no answer in time. */
export function expire(state: QueueState, now: number): Invite[] {
    const late = state.invites.filter((invite) => now >= invite.until);
    state.invites = state.invites.filter((invite) => !late.includes(invite));
    return late;
}

/** A player waits no longer: with their party while it queues, alone once each was asked. The names that are out. */
export function drop(state: QueueState, name: string): string[] {
    const entry = entryOf(state, name), invite = inviteOf(state, name);
    state.entries = state.entries.filter((one) => one !== entry);
    state.invites = state.invites.filter((one) => one !== invite);
    return entry ? entry.players.map((one) => one.name) : invite ? [invite.name] : [];
}

export function stand(state: QueueState, match: string, name: string): void {
    const running = state.running.find((one) => one.id === match);
    if (running) running.seats = running.seats.filter((seat) => !same(seat.name, name));
}

/** A battle is no more: whoever was asked to it is told, and waits for nothing. */
export function endBattle(state: QueueState, match: string): Invite[] {
    const asked = state.invites.filter((invite) => invite.match === match);
    state.running = state.running.filter((one) => one.id !== match);
    state.invites = state.invites.filter((invite) => invite.match !== match);
    return asked;
}

/** The battlegrounds in an order of chance: whoever waits, waits for all of them, and the first that can open does. */
export function shuffled<T>(list: readonly T[], random: () => number = Math.random): T[] {
    const out = [...list];
    for (let i = out.length - 1; i > 0; i--) {
        const j = Math.floor(random() * (i + 1));
        [out[i], out[j]] = [out[j]!, out[i]!];
    }
    return out;
}
