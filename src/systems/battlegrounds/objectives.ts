import type { Battleground, PlaceKind } from "./types";

/** A kind of place there is to fight for: how many, the reinforcements one is worth (`every`: seconds), and where the first of them is. `head`: the commander's, to show instead of the place. */
export interface Objective<Head> { kind: PlaceKind; count: number; worth: number; every: number; x: number; y: number; head: Head | null }

/** In the order they are told of: what decides the battle first. */
const FOUGHT_FOR: readonly PlaceKind[] = ["commander", "captain", "tower", "graveyard", "supply"];

export function objectivesOf<Head>(def: Battleground, headOf: (creature: number) => Head | null): Array<Objective<Head>> {
    const { captainCost, towerCost, supplyGain, supplySeconds } = def.rules, worth: Partial<Record<PlaceKind, number>> = { captain: captainCost, tower: towerCost, supply: supplyGain };
    return FOUGHT_FOR.flatMap((kind) => {
        const here = def.places.filter((place) => place.kind === kind), first = here[0];
        if (!first) return [];
        const head = kind === "commander" && first.creature ? headOf(first.creature) : null;
        return [{ kind, count: here.length, worth: worth[kind] ?? 0, every: kind === "supply" ? supplySeconds : 0, x: first.x, y: first.y, head }];
    });
}
