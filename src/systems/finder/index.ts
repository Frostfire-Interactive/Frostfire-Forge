import { sharedState } from "../../cluster/sharedstate";
import log from "../../modules/logger";
import { capital } from "../partyrules";
import { type GearReset, modeLock, modeLockText, modeOf, type DungeonMode, type ModeCharacter } from "../dungeons/modes";
import type { CopyRecord, DungeonDef, DungeonSize, DungeonType } from "../dungeons/types";
import { createBoard, ownListing, rolesIn, type Who } from "./board";
import { answer, asRole, difficultyOf, drop, emptyState, entryOf, expire, FINDER_MODE_LABELS, FINDER_MODES, type FinderMode, goneTooLong, groupSize, makeMatches, matchOf, namesOf, roleOfSubclass, rolesOpen, seatParty, type Entry, type FinderRole, type FinderState, type Group, type Match, type Slots, waitingIn } from "./queue";

/** A place on a map the dungeon is entered at. */
export interface Entrance { map: string; x: number; y: number; /** What the map is called. */ place?: string | null }
interface Boss { name: string; subname: string | null; level: number; type: string; head: unknown }
/** A dungeon's bosses, each with what its head is drawn from, and the place its picture is cut out of: where the last of them stands. */
export interface DungeonLook { bosses: Array<Boss & { abilities: Array<{ name: string; text: string }> }>; picture: { map: { name: string; width: number; height: number }; x: number; y: number } | null }
export interface FinderParty { id: number; leader: string; members: string[] }
export interface FinderRules {
    open: boolean;
    /** The places of a dungeon group; of a raid the tanks and healers, and damage dealers for the rest of its largest size. */
    slots: Slots; raid: { tank: number; healer: number };
    readyMs: number; awayMs: number; levelsAbove: number;
}

export interface FinderDeps {
    now(): number;
    newId(): string;
    rules(): FinderRules;
    dungeons(): Promise<DungeonDef[]>;
    /** What there is to show of a dungeon's map. */
    look(map: string): Promise<DungeonLook>;
    /** The levels of the creatures on a dungeon's map; null for a map without any. */
    levels(map: string): [number, number] | null;
    entrance(def: DungeonDef): Promise<Entrance | null>;
    level(name: string): Promise<number | null>;
    role(name: string): Promise<string | null>;
    /** What is shown of a player on the list; null when they are not online. */
    who(name: string): Promise<Who | null>;
    party(name: string): Promise<FinderParty | null>;
    partyById(id: number): Promise<FinderParty | null>;
    /** Whether a player is online; null when that is not known. */
    online(name: string): Promise<boolean | null>;
    tell(name: string, status: FinderStatus): Promise<unknown>;
    say(name: string, message: string): Promise<unknown>;
    /** Puts these players in one party, the first party among them if there is one. Its id, or null when it could not be done. */
    makeParty(entries: Entry[]): Promise<number | null>;
    copies(dungeonId: number): Promise<CopyRecord[]>;
    /** Gives a group its place in the dungeon's copies: those who `stay` keep the one they are in, with room in it for who came for those who left, and nobody brings an older one along. */
    freePlaces(dungeonId: number, party: string[], stay: string[]): Promise<void>;
    /** Takes a player into the instance of the group they are in, from wherever they are; tells them what stands in the way. */
    enter(name: string, dungeonId: number): Promise<unknown>;
    keep: FinderKeep;
}
/** Where the state is held. `change` runs alone, on any node. */
export interface FinderKeep { read(): Promise<FinderState>; change<T>(work: (state: FinderState) => Promise<T>): Promise<T> }

interface Goal { dungeonId: number; name: string; type: DungeonType; map: string; mode: FinderMode; label: string; slots: Slots }
/** How a player stands. In the queue and in its groups nobody is named: only how many of each role there are (`filled`, of `slots`). */
export interface FinderStatus {
    queue: (Goal & { waitedMs: number; refill: boolean; role: FinderRole; filled: Slots }) | null;
    check: (Goal & { match: string; role: FinderRole; leftMs: number; answered: boolean; ready: number }) | null;
    group: (Goal & { entrance: Entrance | null; canRefill: boolean; filled: Slots }) | null;
}
/** A dungeon or raid as it is offered, with the places the player's party takes in a group of the queue (null when alone), and why it does not fit in one. */
export interface Offered extends Omit<DungeonLook, "bosses"> {
    bosses: Array<Boss & { abilities: string[] }>;
    id: number; name: string; type: DungeonType; levels: [number, number] | null; slots: Slots; filled: Slots | null; refused: string | null;
    modes: Array<{ mode: FinderMode; locked: string | null; level: number | null; gear: GearReset }>;
}
export interface FinderOffer {
    roles: FinderRole[]; role: FinderRole;
    /** How many are in the player's party, themselves too; 0 without one. */
    party: number;
    /** Why the player can neither queue nor be listed, or null. */
    canQueue: string | null;
    modes: Array<{ mode: FinderMode; label: string }>;
    dungeons: Offered[];
    /** What each ability of the bosses does, by its name. */
    abilities: Record<string, string>;
}

/** How often it is looked whether those who wait are still there and which groups are done. */
const LOOK_MS = 5000;
const lower = (name: string) => name.toLowerCase();
/** The size a group of the finder plays at: the largest there is. */
const largestSize = (def: Pick<DungeonDef, "sizes">): DungeonSize => def.sizes.reduce((most, size) => size > most ? size : most);

/** What the queue and the list are both made with. */
export interface FinderCore {
    deps: FinderDeps;
    defOf(id: number): Promise<DungeonDef | undefined>;
    listed(): Promise<Array<{ def: DungeonDef; levels: [number, number] | null }>>;
    modesOf(def: DungeonDef): FinderMode[];
    lockOf(def: DungeonDef, levels: [number, number] | null, mode: FinderMode, who: ModeCharacter): string | null;
    seatsOf(party: FinderParty): Promise<Entry["seats"]>;
    slotsOf(def: Pick<DungeonDef, "type" | "sizes"> | undefined): Slots;
    /** How many a group for it has. */
    sizeOf(def: DungeonDef): number;
    show(names: Iterable<string>, state: FinderState): Promise<void>;
    /** Whether a player waits in the queue. */
    busy(state: FinderState, name: string): boolean;
}

/** The state in this process, or in the shared store when the realm has more nodes. */
export const finderKeep = sharedState("finder", emptyState);
/** For tests: nobody waits. */
export const clearFinder = (): void => finderKeep.clear();

export function createFinder(deps: FinderDeps) {
    const { keep } = deps;
    let looked = 0;
    const defOf = async (id: number) => (await deps.dungeons()).find((def) => def.id === id);
    const slotsOf = (def: Pick<DungeonDef, "type" | "sizes"> | undefined): Slots => {
        const { slots, raid } = deps.rules();
        return def?.type === "raid" ? { ...raid, damage: Math.max(0, largestSize(def) - raid.tank - raid.healer) } : slots;
    };
    const goal = async (at: { dungeonId: number; mode: FinderMode }): Promise<Goal> => {
        const def = await defOf(at.dungeonId);
        return { dungeonId: at.dungeonId, name: def?.name ?? "Dungeon", type: def?.type ?? "dungeon", map: def?.map ?? "", mode: at.mode, label: FINDER_MODE_LABELS[at.mode], slots: slotsOf(def) };
    };
    const listed = async () => (await deps.dungeons()).filter((def) => def.enabled).map((def) => ({ def, levels: deps.levels(def.map) }))
        .sort((a, b) => (a.levels?.[0] ?? 0) - (b.levels?.[0] ?? 0) || a.def.name.localeCompare(b.def.name));
    const modesOf = (def: DungeonDef): FinderMode[] => FINDER_MODES.filter((mode) => { const at = difficultyOf(mode); return at === "normal" || def.modes?.[at].enabled; });

    /** Why a character cannot go into a dungeon's mode; null when it can. */
    const lockOf = (def: DungeonDef, levels: [number, number] | null, mode: FinderMode, who: ModeCharacter): string | null => {
        const difficulty = difficultyOf(mode), lock = modeLock(def, difficulty, who);
        if (lock) return modeLockText(lock);
        const least = difficulty === "normal" && levels ? levels[0] - deps.rules().levelsAbove : 0;
        return who.level < least ? `Requires level ${least}` : null;
    };

    const seatsOf = (party: FinderParty): Promise<Entry["seats"]> => Promise.all(party.members.map(async (one) => ({ name: one, role: roleOfSubclass(await deps.role(one)) })));
    /** Why a party does not fit in a group; null when it does. */
    const misfit = (seats: Entry["seats"], slots: Slots): string | null =>
        seats.length > groupSize(slots) ? `Your party is too large for a group of ${groupSize(slots)}.` : seatParty(seats, slots) ? null : "Your party has too many damage dealers.";

    async function statusOf(name: string, state: FinderState): Promise<FinderStatus> {
        const now = deps.now(), entry = entryOf(state, name), match = matchOf(state, name), said = (one: string) => lower(one) === lower(name);
        const party = await deps.party(name), group = party ? state.groups.find((g) => g.partyId === party.id) : undefined;
        const mine = (entries: Entry[]) => entries.flatMap((one) => one.seats).find((seat) => said(seat.name))?.role ?? "damage";
        const def = group && await defOf(group.dungeonId), slots = slotsOf(def), seats = group && party ? await seatsOf(party) : [];
        return {
            queue: entry && { ...(await goal({ ...entry, mode: "lfg" })), waitedMs: now - entry.since, refill: entry.refill, role: mine([entry]), filled: rolesIn(entry.seats) },
            check: match && {
                ...(await goal({ ...match, mode: "lfg" })), match: match.id, role: mine(match.entries),
                leftMs: Math.max(0, match.until - now), answered: match.accepted.some(said), ready: match.accepted.length,
            },
            group: group && party ? {
                ...(await goal(group)), entrance: def && group.mode !== "lfg" ? await deps.entrance(def) : null,
                canRefill: group.mode === "lfg" && !entry && !match && said(party.leader) && party.members.length < groupSize(slots),
                filled: rolesIn(seatParty(seats, slots) ?? seats),
            } : null,
        };
    }
    /** Shows these players how things are now. */
    async function show(names: Iterable<string>, state: FinderState): Promise<void> {
        for (const name of new Set([...names].map(lower))) {
            await Promise.resolve(statusOf(name, state)).then((status) => deps.tell(name, status)).catch((error) => log.warn(`The group finder could not tell ${name} how it stands: ${error}`));
        }
    }
    const sayAll = async (names: string[], message: string) => { for (const name of names) await deps.say(name, message); };

    /** Everything that can be made of the queue now is. */
    async function settle(state: FinderState): Promise<void> {
        const places = new Map((await deps.dungeons()).map((def) => [def.id, slotsOf(def)]));
        for (;;) {
            const matches = makeMatches(state, (id) => places.get(id) ?? null, deps.now(), deps.rules().readyMs, deps.newId);
            for (const match of matches) await show(namesOf(match), state);
            if (!matches.length) return;
        }
    }

    /** Makes the group of a match. False when it could not be made. */
    async function make(state: FinderState, match: Match): Promise<boolean> {
        const names = namesOf(match), partyId = await deps.makeParty(match.entries);
        if (partyId === null) {
            await sayAll(names, "The group could not be made. Please queue again.");
            await show(names, state);
            return false;
        }
        const members = (await deps.partyById(partyId))?.members ?? names;
        // (a party that joined another is no more)
        const old = new Set([partyId, ...match.entries.map((entry) => entry.partyId)]);
        state.groups = [...state.groups.filter((group) => !old.has(group.partyId)), { partyId, dungeonId: match.dungeonId, mode: "lfg", members }];
        await deps.freePlaces(match.dungeonId, members, match.entries.filter((entry) => entry.refill).flatMap((entry) => entry.seats.map((seat) => seat.name)))
            .catch((error) => log.error(`The group finder could not make room in dungeon #${match.dungeonId}: ${error}`));
        await show(members, state);
        return true;
    }

    /** Why a player cannot queue at all now; null when they can. */
    function barred(name: string, party: FinderParty | null): string | null {
        if (!deps.rules().open) return "The group finder is closed.";
        return !party || lower(party.leader) === lower(name) ? null : "Only the party leader can queue.";
    }

    const core: FinderCore = { deps, defOf, listed, modesOf, lockOf, seatsOf, slotsOf, sizeOf: (def) => groupSize(slotsOf(def)), show, busy: (state, name) => !!(entryOf(state, name) || matchOf(state, name)) };
    const board = createBoard(core), { busy } = core;

    return {
        board,
        statusOf: async (name: string) => statusOf(name, await keep.read()),

        async offer(name: string): Promise<FinderOffer> {
            const own = roleOfSubclass(await deps.role(name)), level = (await deps.level(name)) ?? 1;
            const party = await deps.party(name), seats = party ? await seatsOf(party) : null;
            const abilities: Record<string, string> = {};
            const dungeons = await Promise.all((await listed()).map(async ({ def, levels }): Promise<Offered> => {
                const slots = slotsOf(def), modes = modesOf(def).map((mode) => {
                    const difficulty = difficultyOf(mode), rules = difficulty === "normal" ? null : def.modes?.[difficulty];
                    return { mode, locked: lockOf(def, levels, mode, { level }), level: rules?.level ?? null, gear: rules?.gearReset ?? "none" as const };
                });
                const look = await deps.look(def.map), bosses = look.bosses.map((boss) => ({ ...boss, abilities: boss.abilities.map(({ name: ability, text }) => { abilities[ability] = text; return ability; }) }));
                return { id: def.id, name: def.name, type: def.type, levels, slots, filled: seats && rolesIn(seatParty(seats, slots) ?? seats), refused: seats && misfit(seats, slots), modes, picture: look.picture, bosses };
            }));
            const modes = FINDER_MODES.filter((mode) => dungeons.some((one) => one.modes.some((each) => each.mode === mode)));
            return { roles: rolesOpen(own), role: own, party: party?.members.length ?? 0, canQueue: barred(name, party), modes: modes.map((mode) => ({ mode, label: FINDER_MODE_LABELS[mode] })), dungeons, abilities };
        },

        /** Queues a player, or the party they lead, for one dungeon or raid. What stands in the way, or null once they wait. */
        async join(name: string, wish: { role?: unknown; dungeon?: unknown }): Promise<string | null> {
            const chosen = (await listed()).find(({ def }) => def.id === wish.dungeon);
            if (!chosen) return "Choose a dungeon or raid.";
            const party = await deps.party(name), no = barred(name, party);
            if (no) return no;
            const names = party ? [party.leader, ...party.members.filter((one) => lower(one) !== lower(party.leader))] : [name];
            const seats: Entry["seats"] = [];
            for (const one of names) {
                const own = roleOfSubclass(await deps.role(one)), level = await deps.level(one);
                if (level === null) return `${capital(one)} is not online.`;
                const wished = !party && asRole(wish.role);
                if (wished && !rolesOpen(own).includes(wished)) return `Your specialization cannot fill the ${wished} role.`;
                seats.push({ name: one, role: wished || own });
                const lock = lockOf(chosen.def, chosen.levels, "lfg", { level });
                if (lock) return names.length > 1 ? `${capital(one)} cannot enter ${chosen.def.name}: ${lock}` : `${chosen.def.name}: ${lock}`;
            }
            const slots = slotsOf(chosen.def), seated = seatParty(seats, slots);
            if (!seated) return misfit(seats, slots);
            return keep.change(async (state) => {
                if (names.some((one) => ownListing(state, one))) return "Remove your listing first.";
                if (names.some((one) => busy(state, one))) return names.length > 1 ? "Someone in your party is already in the queue." : "You are already in the queue.";
                state.entries.push({ id: deps.newId(), partyId: party?.id ?? null, seats: seated, dungeonId: chosen.def.id, since: deps.now(), refill: false });
                await settle(state);
                await show(names, state);
                return null;
            });
        },

        /** The leader of a group the queue made looks for others in place of those who left. */
        async refill(name: string): Promise<string | null> {
            const party = await deps.party(name);
            const no = barred(name, party);
            if (no || !party) return no ?? "Your group has no free place.";
            const seats = await seatsOf(party);
            return keep.change(async (state) => {
                const group = state.groups.find((g) => g.partyId === party.id), slots = slotsOf(group && await defOf(group.dungeonId));
                const seated = seatParty(seats, slots);
                if (group?.mode !== "lfg" || !seated || seated.length >= groupSize(slots)) return "Your group has no free place.";
                if (party.members.some((one) => busy(state, one))) return "Your group is already in the queue.";
                state.entries.push({ id: deps.newId(), partyId: party.id, seats: seated, dungeonId: group.dungeonId, since: deps.now(), refill: true });
                await settle(state);
                await show(party.members, state);
                return null;
            });
        },

        leave: (name: string): Promise<void> => keep.change(async (state) => {
            const { out, back } = drop(state, name);
            await sayAll(back, "Someone left the queue. You keep your place.");
            await settle(state);
            await show([...out, ...back, name], state);
        }),

        async ready(name: string, id: unknown, ready: boolean): Promise<void> {
            const made = await keep.change(async (state): Promise<Match | null> => {
                const result = answer(state, id, name, ready);
                if (result.kind === "none") await show([name], state);
                else if (result.kind === "waiting") await show(namesOf(result.match), state);
                else if (result.kind === "made") return (await make(state, result.match)) ? result.match : null;
                else {
                    const out = result.out.flatMap((entry) => entry.seats.map((seat) => seat.name)), names = namesOf(result.match);
                    await sayAll(names.filter((one) => !out.includes(one)), "Someone was not ready. You keep your place in the queue.");
                    await sayAll(out.filter((one) => lower(one) !== lower(name)), `${capital(name)} was not ready. Your party left the queue.`);
                    await settle(state);
                    await show(names, state);
                }
                return null;
            });
            // (once the group is kept: the way in asks what it was made for. Whoever was on their way already stays where they are)
            if (made) await Promise.all(made.entries.filter((entry) => !entry.refill).flatMap((entry) => entry.seats).map((seat) =>
                Promise.resolve(deps.enter(seat.name, made.dungeonId)).catch((error) => log.error(`The group finder could not take ${seat.name} to dungeon #${made.dungeonId}: ${error}`))));
        },

        /** A player of an Easy group goes back into its instance. */
        async enter(name: string): Promise<string | null> {
            const party = await deps.party(name), group = party && (await keep.read()).groups.find((one) => one.partyId === party.id);
            if (group?.mode !== "lfg") return "You are in no group from the queue.";
            await deps.enter(name, group.dungeonId);
            return null;
        },

        /** A party changed: whoever waited as something else waits no longer. */
        async partyChanged(names: string[]): Promise<void> {
            if (!names.length) return;
            const held = await keep.read();
            if (!held.entries.length && !held.matches.length && !held.groups.length && !held.listings.length) return;
            await keep.change(async (state) => {
                const told = new Set(names);
                for (const name of names) {
                    const entry = entryOf(state, name) ?? matchOf(state, name)?.entries.find((e) => e.seats.some((seat) => lower(seat.name) === lower(name)));
                    if (!entry) continue;
                    const party = await deps.party(name), now = (party?.members ?? [name]).map(lower).sort().join(), then = entry.seats.map((seat) => lower(seat.name)).sort().join();
                    if ((party?.id ?? null) === entry.partyId && now === then) continue;
                    const { out, back } = drop(state, name);
                    await sayAll(out, "Your party changed, so you left the queue.");
                    for (const one of [...out, ...back]) told.add(one);
                }
                for (const one of await board.partyChanged(state, names)) told.add(one);
                const changed = new Set(names.map(lower));
                for (const group of [...state.groups]) {
                    const party = await deps.partyById(group.partyId);
                    if (party && ![...group.members, ...party.members].some((one) => changed.has(lower(one)))) continue;
                    for (const one of [...group.members, ...(party?.members ?? [])]) told.add(one);
                    if (party) group.members = party.members;
                    else state.groups = state.groups.filter((other) => other !== group);
                }
                await settle(state);
                await show(told, state);
            });
        },

        /** What a party's group was made for, at this dungeon's door: the queue's its difficulty and size, a listed one's neither, as it goes by its leader's choice. Undefined when the finder made none for it. */
        async madeFor(partyId: number | null, dungeonId: number): Promise<{ mode?: DungeonMode; size?: DungeonSize } | undefined> {
            const group = partyId ? (await keep.read()).groups.find((one) => one.partyId === partyId && one.dungeonId === dungeonId) : undefined, def = group && await defOf(dungeonId);
            if (!group || !def) return undefined;
            return group.mode === "lfg" ? { mode: difficultyOf(group.mode), size: largestSize(def) } : {};
        },

        /** Now and then: answers that did not come, players who are gone, and groups that are done. */
        async tick(): Promise<void> {
            const held = await keep.read(), look = deps.now() - looked >= LOOK_MS;
            if (!held.matches.some((match) => deps.now() >= match.until) && !(look && (held.groups.length || waitingIn(held).length))) return;
            if (look) looked = deps.now();
            await keep.change(async (state) => {
                for (const { match, out } of expire(state, deps.now())) {
                    const gone = out.flatMap((entry) => entry.seats.map((seat) => seat.name)), names = namesOf(match);
                    await sayAll(gone, "You were not ready in time and left the queue.");
                    await sayAll(names.filter((one) => !gone.includes(one)), "Someone was not ready. You keep your place in the queue.");
                    await show(names, state);
                }
                await settle(state);
                if (!look) return;
                const there = new Set((await Promise.all(waitingIn(state).map(async (name) => ((await deps.online(name)) === false ? null : name)))).filter((name): name is string => name !== null));
                for (const name of goneTooLong(state, there, deps.now(), deps.rules().awayMs)) {
                    state.listings = state.listings.filter((listing) => lower(listing.name) !== lower(name));
                    for (const listing of state.listings) listing.asks = listing.asks.filter((ask) => lower(ask.name) !== lower(name));
                    const { out, back } = drop(state, name);
                    await sayAll(out, `${capital(name)} is gone. Your party left the queue.`);
                    await show([...out, ...back], state);
                }
                await settle(state);
                const over: Group[] = [];
                for (const group of state.groups) {
                    const party = await deps.partyById(group.partyId);
                    const members = new Set((party?.members ?? []).map(lower));
                    const done = party && (await deps.copies(group.dungeonId)).some((copy) => copy.cleared && modeOf(copy) === difficultyOf(group.mode) && copy.entered.some((name) => members.has(lower(name))));
                    if (!party || done) over.push(group);
                }
                if (over.length) {
                    state.groups = state.groups.filter((group) => !over.includes(group));
                    state.listings = state.listings.filter((listing) => !over.some((group) => group.partyId === listing.partyId));
                    for (const group of over) await show(group.members, state);
                }
            });
        },
    };
}
export type Finder = ReturnType<typeof createFinder>;
