import { FLAG_KINDS, SIDES, otherSide, type Battleground, type Place, type Side, type Spot } from "./types";

/** One battle: who fights in it, who has which place, and what is left of each side. Pure: the time is given, and what follows is answered as news for the caller to act on. */

export type Phase = "preparing" | "fighting" | "over";

export interface PlaceState {
    owner: Side | null;
    /** The side that used its flag, until `until`; the place helps nobody meanwhile. */
    contestedBy: Side | null; until: number;
    destroyed: boolean;
}
export interface Fighter {
    name: string; side: Side;
    kills: number; deaths: number; assists: number; damage: number; healing: number; flags: number;
    /** When they came in (ms), 0 while they are not here, and how long they were here before that. */
    since: number; here: number;
    /** When they last did something. */
    active: number;
    /** They went on their own: no reward, and their place is free. */
    left: boolean;
}
export interface Match {
    id: string; def: Battleground; phase: Phase;
    /** When it opened, when the fight started, and when the phase ends (ms). */
    openedAt: number; startedAt: number; until: number;
    reinforcements: [number, number];
    places: Map<string, PlaceState>;
    fighters: Map<string, Fighter>;
    winner: Side | null;
    /** When the dead next rise, and when each supply place next gives. */
    riseAt: number; supplyAt: Map<string, number>;
    /** Since when a side has had nobody here. */
    emptySince: [number, number];
    /** Who hurt whom lately: by victim, the attackers and when. */
    hurt: Map<string, Map<string, number>>;
}

export type News =
    | { kind: "started" }
    | { kind: "contested"; place: Place; side: Side; by: string }
    /** The side that had a place has it back before it was lost. */
    | { kind: "defended"; place: Place; side: Side; by: string }
    | { kind: "taken"; place: Place; side: Side }
    | { kind: "destroyed"; place: Place; side: Side }
    | { kind: "slain"; place: Place; side: Side }
    | { kind: "low"; side: Side; left: number }
    | { kind: "rise" }
    | { kind: "idle"; name: string }
    | { kind: "over"; winner: Side | null }
    | { kind: "close" };

/** A hit counts as a part in a kill for this long. */
const ASSIST_MS = 15_000;
/** A side with nobody left has lost after this long. */
const EMPTY_MS = 60_000;
/** What is said when a side has this many reinforcements left. */
const LOW = [100, 50, 10];

const key = (name: string) => name.toLowerCase();
export const placeOf = (match: Match, id: unknown): Place | undefined => match.def.places.find((place) => place.id === id);
export const stateOf = (match: Match, id: string): PlaceState => match.places.get(id)!;
export const fighterOf = (match: Match, name: string): Fighter | undefined => match.fighters.get(key(name));
export const hasFlag = (place: Place): boolean => FLAG_KINDS.includes(place.kind);

export function openMatch(id: string, def: Battleground, now: number): Match {
    return {
        id, def, phase: "preparing", openedAt: now, startedAt: 0, until: now + def.rules.prepareSeconds * 1000,
        reinforcements: [def.rules.reinforcements, def.rules.reinforcements],
        places: new Map(def.places.map((place) => [place.id, { owner: place.side, contestedBy: null, until: 0, destroyed: false }])),
        fighters: new Map(), winner: null, riseAt: 0, supplyAt: new Map(), emptySince: [0, 0], hurt: new Map(),
    };
}

/** How many of a side are in the battle or expected back in it. */
export const countOf = (match: Match, side: Side): number => [...match.fighters.values()].filter((one) => one.side === side && !one.left).length;
const presentOf = (match: Match, side: Side): number => [...match.fighters.values()].filter((one) => one.side === side && one.since > 0).length;

/** A player comes in, or back. */
export function enter(match: Match, name: string, side: Side, now: number): Fighter {
    let one = fighterOf(match, name);
    if (!one) match.fighters.set(key(name), (one = { name, side, kills: 0, deaths: 0, assists: 0, damage: 0, healing: 0, flags: 0, since: 0, here: 0, active: now, left: false }));
    if (!one.since) one.since = now;
    one.active = now;
    one.left = false;
    return one;
}

/** A player is gone: `left` when they will not be back. */
export function leave(match: Match, name: string, left: boolean, now: number): void {
    const one = fighterOf(match, name);
    if (!one) return;
    if (one.since) one.here += now - one.since;
    one.since = 0;
    one.left ||= left;
}

export const timeIn = (one: Fighter, now: number): number => one.here + (one.since ? now - one.since : 0);

/** Why a player cannot use a place's flag now; null when they can. */
export function flagRefusal(match: Match, name: string, id: unknown): string | null {
    const place = placeOf(match, id), one = fighterOf(match, name);
    if (!place || !one || !hasFlag(place)) return "There is no flag here.";
    if (match.phase === "preparing") return "The battle has not started.";
    if (match.phase === "over") return "The battle is over.";
    const state = stateOf(match, place.id);
    if (state.destroyed) return `${place.name} is destroyed.`;
    if (state.contestedBy === one.side) return "Your side is taking this already.";
    if (state.contestedBy === null && state.owner === one.side) return "Your side has this already.";
    return null;
}

/** A player used a place's flag. */
export function useFlag(match: Match, name: string, id: unknown, now: number): News[] {
    if (flagRefusal(match, name, id)) return [];
    const place = placeOf(match, id)!, one = fighterOf(match, name)!, state = stateOf(match, place.id);
    one.flags++;
    if (state.owner === one.side) {
        Object.assign(state, { contestedBy: null, until: 0 });
        return [{ kind: "defended", place, side: one.side, by: one.name }];
    }
    Object.assign(state, { contestedBy: one.side, until: now + match.def.rules.contestSeconds * 1000 });
    return [{ kind: "contested", place, side: one.side, by: one.name }];
}

/** Takes reinforcements from a side. */
function lose(match: Match, side: Side, amount: number, now: number): News[] {
    if (match.phase !== "fighting" || !(amount > 0)) return [];
    const before = match.reinforcements[side], after = Math.max(0, before - amount);
    match.reinforcements[side] = after;
    if (after === 0) return finish(match, otherSide(side), now);
    const passed = LOW.filter((at) => before > at && after <= at).pop();
    return passed === undefined ? [] : [{ kind: "low", side, left: after }];
}

export function finish(match: Match, winner: Side | null, now: number): News[] {
    if (match.phase === "over") return [];
    match.phase = "over";
    match.winner = winner;
    match.until = now + match.def.rules.closeSeconds * 1000;
    return [{ kind: "over", winner }];
}

/** A player hurt another: it counts for the table, and for a part in the kill. */
export function hit(match: Match, attacker: string, victim: string, amount: number, now: number): void {
    const one = fighterOf(match, attacker), other = fighterOf(match, victim);
    if (match.phase !== "fighting" || !one || !other || one.side === other.side || !(amount > 0)) return;
    one.damage += amount;
    let list = match.hurt.get(key(victim));
    if (!list) match.hurt.set(key(victim), (list = new Map()));
    list.set(key(attacker), now);
}
export function healed(match: Match, healer: string, amount: number): void {
    const one = fighterOf(match, healer);
    if (match.phase === "fighting" && one && amount > 0) one.healing += amount;
}

/** A player died. `killer` is null when no player did it. */
export function died(match: Match, name: string, killer: string | null, now: number): News[] {
    const one = fighterOf(match, name);
    if (match.phase !== "fighting" || !one) return [];
    one.deaths++;
    const by = killer ? fighterOf(match, killer) : undefined;
    if (by && by.side !== one.side) by.kills++;
    for (const [who, at] of match.hurt.get(key(name)) ?? []) {
        const helper = match.fighters.get(who);
        if (helper && helper !== by && now - at <= ASSIST_MS) helper.assists++;
    }
    match.hurt.delete(key(name));
    return lose(match, one.side, match.def.rules.deathCost, now);
}

/** The captain or commander of a place was slain. */
export function slain(match: Match, id: string, now: number): News[] {
    const place = placeOf(match, id), state = match.places.get(id);
    if (match.phase !== "fighting" || !place || !state || state.destroyed || place.side === null) return [];
    if (place.kind !== "captain" && place.kind !== "commander") return [];
    state.destroyed = true;
    const news: News[] = [{ kind: "slain", place, side: place.side }];
    return [...news, ...(place.kind === "commander" ? finish(match, otherSide(place.side), now) : lose(match, place.side, match.def.rules.captainCost, now))];
}

/** Where a dead player of a side goes: the nearest place where it can rise, its camp when no graveyard is held. */
export function graveyardFor(match: Match, side: Side, at: Spot): (Spot & { place: string }) | null {
    const open = match.def.places.filter((place) => {
        const state = stateOf(match, place.id);
        return place.kind === "graveyard" && !!place.rise && state.owner === side && state.contestedBy === null;
    });
    const camp = match.def.places.find((place) => place.kind === "camp" && place.side === side && place.rise);
    const far = (place: Place) => Math.hypot(place.rise!.x - at.x, place.rise!.y - at.y);
    const best = open.sort((a, b) => far(a) - far(b))[0] ?? camp;
    return best ? { ...best.rise!, place: best.id } : null;
}

export function tick(match: Match, now: number): News[] {
    const { rules } = match.def, news: News[] = [];
    if (match.phase === "over") return now >= match.until ? [{ kind: "close" }] : [];
    if (match.phase === "preparing") {
        if (now < match.until) return [];
        match.phase = "fighting";
        match.startedAt = now;
        match.until = now + rules.battleSeconds * 1000;
        match.riseAt = now + rules.riseSeconds * 1000;
        for (const one of match.fighters.values()) one.active = now;
        return [{ kind: "started" }];
    }
    for (const place of match.def.places) {
        const state = stateOf(match, place.id);
        if (state.contestedBy !== null && now >= state.until) {
            const side = state.contestedBy, before = state.owner;
            Object.assign(state, { contestedBy: null, until: 0 });
            if (place.kind === "tower") {
                state.destroyed = true;
                news.push({ kind: "destroyed", place, side });
                if (before !== null) news.push(...lose(match, before, rules.towerCost, now));
            } else {
                state.owner = side;
                match.supplyAt.delete(place.id);
                news.push({ kind: "taken", place, side });
            }
        }
        if (place.kind !== "supply" || state.owner === null || state.contestedBy !== null) match.supplyAt.delete(place.id);
        else {
            const due = match.supplyAt.get(place.id) ?? now + rules.supplySeconds * 1000;
            if (now >= due) match.reinforcements[state.owner] += rules.supplyGain;
            match.supplyAt.set(place.id, now >= due ? due + rules.supplySeconds * 1000 : due);
        }
    }
    if (now >= match.riseAt) {
        match.riseAt += rules.riseSeconds * 1000 * Math.max(1, Math.ceil((now - match.riseAt + 1) / (rules.riseSeconds * 1000)));
        news.push({ kind: "rise" });
    }
    if (rules.idleSeconds > 0) for (const one of match.fighters.values()) {
        if (one.since && now - one.active >= rules.idleSeconds * 1000) news.push({ kind: "idle", name: one.name });
    }
    for (const side of SIDES) {
        if (presentOf(match, side)) match.emptySince[side] = 0;
        else match.emptySince[side] ||= now;
    }
    const gone = SIDES.filter((side) => match.emptySince[side] && now - match.emptySince[side] >= EMPTY_MS);
    // (cast: `lose` above may have ended it)
    if ((match.phase as Phase) === "over") return news;
    if (gone.length) return [...news, ...finish(match, gone.length === 2 ? null : otherSide(gone[0]!), now)];
    if (now >= match.until) {
        const [a, b] = match.reinforcements;
        news.push(...finish(match, a === b ? null : a > b ? 0 : 1, now));
    }
    return news;
}

/** Whether a player won a battle that is over, and whether they had enough of a part in it. */
export function partOf(match: Match, name: string, now: number): { won: boolean; earned: boolean } {
    const one = fighterOf(match, name), { rewards } = match.def;
    const won = !!one && match.winner === one.side;
    if (!one || one.left || !match.startedAt) return { won, earned: false };
    const fought = Math.max(1, now - match.startedAt), here = Math.min(fought, timeIn(one, now));
    // (a short battle asks for no more than all of it)
    const least = Math.min(fought * 0.9, Math.max((fought * rewards.leastPercent) / 100, rewards.leastSeconds * 1000));
    return { won, earned: here >= least };
}
