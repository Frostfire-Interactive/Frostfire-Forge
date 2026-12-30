import { describe, expect, test } from "bun:test";
import { countOf, died, enter, fighterOf, finish, flagRefusal, graveyardFor, healed, hit, leave, openMatch, partOf, slain, stateOf, tick, useFlag, type Match } from "../systems/battlegrounds/match";
import { accept, divide, drop, emptyQueue, endBattle, expire, newBattle, refill, startBattle, type Entry, type QueueState, type Running } from "../systems/battlegrounds/queue";
import { allies, callTruce, clearSide, forgetMatch, friendlyCreature, setSide } from "../systems/battlegrounds/sides";
import { battleRole, gearFor } from "../systems/battlegrounds/gear";
import { objectivesOf } from "../systems/battlegrounds/objectives";
import { DEFAULT_REWARDS, DEFAULT_RULES, type Battleground, type BattleRole, type GearOffer, type Place, type Side } from "../systems/battlegrounds/types";

const place = (id: string, kind: Place["kind"], side: Side | null, x: number, more: Partial<Place> = {}): Place => ({ id, name: id, kind, side, x, y: 0, ...more });
const field = (rules = {}): Battleground => ({
    id: 1, name: "Field", map: "field", description: "", enabled: true, neutralParticle: null, gear: [], consumables: [],
    sides: [{ name: "North", color: "#0000ff", particle: null, guard: null }, { name: "South", color: "#ff0000", particle: null, guard: null }],
    rules: { ...DEFAULT_RULES, reinforcements: 100, ...rules }, rewards: DEFAULT_REWARDS,
    places: [
        place("camp0", "camp", 0, 0, { rise: { x: 0, y: 0 } }), place("camp1", "camp", 1, 1000, { rise: { x: 1000, y: 0 } }),
        place("gy0", "graveyard", 0, 300, { rise: { x: 300, y: 0 } }), place("mid", "graveyard", null, 500, { rise: { x: 500, y: 0 } }),
        place("tower0", "tower", 0, 200), place("mine1", "supply", 1, 800),
        place("captain0", "captain", 0, 150, { creature: 1 }), place("lord1", "commander", 1, 950, { creature: 2 }),
    ],
});
const S = 1000;
function fight(rules = {}): Match {
    const match = openMatch("m", field(rules), 0);
    for (const name of ["Ann", "Abe"]) enter(match, name, 0, 1);
    for (const name of ["Bob", "Bea"]) enter(match, name, 1, 1);
    expect(tick(match, 120 * S)).toEqual([{ kind: "started" }]);
    return match;
}
const T = 120 * S;

describe("a battle", () => {
    test("waits behind the gates, then starts", () => {
        const match = openMatch("m", field(), 0);
        enter(match, "Ann", 0, 0);
        expect(tick(match, 119 * S)).toEqual([]);
        expect(flagRefusal(match, "Ann", "mid")).toBe("The battle has not started.");
        expect(died(match, "Ann", null, 1)).toEqual([]);
        tick(match, 120 * S);
        expect(match.phase).toBe("fighting");
        expect(flagRefusal(match, "Ann", "mid")).toBeNull();
    });
    test("a flag is contested first, then taken", () => {
        const match = fight();
        expect(useFlag(match, "ann", "mid", T)[0]).toMatchObject({ kind: "contested", side: 0, by: "Ann" });
        expect(flagRefusal(match, "Abe", "mid")).toBe("Your side is taking this already.");
        expect(tick(match, T + 179 * S).filter((n) => n.kind === "taken")).toEqual([]);
        expect(tick(match, T + 180 * S)).toContainEqual(expect.objectContaining({ kind: "taken", side: 0 }));
        expect(stateOf(match, "mid").owner).toBe(0);
    });
    test("the side that had it takes it back at once; the other side takes a neutral one over", () => {
        const match = fight();
        useFlag(match, "Bob", "gy0", T);
        expect(useFlag(match, "Ann", "gy0", T + S)[0]).toMatchObject({ kind: "defended", side: 0 });
        expect(stateOf(match, "gy0")).toMatchObject({ owner: 0, contestedBy: null });
        useFlag(match, "Ann", "mid", T);
        expect(useFlag(match, "Bob", "mid", T + 100 * S)[0]).toMatchObject({ kind: "contested", side: 1 });
        tick(match, T + 200 * S);
        expect(stateOf(match, "mid").owner).toBeNull();
        tick(match, T + 280 * S);
        expect(stateOf(match, "mid").owner).toBe(1);
    });
    test("a tower is destroyed for good and costs its side", () => {
        const match = fight({ idleSeconds: 0 });
        expect(flagRefusal(match, "Ann", "tower0")).toBe("Your side has this already.");
        useFlag(match, "Bob", "tower0", T);
        expect(tick(match, T + 180 * S).map((n) => n.kind)).toEqual(["destroyed", "low", "rise"]);
        expect(match.reinforcements).toEqual([40, 100]);
        expect(flagRefusal(match, "Ann", "tower0")).toBe("tower0 is destroyed.");
    });
    test("supplies come to who has the place, not while it is contested", () => {
        const match = fight();
        for (let t = 0; t <= 90; t++) tick(match, T + t * S);
        expect(match.reinforcements[1]).toBe(102);
        useFlag(match, "Ann", "mine1", T + 91 * S);
        for (let t = 91; t <= 270; t++) tick(match, T + t * S);
        expect(match.reinforcements[1]).toBe(102);
        for (let t = 271; t <= 320; t++) tick(match, T + t * S);
        expect(match.reinforcements).toEqual([101, 102]);
    });
    test("deaths cost reinforcements, and none left is lost", () => {
        const match = fight({ reinforcements: 2 });
        hit(match, "Bea", "Ann", 50, T);
        hit(match, "Bob", "Ann", 70, T + S);
        hit(match, "Abe", "Ann", 70, T + S);
        expect(died(match, "Ann", "Bob", T + 2 * S)).toEqual([]);
        expect(fighterOf(match, "bob")).toMatchObject({ kills: 1, damage: 70, assists: 0 });
        expect(fighterOf(match, "bea")).toMatchObject({ kills: 0, assists: 1 });
        expect(fighterOf(match, "abe")).toMatchObject({ damage: 0, assists: 0 });
        expect(died(match, "Abe", null, T + 3 * S)).toEqual([{ kind: "over", winner: 1 }]);
        expect(died(match, "Abe", null, T + 4 * S)).toEqual([]);
        expect(tick(match, T + 62 * S)).toEqual([]);
        expect(tick(match, T + 63 * S)).toEqual([{ kind: "close" }]);
    });
    test("the captain costs reinforcements once, the commander the battle", () => {
        const match = fight();
        expect(slain(match, "captain0", T).map((n) => n.kind)).toEqual(["slain", "low"]);
        expect(slain(match, "captain0", T)).toEqual([]);
        expect(match.reinforcements[0]).toBe(20);
        expect(slain(match, "lord1", T)).toContainEqual({ kind: "over", winner: 0 });
    });
    test("the time runs out: more reinforcements win, as many are a draw", () => {
        const a = fight(), b = fight();
        died(a, "Ann", null, T);
        for (const [match, winner] of [[a, 1], [b, null]] as const) {
            for (const one of match.fighters.values()) one.active = T + 2700 * S;
            match.places.get("mine1")!.owner = null;
            expect(tick(match, T + 2700 * S)).toContainEqual({ kind: "over", winner });
        }
    });
    test("a side with nobody left loses after a minute", () => {
        const match = fight();
        leave(match, "Bob", true, T);
        leave(match, "Bea", false, T);
        tick(match, T + S);
        expect(tick(match, T + 60 * S).some((n) => n.kind === "over")).toBe(false);
        expect(tick(match, T + 61 * S)).toContainEqual({ kind: "over", winner: 0 });
        expect(countOf(match, 1)).toBe(1);
    });
    test("the dead rise at the nearest graveyard of their side that is not contested, else at the camp", () => {
        const match = fight();
        expect(graveyardFor(match, 0, { x: 600, y: 0 })?.place).toBe("gy0");
        useFlag(match, "Bob", "gy0", T);
        expect(graveyardFor(match, 0, { x: 600, y: 0 })?.place).toBe("camp0");
        expect(graveyardFor(match, 1, { x: 600, y: 0 })?.place).toBe("camp1");
        const rises = Array.from({ length: 91 }, (_, t) => tick(match, T + t * S)).flat().filter((n) => n.kind === "rise");
        expect(rises).toHaveLength(3);
    });
    test("who stands idle is named", () => {
        const match = fight();
        fighterOf(match, "Ann")!.active = T + 100 * S;
        const idle = tick(match, T + 180 * S).flatMap((n) => (n.kind === "idle" ? [n.name] : []));
        expect(idle).toEqual(["Abe", "Bob", "Bea"]);
    });
    test("who won, and who had enough of a part in it: not one who came late or left", () => {
        const match = fight();
        enter(match, "Late", 0, T + 990 * S);
        leave(match, "Abe", true, T + 900 * S);
        healed(match, "Bea", 30);
        finish(match, 0, T + 1000 * S);
        const part = (name: string) => { const { won, earned } = partOf(match, name, T + 1000 * S); return [won, earned]; };
        expect([part("Ann"), part("Bob"), part("Late"), part("Abe")]).toEqual([[true, true], [false, true], [true, false], [true, false]]);
        expect(fighterOf(match, "Bea")!.healing).toBe(30);
    });
});

let made = 0;
const entry = (role: BattleRole = "damage", players = 1, since = made): Entry =>
    ({ id: `${++made}`, partyId: players > 1 ? made : null, players: Array.from({ length: players }, (_, i) => ({ name: `p${made}_${i}`, role: i ? "damage" : role })), battlegrounds: [1], since });
const sizes = { teamSize: 40, minPlayers: 10 };
const running = (): Running => ({ id: "m", battleground: 1, key: "field~1", node: null, open: true, seats: [] });
const start = (state: QueueState) => {
    const taken = newBattle(state, 1, sizes)!, match = running();
    startBattle(state, match, taken, 60);
    return { taken, match };
};

describe("the gear of a win", () => {
    const piece = (item: string, className: string | null, role: BattleRole | null): GearOffer => ({ item, className, role, label: "" });
    const gear = [piece("Hood", "Priest", "damage"), piece("Cowl", "Priest", "healer"), piece("Robe", "Priest", "healer"), piece("Axe", "Demon", "tank"), piece("Ring", null, null)];
    const healer = { className: "priest", role: battleRole("Healer") }, names = (list: GearOffer[]) => list.map((one) => one.item);
    test("for the player's class and role, or the class when it has none for the role", () => {
        expect(names(gearFor(gear, healer))).toEqual(["Cowl", "Robe", "Ring"]);
        expect(names(gearFor(gear.slice(0, 3), { className: "Priest", role: "tank" }))).toEqual(["Hood", "Cowl", "Robe"]);
        expect(names(gearFor(gear, { className: "", role: "damage" }))).toEqual(["Ring"]);
    });
});

describe("the queue", () => {
    test("a battle needs enough for both sides", () => {
        const state = { ...emptyQueue(), entries: Array.from({ length: 19 }, () => entry()) };
        expect(newBattle(state, 1, sizes)).toBeNull();
        state.entries.push(entry());
        expect(newBattle(state, 1, sizes)!.size).toBe(20);
        expect(newBattle(state, 2, sizes)).toBeNull();
    });
    test("sides are even in number, healers and tanks", () => {
        const entries = [...Array.from({ length: 11 }, () => entry("healer")), ...Array.from({ length: 5 }, () => entry("tank")), ...Array.from({ length: 64 }, () => entry())];
        const { teams } = divide(entries, 40);
        const count = (side: Side, role: BattleRole) => teams[side].filter((one) => one.role === role).length;
        expect(teams.map((team) => team.length)).toEqual([40, 40]);
        expect(Math.abs(count(0, "healer") - count(1, "healer"))).toBeLessThanOrEqual(1);
        expect(Math.abs(count(0, "tank") - count(1, "tank"))).toBeLessThanOrEqual(1);
    });
    test("a party is never split, and the last alone waits when one side is ahead", () => {
        const party = entry("healer", 5), state = { ...emptyQueue(), entries: [party, ...Array.from({ length: 16 }, () => entry())] };
        const { taken } = start(state);
        const per = [0, 1].map((side) => [...taken].filter(([, s]) => s === side).reduce((n, [e]) => n + e.players.length, 0));
        expect(per).toEqual([10, 10]);
        expect(new Set(state.invites.filter((one) => party.players.some((p) => p.name === one.name)).map((one) => one.side)).size).toBe(1);
        expect(state.entries).toHaveLength(1);
    });
    test("free places are filled on the smaller side, up to a full side", () => {
        const state = { ...emptyQueue(), entries: Array.from({ length: 20 }, () => entry()) };
        const { match } = start(state);
        for (const invite of [...state.invites]) if (invite.side === 0) accept(state, invite.name);
        expect(expire(state, 60)).toHaveLength(10);
        state.entries.push(...Array.from({ length: 100 }, () => entry()));
        const asked = refill(state, match, sizes, 200);
        expect(asked).toHaveLength(70);
        expect(match.seats.length + state.invites.length).toBe(80);
        expect(state.invites.filter((one) => one.side === 1)).toHaveLength(40);
    });
    test("whoever leaves takes their party out of the queue, but nobody else once they are asked", () => {
        const state = { ...emptyQueue(), entries: [entry("tank", 3)] };
        expect(drop(state, state.entries[0]!.players[1]!.name.toUpperCase())).toHaveLength(3);
        state.entries = Array.from({ length: 20 }, () => entry());
        start(state);
        expect(drop(state, state.invites[0]!.name)).toHaveLength(1);
        expect(state.invites).toHaveLength(19);
        expect(endBattle(state, "m")).toHaveLength(19);
        expect(state.running).toEqual([]);
    });
});

test("sides are friend and foe until the battle is over", () => {
    setSide("Ann", "m", 0); setSide("Abe", "m", 0); setSide("Bob", "m", 1); setSide("Cat", "n", 0);
    expect([allies("ann", "ABE"), allies("Ann", "Bob"), allies("Ann", "Cat"), allies("Ann", "Zoe")]).toEqual([true, false, null, null]);
    expect([friendlyCreature("Ann", 0), friendlyCreature("Bob", 0), friendlyCreature("Bob", undefined)]).toEqual([true, false, false]);
    callTruce("m");
    expect([allies("Ann", "Bob"), friendlyCreature("Bob", 0)]).toEqual([true, true]);
    clearSide("Ann", "other");
    expect(allies("Ann", "Abe")).toBe(true);
    for (const id of ["m", "n"]) forgetMatch(id);
    expect(allies("Ann", "Abe")).toBeNull();
});

test("the objectives of a battleground: each kind of place once, with what one is worth, and the commander's head", () => {
    const told = objectivesOf(field({ captainCost: 80, towerCost: 60, supplyGain: 2, supplySeconds: 45 }), (creature) => `head ${creature}`);
    expect(told.map(({ kind, count, worth, every, head }) => [kind, count, worth, every, head])).toEqual([
        ["commander", 1, 0, 0, "head 2"], ["captain", 1, 80, 0, null], ["tower", 1, 60, 0, null], ["graveyard", 2, 0, 0, null], ["supply", 1, 2, 45, null],
    ]);
    expect(objectivesOf({ ...field(), places: [] }, () => null)).toEqual([]);
});
