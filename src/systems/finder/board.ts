import { capital } from "../partyrules";
import { asMode, type DungeonMode } from "../dungeons/modes";
import type { FinderCore, FinderParty } from "./index";
import { asRole, groupSize, roleOfSubclass, rolesOpen, type Entry, type FinderRole, type FinderState, type Seat, type Slots } from "./queue";

/** The group finder's list: players who look for a group and groups that look for players, for one dungeon or raid each. Nobody is put together here and nobody is moved: a player asks a group in, or is invited. */

/** What is shown of a player who is listed or asks in. `head` is what their head is drawn from. */
export interface Who { level: number; className: string; spec: string | null; head: unknown }
export interface Ask { name: string; role: FinderRole; who: Who }
export interface Listing {
    id: string; kind: "player" | "group";
    /** The player, or the leader of the group. */
    name: string; role: FinderRole; who: Who;
    /** The group's party; null while its creator is still alone, and for a player. */
    partyId: number | null;
    dungeonId: number; mode: DungeonMode; since: number;
    seats: Seat[]; asks: Ask[];
}

export interface BoardPerson extends Who { name: string; role: FinderRole }
interface Row extends BoardPerson { id: string; dungeonId: number; mode: DungeonMode; own: boolean }
/** The list as one player sees it. */
export interface Board {
    /** What the player, or their party, is listed as. */
    mine: { id: string; kind: Listing["kind"]; dungeonId: number; mode: DungeonMode; leads: boolean } | null;
    groups: Array<Row & { members: number; size: number; roles: Slots; asked: boolean }>;
    players: Row[];
    /** Who asks into the player's own group. */
    asks: BoardPerson[];
}

const lower = (name: string) => name.toLowerCase();
const same = (a: string, b: string) => lower(a) === lower(b);
export const ownListing = (state: FinderState, name: string): Listing | null => state.listings.find((one) => same(one.name, name)) ?? null;
/** How many of each role there are among these. */
export function rolesIn(seats: readonly Seat[]): Slots {
    const roles: Slots = { tank: 0, healer: 0, damage: 0 };
    for (const seat of seats) roles[seat.role]++;
    return roles;
}
const ROLE_NAMES: Record<FinderRole, string> = { tank: "tank", healer: "healer", damage: "damage dealer" };

export function createBoard({ deps, defOf, listed, lockOf, modesOf, seatsOf, slotsOf, sizeOf, show, busy }: FinderCore) {
    const { keep } = deps;

    /** Follows where a listed group goes, so that its entrance is marked and its door opens for it. */
    function follow(state: FinderState, listing: Listing, party: FinderParty): void {
        state.groups = [...state.groups.filter((group) => group.partyId !== party.id), { partyId: party.id, dungeonId: listing.dungeonId, mode: listing.mode, members: party.members }];
    }
    const takeOff = (state: FinderState, listing: Listing) => { state.listings = state.listings.filter((one) => one !== listing); };

    async function mayGo(name: string, dungeonId: unknown, wanted: unknown): Promise<{ no: string } | { who: Who; mode: DungeonMode; size: number; id: number }> {
        const mode = asMode(wanted), chosen = (await listed()).find(({ def }) => def.id === dungeonId);
        if (!mode) return { no: "Choose a difficulty." };
        if (!chosen || !modesOf(chosen.def).includes(mode)) return { no: "Choose a dungeon or raid." };
        const who = await deps.who(name);
        if (!who) return { no: `${capital(name)} is not online.` };
        const lock = lockOf(chosen.def, chosen.levels, mode, { level: who.level });
        return lock ? { no: `${chosen.def.name}: ${lock}` } : { who, mode, size: sizeOf(chosen.def), id: chosen.def.id };
    }
    /** The role a player says they have; theirs when they say none, and the reason when it is not open to them. */
    async function roleFor(name: string, wished: unknown): Promise<FinderRole | { no: string }> {
        const own = roleOfSubclass(await deps.role(name)), role = asRole(wished);
        if (role && !rolesOpen(own).includes(role)) return { no: `Your specialization cannot fill the ${role} role.` };
        return role ?? own;
    }
    const closed = () => (deps.rules().open ? null : "The group finder is closed.");

    return {
        /** Lists a player, or the group they lead or begin, in place of what they were listed as. */
        async list(name: string, wish: { as?: unknown; role?: unknown; mode?: unknown; dungeon?: unknown }): Promise<string | null> {
            const shut = closed();
            if (shut) return shut;
            const kind = wish.as === "group" ? "group" : "player", party = await deps.party(name);
            if (party && !same(party.leader, name)) return "Only the party leader can list your group.";
            if (party && kind === "player") return "You are already in a group.";
            const may = await mayGo(name, wish.dungeon, wish.mode);
            if ("no" in may) return may.no;
            const role = await roleFor(name, party ? undefined : wish.role);
            if (typeof role !== "string") return role.no;
            if (party && party.members.length >= may.size) return "Your group is already full.";
            const seats = party ? await seatsOf(party) : [{ name, role }];
            return keep.change(async (state) => {
                if (seats.some((seat) => busy(state, seat.name))) return "Leave the queue first.";
                const old = ownListing(state, name);
                if (old) takeOff(state, old);
                const listing: Listing = {
                    id: deps.newId(), kind, name, role, who: may.who, partyId: party?.id ?? null, dungeonId: may.id, mode: may.mode, since: deps.now(), seats,
                    // (whoever asked in for the same dungeon still does)
                    asks: old?.kind === kind && old.dungeonId === may.id && old.mode === may.mode ? old.asks : [],
                };
                state.listings.push(listing);
                if (party) {
                    follow(state, listing, party);
                    await show(party.members, state);
                }
                return null;
            });
        },

        /** Takes what a player is listed as off the list. */
        unlist: (name: string): Promise<void> => keep.change(async (state) => {
            const listing = ownListing(state, name);
            if (!listing) return;
            takeOff(state, listing);
            if (listing.partyId === null) return;
            const group = state.groups.find((one) => one.partyId === listing.partyId);
            state.groups = state.groups.filter((one) => one !== group);
            if (group) await show(group.members, state);
        }),

        /** A player asks a group in, or takes that back. */
        async ask(name: string, id: unknown, wished: unknown, on: boolean): Promise<string | null> {
            const listing = (await keep.read()).listings.find((one) => one.id === id && one.kind === "group");
            if (!listing) return on ? "That group is no longer listed." : null;
            if (!on) {
                await keep.change(async (state) => {
                    const held = state.listings.find((one) => one.id === id);
                    if (held) held.asks = held.asks.filter((one) => !same(one.name, name));
                });
                return null;
            }
            if (await deps.party(name)) return "You are already in a group.";
            if (same(listing.name, name)) return null;
            const may = await mayGo(name, listing.dungeonId, listing.mode);
            if ("no" in may) return may.no;
            const role = await roleFor(name, wished);
            if (typeof role !== "string") return role.no;
            return keep.change(async (state) => {
                const held = state.listings.find((one) => one.id === id);
                if (!held) return "That group is no longer listed.";
                if (busy(state, name)) return "Leave the queue first.";
                if (held.asks.some((one) => same(one.name, name))) return null;
                held.asks.push({ name, role, who: may.who });
                await deps.say(held.name, `${capital(name)} asks to join your group as a ${ROLE_NAMES[role]}. Open the Group Finder to answer.`);
                return null;
            });
        },

        /** The leader's answer to a player who asks in. One who is taken in is in the group at once. */
        async reply(name: string, asking: unknown, accept: boolean): Promise<string | null> {
            const taken = await keep.change(async (state) => {
                const listing = ownListing(state, name), ask = listing?.asks.find((one) => same(one.name, String(asking)));
                if (!listing || !ask) return null;
                listing.asks = listing.asks.filter((one) => one !== ask);
                // (their role in it is the one they asked with)
                if (accept) listing.seats = [...listing.seats.filter((seat) => !same(seat.name, ask.name)), { name: ask.name, role: ask.role }];
                return { ask, dungeonId: listing.dungeonId };
            });
            if (!taken) return "That request is no longer open.";
            const { ask, dungeonId } = taken;
            if (!accept) {
                await deps.say(ask.name, `${capital(name)} declined your request to join.`);
                return null;
            }
            const refuse = async (why: string) => {
                await keep.change(async (state) => {
                    const listing = ownListing(state, name);
                    if (listing) listing.seats = listing.seats.filter((seat) => !same(seat.name, ask.name));
                });
                return why;
            };
            const gone = `${capital(ask.name)} can no longer join your group.`;
            if (await deps.party(ask.name) || busy(await keep.read(), ask.name)) return refuse(gone);
            const party = await deps.party(name), def = await defOf(dungeonId);
            if (party && !same(party.leader, name)) return refuse("Only the party leader can take players in.");
            if (def && (party?.members.length ?? 1) >= sizeOf(def)) return refuse("Your group is already full.");
            const entry = (seats: Seat[], partyId: number | null, since: number): Entry => ({ id: "", partyId, seats, dungeonId, since, refill: partyId !== null });
            const made = await deps.makeParty([entry(party ? party.members.map((one) => ({ name: one, role: "damage" as const })) : [{ name, role: "damage" }], party?.id ?? null, 0), entry([{ name: ask.name, role: ask.role }], null, 1)]);
            return made === null ? refuse(gone) : null;
        },

        /** Why a player may not invite another from the list; null when they may. */
        async mayInvite(name: string, target: unknown): Promise<string | null> {
            const listing = ownListing(await keep.read(), String(target)), party = await deps.party(name);
            if (listing?.kind !== "player") return "That player is no longer listed.";
            return party && !same(party.leader, name) ? "Only the party leader can invite." : null;
        },

        async view(name: string): Promise<Board> {
            const state = await keep.read(), party = await deps.party(name);
            const held = ownListing(state, name) ?? (party && state.listings.find((one) => one.partyId === party.id)) ?? null;
            const person = ({ name: who, role, who: known }: Ask): BoardPerson => ({ name: who, role, ...known });
            const row = (one: Listing): Row => ({ ...person(one), id: one.id, dungeonId: one.dungeonId, mode: one.mode, own: one === held });
            const groups = await Promise.all(state.listings.filter((one) => one.kind === "group").map(async (one) => ({
                ...row(one), members: one.seats.length, size: groupSize(slotsOf(await defOf(one.dungeonId))), roles: rolesIn(one.seats), asked: one.asks.some((ask) => same(ask.name, name)),
            })));
            return {
                mine: held && { id: held.id, kind: held.kind, dungeonId: held.dungeonId, mode: held.mode, leads: same(held.name, name) },
                groups, players: state.listings.filter((one) => one.kind === "player").map(row), asks: held && same(held.name, name) ? held.asks.map(person) : [],
            };
        },

        /** The parties of these players changed: what is listed follows them. Who is to be shown how they stand. */
        async partyChanged(state: FinderState, names: string[]): Promise<string[]> {
            const changed = new Set(names.map(lower)), told: string[] = [];
            for (const listing of state.listings) for (const ask of [...listing.asks]) {
                if (changed.has(lower(ask.name)) && await deps.party(ask.name)) listing.asks = listing.asks.filter((one) => one !== ask);
            }
            for (const listing of [...state.listings]) {
                if (![listing.name, ...listing.seats.map((seat) => seat.name)].some((one) => changed.has(lower(one)))) continue;
                const party = listing.partyId === null ? await deps.party(listing.name) : await deps.partyById(listing.partyId);
                if (listing.kind === "player" ? !!party : party ? listing.partyId === null && !same(party.leader, listing.name) : listing.partyId !== null) {
                    takeOff(state, listing);
                    continue;
                }
                if (!party) continue;
                told.push(...party.members);
                if (!same(party.leader, listing.name)) {
                    const who = await deps.who(party.leader);
                    if (who) listing.who = who;
                    listing.name = party.leader;
                    listing.asks = [];
                }
                listing.partyId = party.id;
                const roles = new Map(listing.seats.map((seat) => [lower(seat.name), seat.role]));
                listing.seats = (await seatsOf(party)).map((seat) => ({ ...seat, role: roles.get(lower(seat.name)) ?? seat.role }));
                follow(state, listing, party);
                const def = await defOf(listing.dungeonId);
                if (!def || party.members.length >= sizeOf(def)) {
                    takeOff(state, listing);
                    await deps.say(party.leader, "Your group is full and no longer listed.");
                }
            }
            return told;
        },
    };
}
export type FinderBoard = ReturnType<typeof createBoard>;
