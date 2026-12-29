import { describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

const gear: any[] = [];
const ask = mock(async (sql: string, values: any[] = []) => {
    if (/SELECT template_id, mode, period/.test(sql)) return gear.filter((r) => r.character_id === values[0]);
    if (/INSERT INTO dungeon_gear/.test(sql)) gear.push({ character_id: values[0], template_id: values[1], mode: values[2], period: values[3] });
    return [];
});
mock.module("../controllers/sqldatabase", () => databaseModule({ default: ask }));
mock.module("../systems/characterids", () => ({ characterIdOf: async (name: string) => name.length, needCharacterId: async (name: string) => name.length }));

const { copyScale, gearPeriod, lootTableIn, modeLock, modeOffers, parseModes } = await import("../systems/dungeons/modes");
const { decideEntry, refusalMessage } = await import("../systems/dungeons/rules");
const { DEFAULT_MULTIPLIERS } = await import("../systems/dungeons/types");
const { abilitiesIn, markUsed } = await import("../systems/creatures/abilities");
const { dungeonProgress } = await import("../systems/dungeons/progress");
const { pickSize } = await import("../systems/dungeons/glue");

const modes = parseModes({
    heroic: { enabled: true, minLevel: 50, level: 50, health: 10, damage: 5, spells: 2, bossHealth: 12, bossDamage: 7, bossSpells: 3, mechanics: 1.2, cooldowns: 0.8, bossMoney: 1.5, gearReset: "daily" },
    mythic: { enabled: true, minLevel: 50, level: 50, health: 14, damage: 6, spells: 2.5, bossHealth: 16, bossDamage: 8, bossSpells: 4, mechanics: 1.3, cooldowns: 0.7, gearReset: "weekly" },
});
const def: any = { id: 1, name: "Crypt", map: "crypt", type: "dungeon", sizes: [5], multipliers: DEFAULT_MULTIPLIERS, entranceX: 0, entranceY: 0, enabled: true, portalColor: null, modes };
const fresh = { windowStart: 0, used: 0 };
const enter = (over: any = {}) => decideEntry({ username: "ann", party: [], leader: null, def, copies: [], lockout: fresh, now: 1, ...over });
const veteran = { level: 50 };

describe("which modes are open", () => {
    test("a column that is missing or broken leaves only normal", () => {
        for (const raw of [null, undefined, "", "{", "[]", 5]) expect(parseModes(raw).heroic.enabled).toBe(false);
        expect(parseModes({ heroic: { enabled: true, health: -4, level: "x", gearReset: "hourly" } }).heroic).toMatchObject({ health: 1.5, level: null, gearReset: "none" });
    });
    test("a player below the level goes straight into normal, and is not asked", () => {
        expect(enter({ who: { level: 20 } })).toEqual({ kind: "open", size: 5 });
        expect(enter()).toEqual({ kind: "open", size: 5 });
    });
    test("a mode asks for its level", () => {
        const lower = { modes: { ...modes, mythic: { ...modes.mythic, minLevel: 60 } } };
        expect(modeOffers(lower, veteran).map((o) => o.locked)).toEqual([null, null, "Requires level 60"]);
        expect(modeLock(def, "mythic", { level: 49 })).toEqual({ reason: "mode_level", level: 50 });
    });
    test("no difficulty asks for a clear of another", () => {
        expect(modeOffers(def, veteran).map((o) => o.locked)).toEqual([null, null, null]);
        expect(enter({ who: veteran, mode: "mythic" })).toEqual({ kind: "open", size: 5, mode: "mythic" });
    });
});

describe("going in", () => {
    test("the choice is offered, then the mode picked is opened", () => {
        const asked: any = enter({ who: veteran });
        expect(asked.kind).toBe("choose_size");
        expect(asked.modes.map((m: any) => m.mode)).toEqual(["normal", "heroic", "mythic"]);
        expect(enter({ who: veteran, mode: "heroic" })).toEqual({ kind: "open", size: 5, mode: "heroic" });
        expect(enter({ who: veteran, mode: "normal" })).toEqual({ kind: "open", size: 5 });
    });
    test("a mode that is not open is refused, whatever the client sends", () => {
        expect(enter({ who: { level: 10 }, mode: "heroic" })).toEqual({ kind: "refuse", reason: "mode_level", level: 50 });
        expect(enter({ mode: "heroic", def: { ...def, modes: undefined }, who: veteran })).toEqual({ kind: "refuse", reason: "mode_closed" });
    });
    test("in a party the leader chooses", () => {
        const party = { party: ["ann", "bob"], leader: "bob", who: veteran };
        expect(enter(party)).toEqual({ kind: "refuse", reason: "leader_picks_mode" });
        expect(enter({ ...party, leader: "Ann" }).kind).toBe("choose_size");
    });
    test("members who follow need the mode open to them too, but one already inside always gets back in", () => {
        const copy: any = { key: "crypt~a", dungeonId: 1, size: 5, entered: ["bob"], nodeId: null, openedAt: 1, bossTotal: 1, cleared: false, emptySince: null, mode: "heroic" };
        const party = { party: ["ann", "bob"], leader: "bob", copies: [copy] };
        expect(enter({ ...party, who: { level: 30 } })).toEqual({ kind: "refuse", reason: "mode_level", level: 50 });
        expect(enter({ ...party, who: veteran })).toEqual({ kind: "join", copy });
        const been = { ...copy, entered: ["bob", "ann"] };
        expect(enter({ ...party, copies: [been], who: { level: 30 } })).toEqual({ kind: "rejoin", copy: been });
    });
    test("every refusal says what is missing", () => {
        expect(refusalMessage({ kind: "refuse", reason: "mode_level", level: 50 })).toBe("You must be level 50 for this difficulty.");
    });
    test("a pick must be one of the modes offered and open", async () => {
        const entered: any[] = [];
        const deps: any = { now: () => 1, enter: async (req: any) => { entered.push(req.mode); return { kind: "refuse", reason: "disabled", message: "" }; }, partyOf: async () => ({ party: [], leader: null }), notify() {}, warpCooldownLeft: () => 0, warn() {} };
        const p = (): any => ({ username: "ann", location: { map: "main", position: { x: 0, y: 0 } }, _dungeonChoice: {
            dungeonId: 1, sizes: [5], modes: modeOffers(def, veteran), authorization: "k", portal: { map: "main", x: 0, y: 0 }, area: { position: { x: 0, y: 0 }, size: { width: 0, height: 0 } }, until: 99 } });
        for (const mode of ["impossible", "easy", undefined]) await pickSize(deps, p(), { authorization: "k", size: 5, mode });
        expect(entered).toEqual([]);
        await pickSize(deps, p(), { authorization: "k", size: 5, mode: "heroic" });
        expect(entered).toEqual(["heroic"]);
    });
});

describe("a harder copy", () => {
    test("normal is the group size's numbers alone; a mode comes on top of them", () => {
        expect(copyScale(def, 5, "normal")).toEqual({ health: 1, damage: 1 });
        expect(copyScale(def, 10, "heroic")).toEqual({ health: 20, damage: 7.5, spells: 3, boss: { health: 24, damage: 10.5, spells: 4.5 }, mechanics: 1.2, cooldowns: 0.8, bossMoney: 1.5, level: 50, mode: "heroic", gearReset: "daily" });
    });
    test("abilities come in from their mode on, and the list is kept", () => {
        const all: any[] = [{ id: 1, min_mode: "normal" }, { id: 2, min_mode: "heroic" }, { id: 3, min_mode: "mythic" }, { id: 4 }];
        expect(abilitiesIn(all).map((a) => a.id)).toEqual([1, 4]);
        expect(abilitiesIn(all, "heroic").map((a) => a.id)).toEqual([1, 2, 4]);
        expect(abilitiesIn(all, "mythic")).toBe(all);
        expect(abilitiesIn(all, "heroic")).toBe(abilitiesIn(all, "heroic"));
    });
    test("waits between abilities are scaled", () => {
        const states = new Map();
        markUsed({ id: 1, cooldown_min_ms: 10_000, cooldown_max_ms: 10_000 } as any, states, 0, () => 0, 0.8);
        expect(states.get(1).nextReadyAt).toBe(8000);
    });
    test("the same spell in a later phase waits as long as the one it takes over from", () => {
        const row = (id: number, spell_id: number, health_from: number, health_to: number, trigger = "combat_timer"): any => ({ id, spell_id, health_from, health_to, trigger, cooldown_min_ms: 10_000, cooldown_max_ms: 10_000 });
        const early = row(1, 7, 100, 30), late = row(2, 7, 30, 0), whole = row(3, 7, 100, 0), other = row(4, 8, 30, 0), called = row(5, 7, 30, 0, "hp_below"), all = [early, late, whole, other, called];
        const states = new Map(all.map((a) => [a.id, { nextReadyAt: 0, fired: false }]));
        markUsed(early, states, 1000, () => 0, 1, all);
        expect(all.map((a) => states.get(a.id)!.nextReadyAt)).toEqual([11_000, 11_000, 0, 0, 0]);
        expect(states.get(2)!.fired).toBe(false);
        // (the later one starts nothing for the one before it, and two that last the whole fight stay apart)
        markUsed(late, states, 20_000, () => 0, 1, all);
        markUsed(whole, states, 40_000, () => 0, 1, all);
        expect(all.map((a) => states.get(a.id)!.nextReadyAt)).toEqual([11_000, 30_000, 50_000, 0, 0]);
    });
    test("a mode drops from its own table, else from the one below", () => {
        const t = { loot_table_id: 1, heroic_loot_table_id: 2, mythic_loot_table_id: null };
        expect([lootTableIn(t, undefined), lootTableIn(t, "normal"), lootTableIn(t, "heroic"), lootTableIn(t, "mythic")]).toEqual([1, 1, 2, 2]);
        expect(lootTableIn({ loot_table_id: 1 }, "mythic")).toBe(1);
    });
});

describe("gear limits", () => {
    const at = (iso: string) => Date.parse(iso), reset = { hour: 8, weekday: 2 };
    test("a day begins at the reset hour, a week at that hour of its day", () => {
        expect(gearPeriod("none", 1, reset)).toBeNull();
        expect(gearPeriod("daily", at("2026-12-27T07:59:59Z"), reset)).toBe(at("2026-12-26T08:00:00Z"));
        expect(gearPeriod("daily", at("2026-12-27T08:00:00Z"), reset)).toBe(at("2026-12-27T08:00:00Z"));
        // December 29, 2026 is a Tuesday
        expect(gearPeriod("weekly", at("2026-12-29T07:59:00Z"), reset)).toBe(at("2026-12-22T08:00:00Z"));
        expect(gearPeriod("weekly", at("2026-12-29T08:00:00Z"), reset)).toBe(at("2026-12-29T08:00:00Z"));
    });
    test("a boss gives a character gear once in a period, and each mode has its own", async () => {
        const [a, b] = await Promise.all([dungeonProgress.claimGear("ann", 7, "heroic", 100), dungeonProgress.claimGear("Ann", 7, "heroic", 100)]);
        expect([a, b].sort()).toEqual([false, true]);
        expect(await dungeonProgress.claimGear("ann", 7, "mythic", 100)).toBe(true);
        expect(await dungeonProgress.claimGear("ann", 8, "heroic", 100)).toBe(true);
        expect(await dungeonProgress.claimGear("ann", 7, "heroic", 200)).toBe(true);
    });
});
