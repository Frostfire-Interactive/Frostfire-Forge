import { beforeEach, describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

const own = new Map<string, string>(), kept = new Map<number, string>();
let party: { id: number; leader: string; members: string[] } | null = null;
const inside = new Set<string>(), told: Array<[string, any]> = [];
mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));
mock.module("../systems/dungeons/characterstate", () => ({ dungeonCharacters: { choice: async (name: string) => own.get(name) ?? null, setChoice: async (name: string, text: string) => { own.set(name, text); } } }));
mock.module("../systems/parties", () => ({ default: {
    getPartyId: async (name: string) => (party?.members.includes(name) ? party.id : null), getPartyLeader: async () => party!.leader, getPartyMembers: async () => party!.members,
    getDungeonChoice: async (id: number) => kept.get(id) ?? null, setDungeonChoice: async (id: number, text: string) => { kept.set(id, text); },
} }));
const { DEFAULT_MODES } = await import("../systems/dungeons/modes");
const defs: any[] = [
    { id: 1, type: "dungeon", sizes: [5], enabled: true, modes: { ...DEFAULT_MODES, heroic: { ...DEFAULT_MODES.heroic, enabled: true } } },
    { id: 2, type: "raid", sizes: [10, 20], enabled: true, modes: { heroic: { ...DEFAULT_MODES.heroic, enabled: true }, mythic: { ...DEFAULT_MODES.mythic, enabled: true } } },
    { id: 3, type: "raid", sizes: [40], enabled: false },
];
mock.module("../systems/dungeons/definitions", () => ({ dungeonDefs: { all: async () => defs, get: async (id: number) => defs.find((def) => def.id === id) ?? null } }));
mock.module("../systems/dungeons/copybook", () => ({ copyBook: () => ({ get: async () => null }) }));
mock.module("../cluster/deliver", () => ({
    registerPlayerAction() {}, askPlayer: async (name: string) => (name === "away" ? { status: "offline" } : { status: "answered", value: inside.has(name) }),
    deliverToPlayer: async (name: string, packet: any) => { told.push([name, packet]); },
}));
mock.module("../socket/packet_manager", () => ({ packetManager: { dungeonSettings: (data: any) => data, notify: ({ message }: any) => message } }));

const { choiceFor, choiceOf, modeWithin, optionsIn, parseChoice, sizeWithin } = await import("../systems/dungeons/choice");
const { changeDungeonSettings, chooseListed, sendDungeonSettings } = await import("../socket/dungeonsettings");

beforeEach(() => { own.clear(); kept.clear(); inside.clear(); told.length = 0; party = null; });

describe("the difficulty and raid size chosen", () => {
    test("a column that is missing or broken is normal", () => {
        for (const raw of [null, undefined, "", "{", "[]", '{"dungeon":"easy","size":-1}']) expect(parseChoice(raw)).toEqual({ dungeon: "normal", raid: "normal", size: null });
    });
    test("a dungeon without the difficulty or size chosen opens at the next one below", () => {
        expect(modeWithin(["normal", "heroic"], "mythic")).toBe("heroic");
        expect(modeWithin(["normal", "mythic"], "heroic")).toBe("normal");
        expect([sizeWithin([10, 20], 20), sizeWithin([10, 20], 15), sizeWithin([10, 20], null), sizeWithin([20], 10)]).toEqual([20, 10, 10, 20]);
        const choice = { dungeon: "mythic", raid: "mythic", size: 20 } as const;
        expect(choiceFor(defs[0], choice)).toEqual({ mode: "heroic", size: 5 });
        expect(choiceFor(defs[1], choice)).toEqual({ mode: "mythic", size: 20 });
    });
    test("there is to choose from what the open dungeons and raids have", () => {
        const { dungeon, raid, sizes } = optionsIn(defs);
        expect([dungeon.map(({ mode }) => mode), raid.map(({ mode }) => mode), sizes]).toEqual([["normal", "heroic"], ["normal", "heroic", "mythic"], [10, 20]]);
    });
});

describe("changing it", () => {
    test("a player alone changes their own, and is told", async () => {
        expect(await changeDungeonSettings("ann", { raid: "mythic" })).toBeNull();
        expect(await choiceOf("ann")).toEqual({ dungeon: "normal", raid: "mythic", size: null });
        expect(told).toEqual([["ann", expect.objectContaining({ dungeon: "normal", raid: "mythic", size: 10, mayChange: true })], ["ann", "Raid difficulty set to Mythic."]]);
    });
    test("what is not there, or not new, changes nothing", async () => {
        for (const asked of [{ dungeon: "mythic" }, { dungeon: 1 }, { size: 40 }, { size: "20" }, { raid: "normal" }, {}]) expect(await changeDungeonSettings("ann", asked)).toBeNull();
        expect([own.size, told.length]).toEqual([0, 0]);
    });
    test("a party goes by its leader's, whom alone it lets change it, and keeps it when another leads", async () => {
        await changeDungeonSettings("ann", { dungeon: "heroic" });
        party = { id: 7, leader: "ann", members: ["ann", "bob", "away"] };
        expect((await choiceOf("bob")).dungeon).toBe("heroic");
        expect(await changeDungeonSettings("bob", { size: 20 })).toBe("Only the party leader can change this.");
        told.length = 0;
        expect(await changeDungeonSettings("ann", { size: 20 })).toBeNull();
        expect(told.filter(([, packet]) => typeof packet === "string")).toEqual(["ann", "bob", "away"].map((name) => [name, "Raid size set to 20 players."]) as any);
        expect(told.find(([name]) => name === "bob")![1]).toMatchObject({ dungeon: "heroic", size: 20, mayChange: false });
        party.leader = "bob";
        expect(await choiceOf("bob")).toEqual({ dungeon: "heroic", raid: "normal", size: 20 });
        party = null;
        expect((await choiceOf("bob")).dungeon).toBe("normal");
    });
    test("not while anyone of them is inside", async () => {
        party = { id: 7, leader: "ann", members: ["ann", "bob"] };
        inside.add("bob");
        expect(await changeDungeonSettings("ann", { dungeon: "heroic" })).toContain("anyone in your party is inside");
        expect((await choiceOf("ann")).dungeon).toBe("normal");
    });
    test("a group that is listed for a difficulty has it chosen, with the raid's largest size", async () => {
        await chooseListed("ann", 2, "heroic");
        expect(await choiceOf("ann")).toEqual({ dungeon: "normal", raid: "heroic", size: 20 });
        expect(told.at(-1)).toEqual(["ann", "Raid difficulty set to Heroic. Raid size set to 20 players."]);
    });
    test("what is shown is what there is", async () => {
        own.set("ann", '{"dungeon":"mythic","raid":"normal","size":15}');
        await sendDungeonSettings("ann");
        expect(told[0]![1]).toMatchObject({ dungeon: "heroic", size: 10 });
    });
});
