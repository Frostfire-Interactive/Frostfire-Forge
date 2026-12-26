import { describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { defOf } = await import("../systems/gamesettings/registry");
const logout = await import("../systems/logout");

describe("logout settings", () => {
  test("logout settings exist with their defaults", () => {
    const keys = ["logoutCountdownSeconds", "disconnectHoldSeconds", "logoutInnRange"];
    expect(defOf("logoutCountdownSeconds")?.default).toBe(20);
    expect(defOf("disconnectHoldSeconds")?.default).toBe(20);
    expect(defOf("logoutInnRange")?.default).toBe(120);
    for (const key of keys) expect(defOf(key)?.section).toBe("Logout");
    expect(new Set(keys).size).toBe(3);
  });
});

describe("logout rules", () => {
  test("logoutRuling: admins and players near an inn leave at once, combat refuses, else a countdown", () => {
    expect(logout.logoutRuling({ isAdmin: true, nearInn: false, inCombat: true })).toBe("now");
    expect(logout.logoutRuling({ isAdmin: false, nearInn: true, inCombat: true })).toBe("now");
    expect(logout.logoutRuling({ isAdmin: false, nearInn: false, inCombat: true })).toBe("combat");
    expect(logout.logoutRuling({ isAdmin: false, nearInn: false, inCombat: false })).toBe("countdown");
  });

  test("shouldHold: only a close nobody chose, away from an inn", () => {
    const none = { closedByServer: false, nearInn: false, finishedLogout: false };
    expect(logout.shouldHold(none)).toBe(true);
    for (const key of Object.keys(none)) expect(logout.shouldHold({ ...none, [key]: true })).toBe(false);
  });

  test("holdOver: after the hold time, and never in combat", () => {
    expect(logout.holdOver(0, 19_999, 20_000, false)).toBe(false);
    expect(logout.holdOver(0, 20_000, 20_000, false)).toBe(true);
    expect(logout.holdOver(0, 60_000, 20_000, true)).toBe(false);
  });

  test("nearInnkeeper: a visible innkeeper on the same map within reach", () => {
    const here = { location: { map: "main.json", position: { x: 0, y: 0 } } };
    const npc = (over: any = {}) => ({ map: "main", position: { x: 120, y: 0 }, innkeeper: 1, hidden: false, ...over }) as any;
    expect(logout.nearInnkeeper(here, [npc()], 120)).toBe(true);
    expect(logout.nearInnkeeper(here, [npc({ position: { x: 121, y: 0 } })], 120)).toBe(false);
    expect(logout.nearInnkeeper(here, [npc({ hidden: true })], 120)).toBe(false);
    expect(logout.nearInnkeeper(here, [npc({ innkeeper: 0 })], 120)).toBe(false);
    expect(logout.nearInnkeeper(here, [npc({ map: "cave" })], 120)).toBe(false);
  });

  test("moves, casts and activities are blocked while logging out; chat is not", () => {
    expect(logout.BLOCKED_WHILE_LOGGING_OUT.has("MOVEXY")).toBe(true);
    expect(logout.BLOCKED_WHILE_LOGGING_OUT.has("HOTBAR")).toBe(true);
    expect(logout.BLOCKED_WHILE_LOGGING_OUT.has("CHAT")).toBe(false);
  });

  test("heldIdFor finds the held character of the ticket's account only", () => {
    const players = [
      { id: "1", held: { since: 0, account: "aa" } },
      { id: "2", wt: { data: { ticketAccount: "bb" } } },
    ];
    expect(logout.heldIdFor("aa", players)).toBe("1");
    expect(logout.heldIdFor("bb", players)).toBeNull();
    expect(logout.heldIdFor("", players)).toBeNull();
  });
});

const { createLogoutFlow, COMBAT_REFUSED, COMBAT_CANCELLED } = await import("../socket/logoutflow");

function flowWorld(over: { admin?: boolean; inn?: boolean; combat?: boolean; seconds?: number } = {}) {
  const state = { now: 1_000, combat: !!over.combat };
  const sent: any[] = [];
  const notes: string[] = [];
  const finished: Array<[any, string]> = [];
  const p: any = { id: "7" };
  const flow = createLogoutFlow({
    now: () => state.now,
    setting: (key) => (key === "logoutCountdownSeconds" ? over.seconds ?? 20 : 0),
    isAdmin: () => !!over.admin,
    inCombat: () => state.combat,
    nearInn: () => !!over.inn,
    stop: (who) => { who.stopped = true; },
    send: (_p, packets) => sent.push(...packets),
    notify: (_p, message) => notes.push(message),
    finish: (who, mode) => { finished.push([who, mode]); },
    packets: { countdown: (mode, seconds) => [{ countdown: { mode, seconds } }], cancelled: (reason) => [{ cancelled: reason }] },
    players: () => [p],
  });
  return { state, sent, notes, finished, p, flow };
}

describe("logout countdown", () => {
  test("a logout request counts down, refuses moves and finishes on the tick", async () => {
    const w = flowWorld();
    await w.flow.request(w.p, "logout");
    expect(w.sent).toEqual([{ countdown: { mode: "logout", seconds: 20 } }]);
    expect(w.p.loggingOut.endsAt).toBe(21_000);
    expect(w.p.stopped).toBe(true);
    expect(w.flow.blocked(w.p, "MOVEXY")).toBe(true);
    expect(w.flow.blocked(w.p, "CHAT")).toBe(false);
    expect(w.flow.blocked({ finishedLogout: true }, "CHAT")).toBe(true);
    w.state.now = 20_999;
    await w.flow.tick();
    expect(w.finished).toEqual([]);
    w.state.now = 21_000;
    await w.flow.tick();
    expect(w.finished).toEqual([[w.p, "logout"]]);
    expect(w.p.loggingOut).toBeUndefined();
    expect(w.flow.blocked(w.p, "MOVEXY")).toBe(false);
  });

  test("in combat the request is refused, and combat cancels a running countdown", async () => {
    const refused = flowWorld({ combat: true });
    await refused.flow.request(refused.p, "character");
    expect(refused.notes).toEqual([COMBAT_REFUSED]);
    expect(refused.p.loggingOut).toBeUndefined();
    expect(refused.finished).toEqual([]);

    const w = flowWorld();
    await w.flow.request(w.p, "character");
    w.state.combat = true;
    await w.flow.tick();
    expect(w.sent.at(-1)).toEqual({ cancelled: "combat" });
    expect(w.notes).toEqual([COMBAT_CANCELLED]);
    expect(w.p.loggingOut).toBeUndefined();
    expect(w.finished).toEqual([]);
  });

  test("LOGOUT_CANCEL clears the countdown", async () => {
    const w = flowWorld();
    await w.flow.request(w.p, "logout");
    w.flow.cancel(w.p, "player");
    expect(w.sent.at(-1)).toEqual({ cancelled: "player" });
    expect(w.p.loggingOut).toBeUndefined();
    w.state.now = 100_000;
    await w.flow.tick();
    expect(w.finished).toEqual([]);
  });

  test("near an innkeeper, for an admin, or with no countdown set the logout is immediate", async () => {
    for (const over of [{ inn: true }, { admin: true, combat: true }, { seconds: 0 }]) {
      const w = flowWorld(over);
      await w.flow.request(w.p, "logout");
      expect(w.finished).toEqual([[w.p, "logout"]]);
      expect(w.sent).toEqual([]);
    }
  });
});

const { releaseHeld } = await import("../socket/logoutflow");

describe("disconnect hold", () => {
  test("a held character leaves after the hold, never while in combat", () => {
    const left: string[] = [];
    const calm: any = { id: "1", held: { since: 0 } };
    const fighting: any = { id: "2", held: { since: 0 } };
    const online: any = { id: "3" };
    const players = [calm, fighting, online];
    const inCombat = (p: any) => p.id === "2";
    releaseHeld(players, 19_999, 20_000, inCombat, (p) => left.push(p.id));
    expect(left).toEqual([]);
    releaseHeld(players, 20_000, 20_000, inCombat, (p) => left.push(p.id));
    expect(left).toEqual(["1"]);
    expect(calm.held).toBeUndefined();
    expect(fighting.held).toEqual({ since: 0 });
  });
});

describe("taking a held character back", () => {
  test("the login uses where the held character stands and its stats, not the row read from the database", () => {
    const row: any = { username: "ann", location: { map: "main", position: { x: 10, y: 20, direction: "down" } }, stats: { health: 5, level: 3 } };
    const held: any = { location: { map: "cave", position: { x: 400, y: 512, direction: "left", moving: true } }, stats: { health: 77, level: 3 } };
    logout.takeBackInto(row, held);
    expect(row.location).toEqual({ map: "cave", position: { x: 400, y: 512, direction: "left" } });
    expect(row.stats).toEqual({ health: 77, level: 3 });
    // A copy: the held character is dropped next, and the login's player is a new one.
    expect(row.stats).not.toBe(held.stats);
    expect(row.location.position).not.toBe(held.location.position);
  });

  test("a held character with no place keeps the row's", () => {
    const row: any = { location: { map: "main", position: { x: 10, y: 20, direction: "down" } }, stats: { health: 5 } };
    logout.takeBackInto(row, { location: null, stats: null });
    expect(row.location).toEqual({ map: "main", position: { x: 10, y: 20, direction: "down" } });
    expect(row.stats).toEqual({ health: 5 });
  });
});
