import { beforeEach, describe, expect, test } from "bun:test";
import { memoryCopyBook } from "../systems/dungeons/copybook";
import { decideEntry } from "../systems/dungeons/rules";
import { parseModes } from "../systems/dungeons/modes";
import type { CopyRecord, DungeonDef } from "../systems/dungeons/types";
import { clearFinder, createFinder, finderKeep, type FinderDeps, type FinderParty, type FinderStatus } from "../systems/finder";
import { answer, emptyState, expire, makeMatches, roleOfSubclass, seatParty, type Entry, type FinderRole } from "../systems/finder/queue";

const SLOTS = { tank: 1, healer: 1, damage: 3 };
const T = "tank" as const, H = "healer" as const, D = "damage" as const;
let seq = 0;
const entry = (roles: FinderRole[], more: Partial<Entry> = {}): Entry => {
  const id = `e${++seq}`;
  return { id, partyId: null, seats: roles.map((role, i) => ({ name: `${id}-${i}`, role })), dungeonId: 1, since: seq, refill: false, ...more };
};
const match = (entries: Entry[]) => {
  const state = { ...emptyState(), entries };
  return { state, made: makeMatches(state, () => SLOTS, 1000, 500, () => `m${++seq}`) };
};
const five = () => [entry([T]), entry([H]), entry([D]), entry([D]), entry([D])];

describe("the finder's queue", () => {
  test("one tank, one healer and three damage dealers are a group; four of them are not", () => {
    expect(match(five()).made).toHaveLength(1);
    expect(match(five().slice(1)).made).toHaveLength(0);
    expect(match([entry([T]), entry([T]), entry([H]), entry([D]), entry([D])]).made).toHaveLength(0);
  });

  test("whoever waited longest goes first and the others wait on", () => {
    const early = entry([D]), late = entry([D]);
    const { state, made } = match([late, ...five(), early].sort((a, b) => b.since - a.since));
    expect(made[0]!.entries).toContain(early);
    expect(state.entries).toHaveLength(2);
  });

  test("parties stay together, and one that does not fit is passed over", () => {
    const pair = entry([T, H]), clash = entry([T, D]);
    const { state, made } = match([clash, pair, entry([D]), entry([D]), entry([D])]);
    expect(made).toHaveLength(1);
    expect(made[0]!.entries).toContain(pair);
    expect(state.entries).toEqual([clash]);
  });

  test("only players who want the same dungeon are put together", () => {
    const [t, h, a, b, c] = five();
    c!.dungeonId = 2;
    expect(match([t!, h!, a!, b!, c!]).made).toHaveLength(0);
    c!.dungeonId = 1;
    expect(match([t!, h!, a!, b!, c!]).made[0]!.dungeonId).toBe(1);
  });

  test("two groups that look for more are not made one, and a group that looks for more is not asked again", () => {
    const one = entry([T, D, D], { refill: true, partyId: 1 }), other = entry([H, D], { refill: true, partyId: 2 });
    expect(match([one, other]).made).toHaveLength(0);
    const { made } = match([one, entry([H, D])]);
    expect(made[0]!.accepted).toEqual(one.seats.map((seat) => seat.name));
  });

  test("whoever is not ready leaves with their party; the others keep their place", () => {
    const entries = [entry([T, D]), entry([H]), entry([D]), entry([D])];
    const { state, made } = match(entries);
    expect(answer(state, made[0]!.id, entries[1]!.seats[0]!.name, true).kind).toBe("waiting");
    expect(answer(state, made[0]!.id, "a stranger", true).kind).toBe("none");
    expect(answer(state, made[0]!.id, entries[0]!.seats[1]!.name, false).kind).toBe("declined");
    expect(state.entries).toEqual(entries.slice(1));
    expect(state.entries.map((one) => one.since)).toEqual(entries.slice(1).map((one) => one.since));
  });

  test("the time to answer runs out for those who did not", () => {
    const entries = five(), { state, made } = match(entries);
    for (const one of entries.slice(1)) answer(state, made[0]!.id, one.seats[0]!.name, true);
    expect(expire(state, 1499)).toHaveLength(0);
    expect(expire(state, 1500)[0]!.out).toEqual([entries[0]!]);
    expect(state.entries).toEqual(entries.slice(1));
  });

  test("a full queue of one role is quick to go through", () => {
    const crowd = Array.from({ length: 1500 }, () => entry([D], { dungeonId: 3 }));
    const start = performance.now();
    expect(match([...crowd, entry([T], { dungeonId: 3 })]).made).toHaveLength(0);
    expect(performance.now() - start).toBeLessThan(500);
  });

  test("a party takes the places of its roles, and a second tank deals damage", () => {
    const member = (name: string, role: FinderRole) => ({ name, role });
    expect(seatParty([member("a", T), member("b", T), member("c", H)], SLOTS)!.map((seat) => seat.role)).toEqual([T, D, H]);
    expect(seatParty([D, D, D, D].map((role, i) => member(`${i}`, role)), SLOTS)).toBeNull();
    expect([roleOfSubclass("Tank"), roleOfSubclass("Healer"), roleOfSubclass("Ranged damage"), roleOfSubclass(null)]).toEqual([T, H, D, D]);
  });
});

const dungeon = (id: number): DungeonDef => ({
  id, name: `Dungeon ${id}`, map: `d${id}`, type: "dungeon", sizes: [5], multipliers: {}, entranceX: 0, entranceY: 0, enabled: true,
  modes: parseModes({ heroic: { enabled: true, minLevel: 50 }, mythic: { enabled: true, minLevel: 50 } }),
} as unknown as DungeonDef);

/** A realm in memory: who is there, what they are, and their parties. */
function realm() {
  const roles: Record<string, string> = { tom: "Tank", hal: "Healer", dan: "Melee damage", dot: "Ranged damage", dee: "Ranged damage", dov: "Melee damage", hew: "Healer" };
  const levels: Record<string, number> = {};
  const away = new Set<string>(), told: Record<string, FinderStatus> = {}, said: Array<[string, string]> = [];
  let groups: FinderParty[] = [], next = 1, now = 0;
  const copies: CopyRecord[] = [], freed: unknown[] = [], entered: Array<[string, number]> = [];
  const deps: FinderDeps = {
    now: () => now, newId: () => `id${++seq}`,
    rules: () => ({ open: true, slots: SLOTS, raid: { tank: 2, healer: 2 }, readyMs: 40_000, awayMs: 60_000, levelsAbove: 3 }),
    dungeons: async () => [dungeon(1), dungeon(2), { ...dungeon(3), type: "raid", sizes: [10, 20], modes: undefined } as DungeonDef, { ...dungeon(4), enabled: false }],
    look: async (map) => ({ bosses: [{ name: "Grim", subname: "The Old", level: 9, type: "undead", head: null, abilities: [{ name: "rend", text: "Bleeds." }] }], picture: { map: { name: map, width: 1600, height: 1600 }, x: 800, y: 80 } }),
    levels: (map) => (map === "d1" ? [10, 12] : [30, 35]),
    entrance: async (def) => ({ map: "world", x: def.id * 100, y: 50 }),
    level: async (name) => (away.has(name) ? null : levels[name] ?? 50),
    role: async (name) => roles[name] ?? null,
    who: async (name) => (away.has(name) ? null : { level: levels[name] ?? 50, className: "Mage", spec: null, head: null }),
    party: async (name) => groups.find((group) => group.members.includes(name)) ?? null,
    partyById: async (id) => groups.find((group) => group.id === id) ?? null,
    online: async (name) => !away.has(name),
    tell: async (name, status) => { told[name] = structuredClone(status); },
    say: async (name, message) => { said.push([name, message]); },
    makeParty: async (entries) => {
      const ids = entries.map((one) => one.partyId).filter((id) => id !== null), members = entries.flatMap((one) => one.seats.map((seat) => seat.name));
      const old = groups.find((group) => ids.includes(group.id));
      groups = groups.filter((group) => !ids.includes(group.id));
      groups.push({ id: old?.id ?? next++, leader: old?.leader ?? members[0]!, members });
      return groups.at(-1)!.id;
    },
    copies: async () => copies,
    freePlaces: async (...args) => { freed.push(args); },
    enter: async (name, dungeonId) => { entered.push([name, dungeonId]); },
    keep: finderKeep,
  };
  const finder = createFinder(deps);
  const queue = async (...names: string[]) => {
    for (const name of names) expect(await finder.join(name, { dungeon: 1 })).toBeNull();
  };
  const allReady = async (...names: string[]) => { for (const name of names) await finder.ready(name, told[name]!.check!.match, true); };
  const setParty = (...members: string[]) => { groups.push({ id: next, leader: members[0]!, members }); return next++; };
  const lose = (name: string) => {
    groups = groups.map((group) => ({ ...group, members: group.members.filter((one) => one !== name) })).filter((group) => group.members.length > 1);
    for (const group of groups) if (!group.members.includes(group.leader)) group.leader = group.members[0]!;
  };
  return { finder, queue, allReady, setParty, lose, told, said, levels, away, copies, freed, entered, roles, pass: (ms: number) => { now += ms; } };
}

describe("the group finder", () => {
  beforeEach(clearFinder);
  const FIVE = ["tom", "hal", "dan", "dot", "dee"];

  test("five who are ready become a party and are taken inside at the normal difficulty, and nobody is named to them", async () => {
    const r = realm();
    await r.queue(...FIVE);
    expect(r.told.tom!.check).toMatchObject({ dungeonId: 1, mode: "lfg", label: "Easy", role: "tank", leftMs: 40_000, answered: false, ready: 0 });
    await r.allReady(...FIVE.slice(1));
    expect(r.told.tom!.check!.ready).toBe(4);
    expect(r.entered).toEqual([]);
    for (const name of FIVE) expect(JSON.stringify(r.told[name])).not.toMatch(/tom|hal|dan|dot|dee/);
    await r.allReady("tom");
    expect(r.entered).toEqual(FIVE.map((name) => [name, 1]));
    for (const name of FIVE) expect(r.told[name]).toMatchObject({ queue: null, check: null, group: { dungeonId: 1, mode: "lfg", entrance: null, canRefill: false, filled: SLOTS } });
    expect(await r.finder.madeFor(1, 1)).toEqual({ mode: "normal", size: 5 });
    expect(await r.finder.madeFor(1, 2)).toBeUndefined();
    expect(r.freed).toEqual([[1, FIVE, []]]);
    expect(await r.finder.enter("dan")).toBeNull();
    expect(r.entered.at(-1)).toEqual(["dan", 1]);
    expect(await r.finder.enter("dov")).toBe("You are in no group from the queue.");
  });

  test("a raid is filled to its largest size, and a party of any size that fits can queue for it", async () => {
    const r = realm(), damage = Array.from({ length: 16 }, (_, i) => `d${i}`);
    Object.assign(r.roles, { tim: "Tank" });
    r.setParty("tom", ...damage.slice(0, 9));
    expect(await r.finder.join("tom", { dungeon: 1 })).toBe("Your party is too large for a group of 5.");
    for (const name of ["tom", "tim", "hal", "hew", ...damage.slice(9)]) expect(await r.finder.join(name, { dungeon: 3 })).toBeNull();
    expect(r.told.tom!.check!.slots).toEqual({ tank: 2, healer: 2, damage: 16 });
    await r.allReady("tom", "tim", "hal", "hew", ...damage);
    expect(r.entered).toHaveLength(20);
    expect(await r.finder.madeFor(1, 3)).toEqual({ mode: "normal", size: 20 });
  });

  test("a full party is a group by itself, unless it is all damage dealers", async () => {
    const r = realm();
    r.setParty(...FIVE);
    await r.queue("tom");
    expect(r.told.dee!.check).not.toBeNull();
    const other = realm();
    clearFinder();
    Object.assign(other.roles, { hal: "Ranged damage" });
    other.setParty("dan", "dot", "dee", "hal");
    expect(await other.finder.join("dan", { dungeon: 1 })).toBe("Your party has too many damage dealers.");
  });

  test("one who is not ready leaves, the others wait on and the next in line takes the place", async () => {
    const r = realm();
    await r.queue(...FIVE);
    await r.finder.ready("dee", r.told.dee!.check!.match, false);
    expect(r.told.dee).toMatchObject({ queue: null, check: null });
    expect(r.told.tom!.queue).not.toBeNull();
    await r.queue("dov");
    expect(r.told.tom!.check).not.toBeNull();
  });

  test("only roles of the subclass, and dungeons within reach can be queued for", async () => {
    const r = realm();
    expect(await r.finder.join("dan", { role: "tank", dungeon: 1 })).toContain("tank");
    expect(await r.finder.join("dan", { dungeon: 4 })).toBe("Choose a dungeon or raid.");
    expect(await r.finder.join("dan", { dungeon: [1, 2], dungeons: [1, 2] } as any)).toBe("Choose a dungeon or raid.");
    r.levels.dan = 6;
    expect(await r.finder.join("dan", { dungeon: 1 })).toContain("level 7");
    r.levels.dan = 7;
    expect(await r.finder.join("dan", { dungeon: 1 })).toBeNull();
    expect(await r.finder.join("dan", { dungeon: 1 })).toBe("You are already in the queue.");
    const offer = await r.finder.offer("tom");
    expect(offer).toMatchObject({ role: "tank", roles: ["tank", "damage"], canQueue: null });
    expect(offer.dungeons.map((one) => one.id)).toEqual([1, 2, 3]);
    expect(offer.modes.map((one) => one.label)).toEqual(["Easy", "Normal", "Heroic", "Mythic"]);
    expect(offer.dungeons[2]).toMatchObject({ type: "raid", slots: { tank: 2, healer: 2, damage: 16 }, modes: [{ mode: "lfg" }, { mode: "normal" }] });
    expect(offer.dungeons[0]).toMatchObject({ bosses: [{ name: "Grim", level: 9, abilities: ["rend"] }], picture: { map: { name: "d1" }, x: 800 } });
    expect(r.told.dan!.queue).toMatchObject({ dungeonId: 1, name: "Dungeon 1", mode: "lfg", filled: { tank: 0, healer: 0, damage: 1 } });
  });

  test("a party is queued by its leader, and a member who may not go in keeps it out", async () => {
    const r = realm();
    r.setParty("tom", "dan");
    expect(await r.finder.join("dan", { dungeon: 1 })).toBe("Only the party leader can queue.");
    r.levels.dan = 5;
    expect(await r.finder.join("tom", { dungeon: 1 })).toContain("Dan cannot enter Dungeon 1");
    r.levels.dan = 20;
    await r.queue("tom", "hal", "dot", "dee");
    expect(r.told.dan!.check).toMatchObject({ role: "damage" });
  });

  test("a party that changes while it waits leaves the queue", async () => {
    const r = realm();
    r.setParty("tom", "dan", "dot");
    await r.queue("tom");
    r.lose("dot");
    await r.finder.partyChanged(["dot"]);
    expect(r.told.tom!.queue).toBeNull();
    expect(r.told.dan!.queue).toBeNull();
  });

  test("when someone leaves the group, its leader can look for another, who is asked alone", async () => {
    const r = realm();
    await r.queue(...FIVE);
    await r.allReady(...FIVE);
    expect(await r.finder.refill("tom")).not.toBeNull();
    r.lose("hal");
    await r.finder.partyChanged(["hal"]);
    expect(r.told.tom!.group!.canRefill).toBe(true);
    expect(r.told.dan!.group!.canRefill).toBe(false);
    expect(r.told.hal!.group).toBeNull();
    expect(await r.finder.refill("dan")).toBe("Only the party leader can queue.");
    expect(await r.finder.refill("tom")).toBeNull();
    await r.queue("hew");
    expect(r.told.hew!.check!.ready).toBe(4);
    r.entered.length = 0;
    await r.allReady("hew");
    expect(r.told.hew!.group).toMatchObject({ dungeonId: 1 });
    expect(r.entered).toEqual([["hew", 1]]);
    expect(r.freed.at(-1)).toEqual([1, ["tom", "dan", "dot", "dee", "hew"], ["tom", "dan", "dot", "dee"]]);
  });

  test("no answer in time, and a player gone too long, leave the queue", async () => {
    const r = realm();
    await r.queue(...FIVE);
    await r.finder.ready("tom", r.told.tom!.check!.match, true);
    r.pass(40_000);
    await r.finder.tick();
    expect(r.told.tom!.queue).not.toBeNull();
    expect(r.told.hal!.queue).toBeNull();
    r.away.add("tom");
    r.pass(6000);
    await r.finder.tick();
    r.pass(59_000);
    await r.finder.tick();
    expect((await r.finder.statusOf("tom")).queue).not.toBeNull();
    r.pass(6000);
    await r.finder.tick();
    expect((await r.finder.statusOf("tom")).queue).toBeNull();
  });

  test("a group is done once its dungeon is cleared", async () => {
    const r = realm();
    await r.queue(...FIVE);
    await r.allReady(...FIVE);
    r.copies.push({ key: "d1#1", dungeonId: 1, size: 5, entered: ["tom"], nodeId: null, openedAt: 0, bossTotal: 1, cleared: true, emptySince: null });
    r.pass(6000);
    await r.finder.tick();
    expect(r.told.dee!.group).toBeNull();
  });
});

describe("the group finder's list", () => {
  beforeEach(clearFinder);
  const heroic = { mode: "heroic", dungeon: 1 };
  const listed = async (as: "player" | "group", name: string, more: object = {}) => {
    const r = realm();
    expect(await r.finder.board.list(name, { as, ...heroic, ...more })).toBeNull();
    return r;
  };

  test("a player is listed for one dungeon at a time, seen by others, and put together with nobody", async () => {
    const r = await listed("player", "dan");
    for (const name of ["tom", "hal", "dot", "dee"]) expect(await r.finder.board.list(name, { as: "player", ...heroic })).toBeNull();
    await r.finder.tick();
    expect(r.entered).toEqual([]);
    expect(r.told).toEqual({});
    expect(await r.finder.board.list("dan", { as: "player", mode: "normal", dungeon: 2 })).toBeNull();
    const seen = await r.finder.board.view("dov");
    expect(seen.players.map((one) => [one.name, one.role, one.dungeonId, one.mode, one.own])).toEqual([["tom", T, 1, "heroic", false], ["hal", H, 1, "heroic", false], ["dot", D, 1, "heroic", false], ["dee", D, 1, "heroic", false], ["dan", D, 2, "normal", false]]);
    expect(await r.finder.board.view("dan")).toMatchObject({ mine: { kind: "player", dungeonId: 2, mode: "normal", leads: true } });
    await r.finder.board.unlist("dan");
    expect((await r.finder.board.view("dan")).mine).toBeNull();
  });

  test("what cannot be entered, or is not offered, cannot be listed for; nor can one who waits in the queue be", async () => {
    const r = realm();
    r.levels.dan = 20;
    expect(await r.finder.board.list("dan", { as: "player", ...heroic })).toContain("50");
    expect(await r.finder.board.list("dan", { as: "player", mode: "heroic", dungeon: 3 })).toBe("Choose a dungeon or raid.");
    expect(await r.finder.board.list("dan", { as: "player", mode: "lfg", dungeon: 1 })).toBe("Choose a difficulty.");
    expect(await r.finder.board.list("dan", { as: "player", role: "healer", mode: "normal", dungeon: 1 })).toContain("healer");
    await r.queue("tom");
    expect(await r.finder.board.list("tom", { as: "group", ...heroic })).toBe("Leave the queue first.");
    expect(await r.finder.board.list("hal", { as: "player", ...heroic })).toBeNull();
    expect(await r.finder.join("hal", { dungeon: 1 })).toBe("Remove your listing first.");
  });

  test("a player asks a group in; its leader takes them, and the group goes on in the list with its way marked", async () => {
    const r = await listed("group", "dan"), id = (await r.finder.board.view("tom")).groups[0]!.id;
    expect(await r.finder.board.ask("tom", id, "damage", true)).toBeNull();
    expect(await r.finder.board.ask("hal", id, undefined, true)).toBeNull();
    expect(r.said).toEqual([["dan", "Tom asks to join your group as a damage dealer. Open the Group Finder to answer."], ["dan", "Hal asks to join your group as a healer. Open the Group Finder to answer."]]);
    expect((await r.finder.board.view("tom")).groups[0]).toMatchObject({ name: "dan", members: 1, size: 5, asked: true });
    expect((await r.finder.board.view("tom")).asks).toEqual([]);
    expect((await r.finder.board.view("dan")).asks.map((one) => [one.name, one.role])).toEqual([["tom", D], ["hal", H]]);
    expect(await r.finder.board.reply("tom", "hal", true)).toBe("That request is no longer open.");
    expect(await r.finder.board.reply("dan", "tom", true)).toBeNull();
    await r.finder.partyChanged(["dan", "tom"]);
    expect((await r.finder.board.view("tom"))).toMatchObject({ mine: { kind: "group", leads: false }, groups: [{ members: 2, roles: { tank: 0, healer: 0, damage: 2 } }] });
    expect(r.told.tom!.group).toMatchObject({ mode: "heroic", entrance: { map: "world" }, canRefill: false });
    expect(r.entered).toEqual([]);
    expect(await r.finder.madeFor(1, 1)).toEqual({ mode: "heroic", size: 5 });
    expect(await r.finder.board.reply("dan", "hal", false)).toBeNull();
    expect(r.said.at(-1)).toEqual(["hal", "Dan declined your request to join."]);
  });

  test("a group leaves the list when it is full and keeps its way; one who joins it is no longer listed", async () => {
    const r = realm(), id = r.setParty("tom", "dan", "dot", "dee");
    expect(await r.finder.board.list("dan", { as: "group", ...heroic })).toBe("Only the party leader can list your group.");
    expect(await r.finder.board.list("tom", { as: "player", ...heroic })).toBe("You are already in a group.");
    expect(await r.finder.board.list("tom", { as: "group", ...heroic })).toBeNull();
    expect(await r.finder.board.list("hal", { as: "player", ...heroic })).toBeNull();
    expect(await r.finder.board.mayInvite("tom", "hal")).toBeNull();
    expect(await r.finder.board.mayInvite("dan", "hal")).toBe("Only the party leader can invite.");
    expect(await r.finder.board.mayInvite("tom", "dov")).toBe("That player is no longer listed.");
    const group = (await r.finder.board.view("hal")).groups[0]!;
    await r.finder.board.ask("hal", group.id, undefined, true);
    await r.finder.board.reply("tom", "hal", true);
    await r.finder.partyChanged(["tom", "dan", "dot", "dee", "hal"]);
    expect(await r.finder.board.view("hal")).toMatchObject({ mine: null, groups: [], players: [] });
    expect(r.told.hal!.group).toMatchObject({ dungeonId: 1, mode: "heroic", entrance: { x: 100 } });
    expect(await r.finder.madeFor(id, 1)).toEqual({ mode: "heroic", size: 5 });
  });

  test("a raid group is listed at the raid's largest size, and taking the listing off takes its way off too", async () => {
    const r = realm(), id = r.setParty("tom", "dan");
    expect(await r.finder.board.list("tom", { as: "group", mode: "normal", dungeon: 3 })).toBeNull();
    expect((await r.finder.board.view("hal")).groups[0]).toMatchObject({ members: 2, size: 20 });
    expect(await r.finder.madeFor(id, 3)).toEqual({ mode: "normal", size: 20 });
    await r.finder.board.unlist("dan");
    expect((await r.finder.board.view("hal")).groups).toHaveLength(1);
    await r.finder.board.unlist("tom");
    expect(await r.finder.madeFor(id, 3)).toBeUndefined();
    expect(r.told.dan!.group).toBeNull();
  });

  test("a new leader takes the listing over, and a group that breaks up leaves the list", async () => {
    const r = realm();
    r.setParty("tom", "dan", "dot");
    await r.finder.board.list("tom", { as: "group", ...heroic });
    r.lose("tom");
    await r.finder.partyChanged(["tom", "dan", "dot"]);
    expect((await r.finder.board.view("dan"))).toMatchObject({ mine: { leads: true }, groups: [{ name: "dan", members: 2 }] });
    r.lose("dot");
    await r.finder.partyChanged(["dan", "dot"]);
    expect((await r.finder.board.view("dan")).groups).toEqual([]);
  });

  test("whoever is gone too long is no longer listed, and asks no more", async () => {
    const r = await listed("group", "dan"), id = (await r.finder.board.view("tom")).groups[0]!.id;
    await r.finder.board.list("tom", { as: "player", ...heroic });
    await r.finder.board.ask("tom", id, undefined, true);
    r.away.add("tom");
    for (const ms of [6000, 61_000]) { r.pass(ms); await r.finder.tick(); }
    expect(await r.finder.board.view("dan")).toMatchObject({ players: [], asks: [], groups: [{ name: "dan" }] });
  });
});

describe("a finder group at the door", () => {
  const at = (copies: CopyRecord[], username: string) => decideEntry({
    username, party: ["tom", "hal"], leader: "tom", def: dungeon(1), copies, lockout: { windowStart: 0, used: 0 }, now: 1,
    mode: "heroic", who: { level: 50 },
  });

  test("anyone of a raid group goes in first, without being asked for a size", () => {
    const raid = { ...dungeon(3), type: "raid", sizes: [10, 20], modes: undefined } as DungeonDef;
    const first = (made: boolean) => decideEntry({ username: "hal", party: ["tom", "hal"], leader: "tom", def: raid, copies: [], lockout: { windowStart: 0, used: 0 }, now: 1, size: 20, mode: "normal", made, who: { level: 50 } });
    expect(first(true)).toEqual({ kind: "open", size: 20 });
    expect(first(false)).toMatchObject({ kind: "refuse", reason: "leader_must_open" });
  });

  test("anyone of it opens the copy without a question, and an older copy of another difficulty is not the group's", async () => {
    expect(at([], "hal")).toMatchObject({ kind: "open", mode: "heroic" });
    const book = memoryCopyBook();
    await book.put({ key: "d1#1", dungeonId: 1, size: 5, entered: ["tom"], nodeId: null, openedAt: 5, bossTotal: 1, cleared: false, emptySince: null });
    expect(at(await book.list(1), "hal")).toMatchObject({ kind: "open", mode: "heroic" });
    await book.put({ key: "d1#2", dungeonId: 1, size: 5, entered: ["tom"], nodeId: null, openedAt: 4, bossTotal: 1, cleared: false, emptySince: null, mode: "heroic" });
    expect(at(await book.list(1), "hal")).toMatchObject({ kind: "join", copy: { key: "d1#2" } });
  });
});
