import type { Side } from "./types";

/**
 * Which side the players in a battle on this node are on, by name. Friend and foe is asked with a name everywhere
 * (socket/partystate.ts inParty), so this is the one thing that makes a battle's sides count for every spell, area, link,
 * minion and hidden player: those of one side are to each other what a party is.
 */
const sides = new Map<string, { match: string; side: Side; truce: boolean }>();
const key = (name: unknown) => String(name ?? "").toLowerCase();

export function setSide(name: string, match: string, side: Side): void {
    sides.set(key(name), { match, side, truce: truces.has(match) });
}
export function clearSide(name: string, match?: string): void {
    if (match === undefined || sides.get(key(name))?.match === match) sides.delete(key(name));
}

const truces = new Set<string>();
/** The battle is over: nobody in it can be hurt by anybody in it. */
export function callTruce(match: string): void {
    truces.add(match);
    for (const one of sides.values()) if (one.match === match) one.truce = true;
}
export function forgetMatch(match: string): void {
    truces.delete(match);
    for (const [name, one] of sides) if (one.match === match) sides.delete(name);
}

export const sideOf = (name: unknown): Side | null => sides.get(key(name))?.side ?? null;
export const matchIdOf = (name: unknown): string | null => sides.get(key(name))?.match ?? null;

/** Whether two players in one battle are on one side; null when they are not in one together, and their party decides. */
export function allies(a: unknown, b: unknown): boolean | null {
    if (sides.size === 0) return null;
    const one = sides.get(key(a)), other = sides.get(key(b));
    if (!one || !other || one.match !== other.match) return null;
    return one.side === other.side || one.truce;
}

/** Whether a creature that belongs to a side is no foe of a player: it is of their side, or the battle is over. */
export function friendlyCreature(name: unknown, creatureSide: Side | undefined): boolean {
    if (creatureSide === undefined) return false;
    const one = sides.get(key(name));
    return !one || one.truce || one.side === creatureSide;
}

/** The map on which staff watch a battle, by name: they are hidden there, from the moment they come in again after a lost connection. */
const watching = new Map<string, string>();
export function setWatching(username: string, map: string | null): void {
    if (map) watching.set(username.toLowerCase(), map);
    else watching.delete(username.toLowerCase());
}
export const watchesOn = (username: string, map: string): boolean => watching.get(username.toLowerCase()) === map.replace(/\.json$/, "");
