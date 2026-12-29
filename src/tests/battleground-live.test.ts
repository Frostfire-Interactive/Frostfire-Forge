import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { shuffled } from "../systems/battlegrounds/queue";
import { noWatchers, WATCH_MS, watch, watchersOf } from "../systems/battlegrounds/watchers";
import { receiverSource } from "./receiver-source";

const read = (file: string) => readFileSync(join(import.meta.dir, "..", file), "utf8");

describe("watching a battle", () => {
    test("whoever asks is shown that one battle, and no more once they stop asking", () => {
        const state = noWatchers();
        watch(state, "Ann", "a", 0);
        watch(state, "Bob", "b", 0);
        expect([watchersOf(state, "a", 1), watchersOf(state, "b", 1)]).toEqual([["Ann"], ["Bob"]]);
        watch(state, "Ann", "b", 5);
        expect([watchersOf(state, "a", 6), watchersOf(state, "b", 6)]).toEqual([[], ["Ann", "Bob"]]);
        expect(watchersOf(state, "b", WATCH_MS + 1)).toEqual(["Ann"]);
        watch(state, "Cid", null, WATCH_MS + 1);
        expect(Object.keys(state.of)).toEqual(["Ann"]);
        watch(state, "Ann", null, WATCH_MS + 2);
        expect(state.of).toEqual({});
    });
    test("the permission is asked with every request, before anything is shown", () => {
        const source = read("socket/battlewatch.ts"), list = source.slice(source.indexOf("async function listBattles"));
        expect(list.indexOf("canUseEditor(p)")).toBeGreaterThan(-1);
        expect(list.indexOf("canUseEditor(p)")).toBeLessThan(list.indexOf("battlesNow()"));
    });
});

test("shuffled keeps everything once, and any can come first", () => {
    const list = [1, 2, 3, 4, 5], first = new Set<number>();
    for (let i = 0; i < 400; i++) { const out = shuffled(list); expect([...out].sort()).toEqual(list); first.add(out[0]!); }
    expect(first.size).toBe(5);
    expect(list).toEqual([1, 2, 3, 4, 5]);
});

test("whoever is asked to enter is not told their side", () => {
    const source = read("socket/battlegrounds.ts"), line = source.split("\n").find((one) => /^\s*invite: invite && def/.test(one))!;
    expect(line).toContain("name: def.name, leftMs");
    expect(line).not.toContain("side");
});

test("Tab never picks someone of the player's own party or side", () => {
    const source = receiverSource(), from = source.indexOf('case "TARGETCLOSEST"');
    expect(source.slice(from, source.indexOf("break;", from))).toContain("!inPartyList(currentPlayer, p.username)");
});

test("only the healing a player was short of counts in the score", () => {
    expect(read("socket/battlefield.ts")).toContain("Number(restored ?? amount)");
});

test("the map of a side leaves out an admin in stealth, and nobody can cast at someone hidden from them", () => {
    const field = read("socket/battlefield.ts"), mates = field.slice(field.indexOf("function showMates"));
    expect(mates.slice(0, mates.indexOf("\n}"))).toContain("(p.isAdmin || p.isStealth ? all : open)");
    expect(read("socket/handlers/combat.ts")).toContain("if (target && target.id !== currentPlayer.id && !canSee(currentPlayer, target)) target = undefined;");
});
