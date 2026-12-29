import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { databaseModule } from "./setup";

// Duels (systems/duels.ts): the life of one, and what it lets through of the hits, heals and casts around it (systems/hits.ts).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { listener } = await import("../modules/event_bus");
const playerCache = (await import("../services/playermanager")).default;
const { DUEL_GRACE_MS, areDueling, duelCastRefusal, duelRadiusPx, duelShields, duelSpares, duelTick, forfeitDuel, inActiveDuel, isInDuel, onPlayerDisconnect, setDuelOwnerOf, startDuel } = await import("../systems/duels");
const { Events } = await import("../systems/events");
const { SETTINGS, validateValue } = await import("../systems/gamesettings/registry");
const { setting, textSetting } = await import("../systems/gamesettings/store");
const { takeHit } = await import("../systems/hits");

let made = 0;
const players: any[] = [];
/** A player standing somewhere, with what was sent to them kept. */
function stand(x: number, y: number, map = "duelmap"): any {
  const id = `duelist-${++made}`;
  const frames: unknown[] = [];
  const p = { id, username: `duelist${made}`, location: { map, position: { x, y, direction: "down" } }, stats: { level: 1, health: 100, total_max_health: 100 }, wt: { send: (frame: unknown) => frames.push(frame) }, frames };
  playerCache.add(id, p);
  players.push(p);
  return p;
}

const ended: any[] = [];
const started: any[] = [];
listener.on(Events.DUEL_ENDED, (event: any) => ended.push(event));
listener.on(Events.DUEL_STARTED, (event: any) => started.push(event));

/** The time the countdown of a duel begun now is over. */
const afterCountdown = (): number => Date.now() + setting("duelCountdownSeconds") * 1000 + 1;
/** Two players whose duel has begun. */
function fighting(): [any, any] {
  const a = stand(100, 100), b = stand(140, 100);
  startDuel(a, b);
  duelTick(afterCountdown());
  return [a, b];
}
/** A hit as the combat code lands it: what takeHit leaves is taken off health. */
function hit(from: any, target: any, amount: number) {
  const taken = takeHit(target, amount, { id: String(from.id ?? from) });
  target.stats.health = Math.round(target.stats.health - taken.toHealth);
  return taken;
}
/** Lets what a hit put off until it had landed run (the end of a duel). */
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

afterEach(async () => {
  for (const p of players.splice(0)) {
    forfeitDuel(p.id);
    playerCache.remove(p.id);
  }
  // (past the moment two who dueled cannot harm each other)
  setSystemTime(new Date(Date.now() + DUEL_GRACE_MS + 1));
  setDuelOwnerOf(() => null);
  await settle();
  setSystemTime();
  ended.length = 0;
  started.length = 0;
});

describe("duel settings", () => {
  test("every duel setting has a default that can be saved again", () => {
    const duelSettings = SETTINGS.filter((d) => d.section === "Duels");
    expect(duelSettings.length).toBeGreaterThan(0);
    for (const d of duelSettings) expect(validateValue(d, d.default, { maxLevel: 0 })).toMatchObject({ ok: true });
  });

  test("the center marker is read as the text it is", () => {
    expect(textSetting("duelCenterMarker")).toBe("flag");
  });
});

describe("a duel from start to end", () => {
  test("accepting a duel puts both players in it and tells them of the countdown", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    expect(isInDuel(a.id)).toBe(true);
    expect(isInDuel(b.id)).toBe(true);
    expect(a.frames.length).toBe(1);
    expect(b.frames.length).toBe(1);
    // It has not begun: no blow belongs to it yet.
    expect(areDueling(a.id, b.id)).toBe(false);
    expect(inActiveDuel(a.id)).toBe(false);
    expect(started.length).toBe(0);
  });

  test("the duel begins once the countdown is over", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    duelTick(Date.now() + 1000);
    expect(areDueling(a.id, b.id)).toBe(false);
    duelTick(afterCountdown());
    expect(areDueling(a.id, b.id)).toBe(true);
    expect(started.length).toBe(1);
  });

  test("leaving the game ends the duel for the one who stayed", () => {
    const [a, b] = fighting();
    onPlayerDisconnect(b.id);
    expect(ended.length).toBe(1);
    expect(ended[0].reason).toBe("disconnect");
    expect(ended[0].winner.id).toBe(a.id);
    expect(isInDuel(a.id)).toBe(false);
  });
});

describe("hits between the two of a duel", () => {
  test("nothing lands while the countdown runs, and no shield is spent on it", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    expect(duelShields(a.id, b.id)).toBe(true);
    expect(hit(a, b, 500)).toEqual({ damage: 0, absorbed: 0, toHealth: 0 });
    expect(b.stats.health).toBe(100);
    expect(duelCastRefusal(a.id, b.id, true)).toBe("The duel has not begun yet.");
    // Not at the ground either.
    expect(duelCastRefusal(a.id, null, true)).toBe("The duel has not begun yet.");
    expect(duelCastRefusal(a.id, null, false)).toBeNull();
  });

  test("once it has begun they hit each other as anyone does", () => {
    const [a, b] = fighting();
    expect(duelShields(a.id, b.id)).toBe(false);
    expect(duelCastRefusal(a.id, b.id, true)).toBeNull();
    expect(duelCastRefusal(a.id, null, true)).toBeNull();
    expect(hit(a, b, 30).toHealth).toBe(30);
    expect(b.stats.health).toBe(70);
    expect(ended.length).toBe(0);
  });

  test("the blow that would kill leaves 1 health and ends the duel for who dealt it", async () => {
    const [a, b] = fighting();
    const taken = hit(a, b, 500);
    expect(taken.toHealth).toBe(99);
    expect(taken.damage).toBe(99);
    expect(b.stats.health).toBe(1);
    await settle();
    expect(ended.length).toBe(1);
    expect(ended[0].reason).toBe("defeat");
    expect(ended[0].winner.id).toBe(a.id);
    expect(ended[0].loser.id).toBe(b.id);
    expect(isInDuel(a.id)).toBe(false);
    expect(isInDuel(b.id)).toBe(false);
  });

  test("damage over time and what is passed on are held to 1 health too", async () => {
    const [a, b] = fighting();
    b.stats.health = 10;
    const tick = takeHit(b, 50, { id: a.id, periodic: true });
    expect(tick.toHealth).toBe(9);
    b.stats.health -= tick.toHealth;
    expect(takeHit(b, 50, { id: a.id, periodic: true, passed: true }).toHealth).toBe(0);
    // What is nobody's blow (damage put off) does not kill a duelist either.
    expect(duelSpares(b, 40)).toBe(0);
    await settle();
    expect(ended[0].reason).toBe("defeat");
  });

  test("for a moment after the duel its two cannot harm each other", async () => {
    const [a, b] = fighting();
    hit(a, b, 500);
    await settle();
    expect(isInDuel(b.id)).toBe(false);
    // A blow that was already on its way.
    expect(duelShields(a.id, b.id)).toBe(true);
    expect(hit(a, b, 50).toHealth).toBe(0);
    expect(b.stats.health).toBe(1);
    expect(duelCastRefusal(a.id, b.id, true)).toBe("The duel is over.");
    // Healing each other is not held back.
    expect(duelShields(a.id, b.id, false)).toBe(false);
    setSystemTime(new Date(Date.now() + DUEL_GRACE_MS + 1));
    expect(duelShields(a.id, b.id)).toBe(false);
  });

  test("a minion's blow is its owner's", async () => {
    const [a, b] = fighting();
    setDuelOwnerOf((creatureId) => (creatureId === "7" ? String(a.id) : null));
    b.stats.health = 20;
    expect(takeHit(b, 80, { id: "creature:7" }).toHealth).toBe(19);
    await settle();
    expect(ended[0].winner.id).toBe(a.id);
  });
});

describe("everyone who has no part in a duel", () => {
  test("a player outside neither harms a duelist nor is harmed by one", () => {
    const [a] = fighting();
    const other = stand(120, 100);
    expect(hit(other, a, 40)).toEqual({ damage: 0, absorbed: 0, toHealth: 0 });
    expect(hit(a, other, 40)).toEqual({ damage: 0, absorbed: 0, toHealth: 0 });
    expect(a.stats.health).toBe(100);
    expect(other.stats.health).toBe(100);
    expect(duelCastRefusal(other.id, a.id, true)).toBe("That player is in a duel.");
    expect(duelCastRefusal(a.id, other.id, true)).toBe("You can only fight your opponent during a duel.");
  });

  test("a player outside does not heal a duelist, but a duelist heals themselves and others", () => {
    const [a] = fighting();
    const other = stand(120, 100);
    a.stats.health = 50;
    expect(takeHit(a, -30, { id: other.id }).toHealth).toBe(0);
    expect(duelCastRefusal(other.id, a.id, false)).toBe("That player is in a duel.");
    expect(takeHit(a, -30, { id: a.id }).toHealth).toBe(-30);
    expect(duelShields(a.id, other.id, false)).toBe(false);
  });

  test("the duelists of two duels do nothing to each other", () => {
    const [a] = fighting();
    const [c] = fighting();
    expect(duelShields(a.id, c.id)).toBe(true);
    expect(hit(a, c, 500).toHealth).toBe(0);
    expect(c.stats.health).toBe(100);
  });

  test("a creature of the world hurts a duelist as it hurts anyone", () => {
    const [a] = fighting();
    expect(duelShields("creature:99", a.id)).toBe(false);
    expect(hit("creature:99", a, 500).toHealth).toBe(500);
  });

  test("a minion of a player outside does nothing to a duelist", () => {
    const [a] = fighting();
    const other = stand(120, 100);
    setDuelOwnerOf(() => String(other.id));
    expect(hit("creature:7", a, 40).toHealth).toBe(0);
  });

  test("with no duel running nothing is held back", () => {
    const a = stand(100, 100), b = stand(140, 100);
    expect(duelShields(a.id, b.id)).toBe(false);
    expect(duelCastRefusal(a.id, b.id, true)).toBeNull();
    expect(hit(a, b, 500).toHealth).toBe(500);
  });
});

describe("how a duel ends", () => {
  const { loadGameSettings } = require("../systems/gamesettings/store");
  const settings = (values: Record<string, string>) =>
    loadGameSettings({ read: async () => Object.entries(values).map(([setting_key, value]) => ({ setting_key, value, updated_by: null, updated_at: 0 })) });
  const idle = (): number => setting("duelInactivitySeconds") * 1000 + 1;
  afterEach(async () => { await settings({}); });

  test("called off during the countdown nobody wins, and it never started", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    forfeitDuel(b.id);
    expect(ended.length).toBe(1);
    expect(ended[0]).toMatchObject({ reason: "cancelled", winner: null, loser: null });
    expect(started.length).toBe(0);
    // They did not fight: nothing keeps them from each other afterwards.
    expect(duelShields(a.id, b.id)).toBe(false);
    // Each was told of the countdown and of the end.
    expect(a.frames.length).toBe(2);
    expect(b.frames.length).toBe(2);
  });

  test("leaving the game during the countdown calls it off too", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    onPlayerDisconnect(a.id);
    expect(ended[0]).toMatchObject({ reason: "cancelled", winner: null });
  });

  test("who gives up a duel that has begun loses it", () => {
    const [a, b] = fighting();
    forfeitDuel(a.id);
    expect(ended[0].reason).toBe("forfeit");
    expect(ended[0].winner.id).toBe(b.id);
    expect(ended[0].loser.id).toBe(a.id);
  });

  test("the events say when, and who the two were", () => {
    const before = Date.now();
    const [a, b] = fighting();
    expect(started[0].time).toBeGreaterThanOrEqual(before);
    expect(started[0].players.map((p: any) => p.id)).toEqual([a.id, b.id]);
    expect(started[0].radius).toBe(duelRadiusPx("duelmap"));
    forfeitDuel(b.id);
    expect(ended[0].time).toBeGreaterThanOrEqual(before);
    expect(ended[0].players.map((p: any) => p.id)).toEqual([a.id, b.id]);
  });

  test("a player cannot be in two duels", () => {
    const a = stand(100, 100), b = stand(140, 100), c = stand(120, 100);
    expect(startDuel(a, b)).toBe(true);
    expect(startDuel(a, c)).toBe(false);
    expect(startDuel(c, b)).toBe(false);
    expect(isInDuel(c.id)).toBe(false);
  });

  test("one who does not attack in time loses; an attack that lands or not counts", () => {
    const [a, b] = fighting();
    const begun = started[0].time;
    setSystemTime(new Date(begun + idle() - 2000));
    // b goes at a: a blow counts whatever becomes of it.
    hit(b, a, 5);
    duelTick(begun + idle());
    expect(ended.length).toBe(1);
    expect(ended[0].reason).toBe("no_action");
    expect(ended[0].winner.id).toBe(b.id);
    setSystemTime();
  });

  test("when neither attacks in time nobody wins", () => {
    fighting();
    duelTick(started[0].time + idle());
    expect(ended[0]).toMatchObject({ reason: "no_action", winner: null, loser: null });
  });

  test("who leaves the ground of the duel loses it", () => {
    const [a, b] = fighting();
    b.location.position.x = 100 + duelRadiusPx("duelmap") + 200;
    duelTick(started[0].time + 1000);
    expect(ended[0].reason).toBe("left_radius");
    expect(ended[0].winner.id).toBe(a.id);
  });

  test("with the avoidance rules off the radius and the time without an attack do not end it", async () => {
    await settings({ duelAvoidanceEnabled: "0" });
    const [, b] = fighting();
    b.location.position.x = 100000;
    duelTick(started[0].time + 10 * 60 * 1000);
    expect(ended.length).toBe(0);
    expect(isInDuel(b.id)).toBe(true);
  });

  test("with the avoidance rules off, leaving the map, dying or being gone still ends it", async () => {
    await settings({ duelAvoidanceEnabled: "0" });
    let [a, b] = fighting();
    b.location.map = "elsewhere";
    duelTick(started[0].time + 1000);
    expect(ended[0].reason).toBe("left_radius");
    expect(ended[0].winner.id).toBe(a.id);

    ended.length = 0; started.length = 0;
    [a, b] = fighting();
    a.isDead = true;
    duelTick(started[0].time + 1000);
    expect(ended[0].reason).toBe("death");
    expect(ended[0].winner.id).toBe(b.id);

    ended.length = 0; started.length = 0;
    [a, b] = fighting();
    playerCache.remove(b.id);
    duelTick(started[0].time + 1000);
    expect(ended[0].reason).toBe("disconnect");
    expect(ended[0].winner.id).toBe(a.id);
    // One who is gone is still named.
    expect(ended[0].loser).toMatchObject({ id: b.id, username: b.username });
  });

  test("a death that was not the duel ends it at once", () => {
    const [a, b] = fighting();
    listener.emit(Events.PLAYER_DEATH, { player: a, killer: null });
    expect(ended[0].reason).toBe("death");
    expect(ended[0].winner.id).toBe(b.id);
  });

  test("leaving the map during the countdown calls the duel off", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    a.location.map = "elsewhere";
    duelTick(Date.now() + 500);
    expect(ended[0]).toMatchObject({ reason: "cancelled", winner: null });
    expect(started.length).toBe(0);
  });

  test("the ground of a duel is the radius setting in tiles", async () => {
    expect(setting("duelRadiusTiles")).toBe(15);
    expect(duelRadiusPx("duelmap")).toBe(15 * 16);
    await settings({ duelRadiusTiles: "30" });
    expect(duelRadiusPx("duelmap")).toBe(30 * 16);
  });
});
