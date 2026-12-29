import { beforeEach, describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { comeOut, goInside, insideOf, noWatchers } from "../systems/battlegrounds/watchers";

const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

// The watch as it runs, with what it calls written down in order.
const calls: string[] = [];
let allowed = true, fights = false, arrives = true, onMap = "", entered: string[] = [], exit: (p: any) => Promise<unknown> = async () => {};
const online = new Map<string, any>();
const packets = new Proxy({}, { get: (_t, type: string) => (data: unknown) => [{ type, data }] });
let kept = noWatchers();
mock.module("../cluster/sharedstate", () => ({ sharedState: () => ({ read: async () => kept, change: async (change: (state: unknown) => unknown) => change(kept) }) }));
mock.module("../cluster/deliver", () => ({ deliverToPlayer: async () => true }));
mock.module("../services/playermanager", () => ({ default: { getByUsername: (name: string) => online.get(name.toLowerCase()) } }));
mock.module("../systems/dungeoneditor", () => ({ canUseEditor: async () => allowed, DENIED: "no" }));
mock.module("../systems/battlegrounds/sides", () => ({ matchIdOf: () => (fights ? "x" : null) }));
mock.module("../socket/battlefield", () => ({
    battlesHere: () => ["b1"],
    setSpectators: async (_id: string, names: string[]) => { entered = names; calls.push(`list ${names.join()}`); },
    setWatcherExit: (go: typeof exit) => { exit = go; },
    strayed: () => (onMap === "copy" ? [] : [...entered].map((one) => one.toLowerCase())),
    watchedBattle: async () => null,
    watchesInside: (p: any) => onMap === "copy" && entered.includes(p.username),
    watchSpot: (_def: unknown, _id: string, beside: string | null) => ({ x: beside ? 7 : 1, y: 2 }),
}));
mock.module("../socket/battlegrounds", () => ({
    battleNow: async (id: unknown) => (id === "b1" || id === "b2" ? { id, key: "copy", def: {} } : null),
    battlesNow: async () => [{ id: "b1" }],
    takeIn: async (p: any, key: string, to: any) => { calls.push(`in ${key} ${to.x} ${p.isStealth}`); if (arrives) onMap = key; return arrives; },
}));
mock.module("../socket/dungeons", () => ({ sendToPortal: async (p: any) => { calls.push(`home ${p.isStealth}`); onMap = "town"; } }));
mock.module("../socket/packet_manager", () => ({ packetManager: packets }));
mock.module("../socket/receiver", () => ({ forceStopPlayerMovement: async () => {}, sendPacket: (wt: any, list: any[]) => wt.push(...list) }));
mock.module("../socket/stealthshown", () => ({ showStealth: async (p: any) => { calls.push(`shown ${p.isStealth}`); } }));

const { setWatching, watchesOn } = await import("../systems/battlegrounds/sides?real" as string) as typeof import("../systems/battlegrounds/sides");
const { answerSpectator, startBattleWatch, stopWatching } = await import("../socket/battlewatch");
const admin = (more = {}): any => { const p = { username: "Ann", isStealth: false, wt: [] as any[], ...more }; online.set("ann", p); return p; };
const said = (p: any) => p.wt.filter((one: any) => one.type === "liveBattleResult").map((one: any) => one.data.errors[0]);
beforeEach(() => { calls.length = 0; allowed = true; fights = false; arrives = true; onMap = "town"; entered = []; kept = noWatchers(); });

describe("spectating a battle on its map", () => {
    test("whoever goes is let in and hidden before they come, and is seen again only once they are back", async () => {
        const p = admin();
        await answerSpectator(p, { battle: "b1" });
        expect(calls).toEqual(["list Ann", "shown true", "in copy 1 true"]);
        expect(p.wt.at(-1)).toEqual({ type: "liveBattleData", data: { battles: [{ id: "b1" }], inside: "b1" } });
        calls.length = 0;
        await answerSpectator(p, { battle: null, watch: "b1" });
        expect(calls).toEqual(["home true", "list ", "shown false"]);
        expect(p.isStealth).toBe(false);
        expect(p.wt.some((one: any) => one.type === "battleState" && one.data === null)).toBe(true);
        expect(p.wt.at(-1).data.inside).toBeNull();
    });
    test("one who was hidden before stays hidden, also after going from one battle to another", async () => {
        const p = admin({ isStealth: true });
        await answerSpectator(p, { battle: "b1", beside: "Bob" });
        expect(calls).toEqual(["list Ann", "in copy 7 true"]);
        await stopWatching(p);
        expect(p.isStealth).toBe(true);
        const seen = admin();
        onMap = "town";
        await answerSpectator(seen, { battle: "b1" });
        await answerSpectator(seen, { battle: "b2" });
        await stopWatching(seen);
        expect(seen.isStealth).toBe(false);
    });
    test("nobody goes without the permission, dead, in combat, from their own battle or to one that is over", async () => {
        const refusal = async (p: any, battle = "b1") => { await answerSpectator(p, { battle }); return said(p); };
        allowed = false;
        expect(await refusal(admin())).toEqual(["no"]);
        allowed = true;
        expect(await refusal(admin(), "gone")).toEqual(["This battle is over."]);
        expect(await refusal(admin({ isDead: true }))).toEqual(["You cannot spectate while dead."]);
        expect(await refusal(admin({ combat: true }))).toEqual(["You cannot spectate while in combat."]);
        fights = true;
        expect(await refusal(admin())).toEqual(["You are fighting in a battle yourself."]);
        expect(calls).toEqual([]);
    });
    test("one who could not be taken there is left as they were", async () => {
        arrives = false;
        const p = admin();
        await answerSpectator(p, { battle: "b1" });
        expect(p.isStealth).toBe(false);
        expect(said(p)).toEqual(["You could not be taken to the battle. Try again."]);
        expect(calls).not.toContain("home true");
        expect(kept.inside).toEqual({});
    });
    test("a battle that closes sends them home, and what is left of one they were away for hides nobody", async () => {
        startBattleWatch();
        const p = admin();
        await answerSpectator(p, { battle: "b1" });
        await exit(p);
        expect([p.isStealth, onMap]).toEqual([false, "town"]);
        goInside(kept, "Ann", "old", false);
        const hidden = admin({ isStealth: true });
        await answerSpectator(hidden, { battle: "b1" });
        await stopWatching(hidden);
        expect(hidden.isStealth).toBe(true);
    });
});

test("the list of who stands inside keeps how they came", () => {
    const state = noWatchers();
    goInside(state, "Ann", "a", false);
    goInside(state, "Ann", "b", true);
    expect([insideOf(state, "a"), insideOf(state, "b")]).toEqual([[], ["Ann"]]);
    expect([comeOut(state, "Ann"), comeOut(state, "Ann")]).toEqual([{ hidden: false }, null]);
});

test("one who comes back after a lost connection is hidden before anybody is told of them", () => {
    const receiver = read("socket/receiver.ts"), hides = receiver.indexOf("if (watchesOn(playerData.username, spawnLocation.map)) playerData.isStealth = true;");
    expect(hides).toBeGreaterThan(receiver.indexOf("Failed to toggle stealth"));
    expect(hides).toBeLessThan(receiver.indexOf("playerCache.add(wt.data.id, {"));
    setWatching("Ann", "pass~1");
    expect([watchesOn("ann", "pass~1.json"), watchesOn("ann", "pass"), watchesOn("bob", "pass~1")]).toEqual([true, false, false]);
    setWatching("ann", null);
    expect(watchesOn("Ann", "pass~1")).toBe(false);
});

test("whoever watches takes no part: no seat, not counted, sent out when the battle closes, and stealth cannot be ended there", () => {
    const field = read("socket/battlefield.ts"), commands = read("socket/handlers/commands.ts"), out = field.slice(field.indexOf("async function closeField"));
    expect(out).toContain("field.spectators.has(lower(p.username)) ? sendWatcherOut(p) : quitBattle(p, false)");
    // They are shown the battle on the first tick they stand there, and all of it again when they come back.
    expect(field).toContain("if (!field.told.has(p.wt)) field.dirty = true;");
    expect(field).toContain("if (p?.wt) field.told.delete(p.wt);");
    expect(commands.indexOf("watchesInside(currentPlayer)")).toBeGreaterThan(-1);
    expect(commands.indexOf("watchesInside(currentPlayer)")).toBeLessThan(commands.indexOf("player.toggleStealth("));
    expect(read("socket/handlers/battlegrounds.ts")).toContain("watchesInside(p) ? stopWatching(p) : leaveBattle(p)");
});
