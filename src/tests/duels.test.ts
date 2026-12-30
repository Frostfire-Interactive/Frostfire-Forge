import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { readFileSync } from "node:fs";
import { databaseModule } from "./setup";

// Duels (systems/duels.ts): the life of one, and what it lets through of the hits, heals and casts around it (systems/hits.ts).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { listener } = await import("../modules/event_bus");
const playerCache = (await import("../services/playermanager")).default;
const { DUEL_GRACE_MS, areDueling, cancelDuel, duelCastRefusal, duelRadiusPx, duelShields, duelSpares, duelTick, forfeitDuel, inActiveDuel, isInDuel, onPlayerDisconnect, setDuelOwnerOf, startDuel } = await import("../systems/duels");
const { Events } = await import("../systems/events");
const { SETTINGS, validateValue } = await import("../systems/gamesettings/registry");
const { setting, textSetting } = await import("../systems/gamesettings/store");
const { takeHit } = await import("../systems/hits");
const { clearDots, dotDebuffs } = await import("../systems/dots");
const layerManager = (await import("../services/layermanager")).default;
const { updatePlayerAOI } = await import("../socket/aoi");
const { applySpellEffects, clearSlows, clearStuns, isStunned } = await import("../systems/spelleffects");
const { addCarried, addModifier, carriedBy, clearModifiers, modifiersOf } = await import("../systems/modifiers");
await import("../systems/modifiereffects");
const { openDoors, passTime } = await import("../systems/aftermath");
await import("../systems/spellextras");
const { tiesOn, untie } = await import("../systems/ties");
const { targetProblem } = await import("../socket/summonstones");
const { command, dismiss, mayHarm, minionTarget, noteTarget, raise, setMinionWorld } = await import("../systems/creatures/minions");
const { normalizeTemplate } = await import("../systems/creatures/repository");
const { CreatureCombatSystem } = await import("../systems/creatures/engine");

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

describe("who may be challenged", () => {
  // The receiver's own check, as written: it is asked when a challenge is sent (by the challenger) and again when it
  // is accepted (by who was challenged), so each test asks it both ways round.
  const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const start = receiver.indexOf("export function duelRefusal(");
  const code = receiver.slice(start, receiver.indexOf("\n}\n", start) + 2).replace(/^export /, "");
  const layers = new Map<string, string>(), battles = new Map<string, string>();
  const names = ["shownName", "isHeld", "isInDuel", "isTrading", "duelRadiusPx", "playerLayer", "matchIdOf"];
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(`export function make({ ${names.join(", ")} }: any) { ${code}\nreturn duelRefusal; }`);
  const duelRefusal: (asker: any, asked: any) => string | null = new Function(`"use strict";\n${body.replace(/^export /gm, "")}\nreturn make;`)()({
    shownName: (name: string) => name,
    isHeld: () => false,
    isInDuel,
    isTrading: () => false,
    duelRadiusPx,
    playerLayer: (id: string) => layers.get(String(id)) ?? null,
    matchIdOf: (name: string) => battles.get(name) ?? null,
  });
  afterEach(() => {
    layers.clear();
    battles.clear();
  });

  test("nobody in a battleground, also when only one of the two is in it", () => {
    const a = stand(100, 100), b = stand(140, 100);
    battles.set(b.username, "match-1");
    expect(duelRefusal(a, b)).toBe("Duels are not allowed in battlegrounds.");
    expect(duelRefusal(b, a)).toBe("Duels are not allowed in battlegrounds.");
    battles.set(a.username, "match-1");
    expect(duelRefusal(a, b)).toBe("Duels are not allowed in battlegrounds.");
  });

  test("two who stand together and do nothing else may duel", () => {
    const a = stand(100, 100), b = stand(140, 100);
    expect(duelRefusal(a, b)).toBeNull();
    expect(duelRefusal(b, a)).toBeNull();
  });

  test("not while the challenger is in combat, when it is sent or when it is accepted", () => {
    const challenger = stand(100, 100), challenged = stand(140, 100);
    challenger.combat = true;
    expect(duelRefusal(challenger, challenged)).toBe("You cannot duel while in combat.");
    expect(duelRefusal(challenged, challenger)).toBe(`${challenger.username} is in combat.`);
  });

  test("not while the one challenged is in combat, when it is sent or when it is accepted", () => {
    const challenger = stand(100, 100), challenged = stand(140, 100);
    challenged.combat = true;
    expect(duelRefusal(challenger, challenged)).toBe(`${challenged.username} is in combat.`);
    expect(duelRefusal(challenged, challenger)).toBe("You cannot duel while in combat.");
  });

  test("a fight that began after the challenge was sent keeps it from being accepted", () => {
    const challenger = stand(100, 100), challenged = stand(140, 100);
    expect(duelRefusal(challenger, challenged)).toBeNull();
    challenger.combat = true;
    expect(duelRefusal(challenged, challenger)).not.toBeNull();
  });

  test("a player of another server node may be challenged, and is held to the same rules", () => {
    const a = stand(100, 100), b = stand(140, 100);
    // As this node sees a player another node holds.
    b.remote = true;
    expect(duelRefusal(a, b)).toBeNull();
    expect(duelRefusal(b, a)).toBeNull();
    b.combat = true;
    expect(duelRefusal(a, b)).toBe(`${b.username} is in combat.`);
    b.combat = false;
    b.location.position.x = 100 + duelRadiusPx("duelmap") + 50;
    expect(duelRefusal(a, b)).toBe(`${b.username} is too far away to duel.`);
  });

  test("nor one on another layer of the map", () => {
    const a = stand(100, 100), b = stand(140, 100);
    layers.set(a.id, "duelmap:layer_1").set(b.id, "duelmap:layer_2");
    expect(duelRefusal(a, b)).toBe(`${b.username} is too far away to duel.`);
    layers.set(b.id, "duelmap:layer_1");
    expect(duelRefusal(a, b)).toBeNull();
  });
});

describe("the layers of a map", () => {
  const real = layerManager.getPlayerLayer.bind(layerManager);
  const layers = new Map<string, string>();
  afterEach(() => {
    layers.clear();
    layerManager.getPlayerLayer = real;
  });
  const onLayers = () => { layerManager.getPlayerLayer = (id: string) => layers.get(String(id)) ?? null; };

  test("no duel is made between two on different layers", () => {
    onLayers();
    const a = stand(100, 100), b = stand(140, 100);
    layers.set(a.id, "duelmap:layer_1").set(b.id, "duelmap:layer_2");
    expect(startDuel(a, b)).toBe(false);
    expect(isInDuel(a.id)).toBe(false);
  });

  test("a duelist who crosses a block border is not taken down to a layer with room", async () => {
    const realBlock = layerManager.updatePlayerBlock.bind(layerManager), realMove = layerManager.movePlayerToLayer.bind(layerManager);
    // Wherever they step, a lower layer has room for them.
    layerManager.updatePlayerBlock = () => "duelmap:layer_1";
    layerManager.movePlayerToLayer = () => {};
    try {
      const [a] = fighting();
      const other = stand(300, 300);
      for (const p of [a, other]) p.aoi = { layerId: "duelmap:layer_2", aoiRadius: 500, mapChangeSequence: 0, playersInAOI: new Set() };
      await updatePlayerAOI(a);
      await updatePlayerAOI(other);
      expect(a.aoi.layerId).toBe("duelmap:layer_2");
      // (anyone else is: that is what the border does)
      expect(other.aoi.layerId).toBe("duelmap:layer_1");
    } finally {
      layerManager.updatePlayerBlock = realBlock;
      layerManager.movePlayerToLayer = realMove;
    }
  });

  test("a duelist who comes to a full layer stays on it, where anyone else is given another", () => {
    const realRoom = (layerManager as any).hasRoom;
    const [first, a, other] = [stand(100, 100), stand(100, 100), stand(100, 100)];
    try {
      const layer = layerManager.assignPlayerToLayer(first.id, "fullmap", 100, 100);
      (layerManager as any).hasRoom = () => false;
      expect(layerManager.assignPlayerToLayer(a.id, "fullmap", 100, 100, layer, true)).toBe(layer);
      expect(layerManager.assignPlayerToLayer(other.id, "fullmap", 100, 100, layer)).not.toBe(layer);
    } finally {
      (layerManager as any).hasRoom = realRoom;
      for (const p of [first, a, other]) layerManager.removePlayerFromLayer(p.id);
    }
  });

  test("a duelist taken to another layer has left the duel's ground", () => {
    onLayers();
    const a = stand(100, 100), b = stand(140, 100);
    layers.set(a.id, "duelmap:layer_1").set(b.id, "duelmap:layer_1");
    startDuel(a, b);
    duelTick(afterCountdown());
    layers.set(b.id, "duelmap:layer_2");
    duelTick(afterCountdown() + 500);
    expect(ended[0]).toMatchObject({ reason: "left_radius" });
    expect(ended[0].winner.id).toBe(a.id);
  });
});

describe("what a spell leaves on a duelist", () => {
  const nothing = () => {};
  const stun = { id: 9001, name: "Test Stun", icon: null, damage: 0, effects: [{ type: "stun", duration: 30 }] } as any;
  const slow = { id: 9002, name: "Test Slow", icon: null, damage: 0, effects: [{ type: "slow", value: 50, duration: 30 }] } as any;
  afterEach(() => {
    for (const p of players) {
      clearStuns(p.id);
      clearSlows(p.id);
      clearModifiers(p.id);
      p.stunnedUntil = 0;
    }
  });

  test("the stuns and slows of the two go with the duel", async () => {
    const [a, b] = fighting();
    await applySpellEffects(stun, a, b, nothing, nothing);
    await applySpellEffects(slow, a, b, nothing, nothing);
    expect(isStunned(b)).toBe(true);
    expect(b.slowPercent).toBe(50);
    forfeitDuel(b.id);
    expect(isStunned(b)).toBe(false);
    expect(b.slowPercent).toBe(0);
  });

  test("a stun somebody else put on a duelist before the duel stays", async () => {
    const a = stand(100, 100), b = stand(140, 100), other = stand(120, 100);
    await applySpellEffects(stun, other, b, nothing, nothing);
    startDuel(a, b);
    duelTick(afterCountdown());
    forfeitDuel(a.id);
    expect(isStunned(b)).toBe(true);
  });

  test("a spell from outside leaves nothing on a duelist, however it reaches them", async () => {
    const [, b] = fighting();
    const other = stand(120, 100);
    await applySpellEffects(stun, other, b, nothing, nothing);
    expect(isStunned(b)).toBe(false);
    // (a player of another server node is outside as well: this node does not hold them)
    await applySpellEffects(slow, { id: "someone-of-another-node", username: "far", remote: true }, b, nothing, nothing);
    expect(b.slowPercent ?? 0).toBe(0);
  });

  test("a spell that was on its way when the duel ended leaves nothing on the loser", async () => {
    const [a, b] = fighting();
    forfeitDuel(b.id);
    await applySpellEffects(stun, a, b, nothing, nothing);
    expect(isStunned(b)).toBe(false);
  });

  test("a creature of the world stuns a duelist as it stuns anyone", async () => {
    const [, b] = fighting();
    await applySpellEffects(stun, { id: "creature:55", username: "Wolf", isCreature: true }, b, nothing, nothing);
    expect(isStunned(b)).toBe(true);
  });
});

describe("the minions of duelists", () => {
  const minion = (owner: any) => ({ owner: String(owner.id), minion: { open: false } }) as any;

  test("the two of a running duel harm each other's minions, where nobody else could", () => {
    const [a, b] = fighting();
    expect(mayHarm(a, minion(b))).toBe(true);
    expect(mayHarm(b, minion(a))).toBe(true);
    expect(mayHarm(a, minion(a))).toBe(false);
  });

  test("not before the duel has begun", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    expect(mayHarm(a, minion(b))).toBe(false);
  });

  test("going at the opponent's minion is fighting the duel: who does only that does not lose for not attacking", () => {
    const idle = () => setting("duelInactivitySeconds") * 1000 + 1;
    // (a creature held on another node: the hit is sent on, which is all this needs of the world)
    const combat = new CreatureCombatSystem({} as any, { markPlayerInCombat: () => {} } as any);
    const [a, b] = fighting();
    const begun = started[0].time;
    setSystemTime(new Date(begun + idle() - 2000));
    hit(b, a, 5);
    combat.damageCreature({ id: 1, remote: true, owner: String(b.id) } as any, String(a.id), 5, Date.now());
    duelTick(begun + idle());
    expect(ended).toHaveLength(0);
    // A creature of the world's is not the opponent: hitting one is no part of the duel.
    setSystemTime(new Date(begun + 2 * idle() - 2000));
    hit(b, a, 5);
    combat.damageCreature({ id: 2, remote: true } as any, String(a.id), 5, Date.now());
    duelTick(begun + 2 * idle());
    expect(ended[0]).toMatchObject({ reason: "no_action" });
    expect(ended[0].winner.id).toBe(b.id);
    setSystemTime();
  });

  const calls = { type: "minion", creature: "Bones", cast: "fling", value: 17, health: 30, count: 1, most: 2, duration: 60 };
  /** As much of the creature system as calling a minion and sending it away needs. */
  const withMinions = () => {
    const bones = normalizeTemplate({ id: 1, name: "Bones", attack_speed_ms: 2000, move_speed_run: 7 });
    setMinionWorld({
      combat: { tickMinionAuras: () => {}, removeUnit: () => {} } as any, sync: { onSpawn: () => {}, onDespawn: () => {} } as any, grid: () => undefined,
      templateNamed: () => bones, template: () => bones, despawn: () => {},
    });
  };

  test("when the duel is over the minions of the two let go of each other, and keep what else they attack", async () => {
    withMinions();
    const [a, b] = fighting(), c = stand(120, 100);
    const raised = [...(await raise(a, { name: "Call" } as any, calls)), ...(await raise(b, { name: "Call" } as any, calls)), ...(await raise(c, { name: "Call" } as any, calls))];
    try {
      const [ofA, ofB] = raised;
      // The winner's go at the loser, by order; the loser's go at the winner's minion; a third player's at a creature.
      command(a, String(b.id), 50, 60);
      noteTarget(String(b.id), `c:${ofA!.id}`, true);
      noteTarget(String(c.id), "c:999999", true);
      expect(minionTarget(a.id)).toBe(String(b.id));
      hit(a, b, 500);
      await settle();
      expect(ended).toHaveLength(1);
      expect(minionTarget(a.id)).toBeNull();
      expect(ofA!.minion!.order).toBeNull();
      expect(minionTarget(b.id)).toBeNull();
      expect(ofB!.minion!.order).toBeNull();
      expect(minionTarget(c.id)).toBe("c:999999");
    } finally {
      for (const minion of raised) dismiss(minion);
    }
  });

  test("the rest of a spell that lands after the duel does not send the minions at the other again", async () => {
    withMinions();
    const [a, b] = fighting();
    const raised = [...(await raise(a, { name: "Call" } as any, calls)), ...(await raise(b, { name: "Call" } as any, calls))];
    try {
      const [ofA, ofB] = raised;
      hit(a, b, 500);
      await settle();
      expect(ended).toHaveLength(1);
      // A later strike of the finishing spell, on the loser and on their minion, and an order of a spell already cast.
      noteTarget(String(a.id), String(b.id), true);
      noteTarget(String(a.id), `c:${ofB!.id}`, true);
      command(a, String(b.id), 50, 60);
      expect(minionTarget(a.id)).toBeNull();
      expect(ofA!.minion!.order).toBeNull();
      // Once the moment after the duel is over they may fight again, as any two players.
      setSystemTime(new Date(Date.now() + DUEL_GRACE_MS + 1));
      noteTarget(String(a.id), String(b.id), true);
      expect(minionTarget(a.id)).toBe(String(b.id));
    } finally {
      setSystemTime();
      for (const minion of raised) dismiss(minion);
    }
  });

  test("a minion that attacks something else keeps its target when its owner's duel ends", async () => {
    withMinions();
    const [a, b] = fighting();
    const raised = await raise(a, { name: "Call" } as any, calls);
    try {
      noteTarget(String(a.id), "c:999999", true);
      forfeitDuel(b.id);
      await settle();
      expect(minionTarget(a.id)).toBe("c:999999");
    } finally {
      for (const minion of raised) dismiss(minion);
    }
  });

  test("nobody outside harms a duelist's minion, and a duelist harms nobody else's", () => {
    const [a] = fighting();
    const other = stand(120, 100);
    const open = (owner: any) => ({ owner: String(owner.id), minion: { open: true } }) as any;
    expect(mayHarm(other, open(a))).toBe(false);
    expect(mayHarm(a, open(other))).toBe(false);
  });
});

describe("stat changes the two of a duel put on each other", () => {
  const nothing = () => {};
  const sunder = { id: 9003, name: "Test Sunder", icon: null, damage: 0, effects: [{ type: "modifier", stat: "armor", value: -20, duration: 30 }] } as any;
  const armorChange = (p: any) => modifiersOf(p).flatMap((m: any) => m.changes).find((c: any) => c.stat === "armor");
  afterEach(() => { for (const p of players) clearModifiers(p.id); });

  test("less armor from the opponent goes with the duel", async () => {
    const [a, b] = fighting();
    await applySpellEffects(sunder, a, b, nothing, nothing);
    expect(armorChange(b)).toMatchObject({ value: -20, by: String(a.id) });
    forfeitDuel(b.id);
    expect(armorChange(b)).toBeUndefined();
    expect(modifiersOf(b)).toHaveLength(0);
  });

  test("what somebody else put on a duelist before the duel stays", async () => {
    const a = stand(100, 100), b = stand(140, 100), other = stand(120, 100);
    await applySpellEffects(sunder, other, b, nothing, nothing);
    startDuel(a, b);
    duelTick(afterCountdown());
    forfeitDuel(b.id);
    expect(armorChange(b)).toMatchObject({ value: -20, by: String(other.id) });
  });

  test("a spell that holds more than the opponent's change keeps the rest", async () => {
    const [a, b] = fighting();
    // The same spell, by name, also gave them something of their own.
    addModifier(b, "Test Sunder", { stat: "damage_dealt", value: 10, seconds: 30 }, { icon: null, particles: null });
    await applySpellEffects(sunder, a, b, nothing, nothing);
    forfeitDuel(b.id);
    expect(armorChange(b)).toBeUndefined();
    expect(modifiersOf(b).flatMap((m: any) => m.changes).map((c: any) => c.stat)).toEqual(["damage_dealt"]);
  });

  test("a change that is good for who has it stays, whoever gave it", async () => {
    const [a, b] = fighting();
    addModifier(b, "Test Blessing", { stat: "armor", value: 20, seconds: 30, by: String(a.id) }, { icon: null, particles: null });
    forfeitDuel(b.id);
    expect(armorChange(b)).toMatchObject({ value: 20 });
  });
});

describe("damage a duelist put off", () => {
  /** What is still to come of the hits a player put off, by whose they were. */
  const owed = (p: any): { by?: string; sum: number }[] =>
    carriedBy(p, "owed").flatMap(({ carried }: any) => carried.more.parts.map((part: any) => ({ by: part.by, sum: Math.round(part.each * part.left) })));
  /** Half of what they take comes later, over five seconds. */
  const putsOff = (p: any) => addCarried(p, "Test Stagger", { type: "delay_damage", value: 50, casterId: String(p.id), more: { over: 5 }, seconds: 60 }, { icon: null, particles: null });
  afterEach(() => { for (const p of players) clearModifiers(p.id); });

  test("what is owed of the opponent's hits is not paid once the duel is over", () => {
    const [a, b] = fighting();
    putsOff(b);
    expect(hit(a, b, 40).toHealth).toBe(20);
    expect(owed(b)).toEqual([{ by: String(a.id), sum: 20 }]);
    forfeitDuel(b.id);
    expect(owed(b)).toEqual([]);
  });

  test("what is owed of a creature's hit, or of a fight before the duel, is still paid", () => {
    const a = stand(100, 100), b = stand(140, 100), other = stand(120, 100);
    putsOff(b);
    hit(other, b, 20);
    hit({ id: "creature:9" }, b, 20);
    startDuel(a, b);
    duelTick(afterCountdown());
    hit(a, b, 20);
    expect(owed(b)).toHaveLength(3);
    forfeitDuel(b.id);
    expect(owed(b)).toEqual([{ by: String(other.id), sum: 10 }, { by: "creature:9", sum: 10 }]);
  });
});

describe("damage somebody outside would take for a duelist", () => {
  test("is not taken off the opponent's hit: nobody outside takes any of it", async () => {
    const [a, b] = [stand(100, 100), stand(140, 100)], friend = stand(120, 100);
    addCarried(b, "Step In", { type: "share_damage", value: 50, casterId: String(friend.id), harms: false, more: { with: "caster" }, seconds: 60 } as any, { icon: null, particles: null });
    // Outside a duel the friend takes their half.
    expect(takeHit(b, 40, { id: "creature:9" }).toHealth).toBe(20);
    startDuel(a, b);
    duelTick(afterCountdown());
    expect(takeHit(b, 40, { id: String(a.id) }).toHealth).toBe(40);
    // A creature's hit is still shared.
    expect(takeHit(b, 40, { id: "creature:9" }).toHealth).toBe(20);
  });
});

describe("two duelists of one party", () => {
  test("a direct cast puts them in combat and breaks vanish, as between any two who fight", () => {
    const combat = readFileSync(new URL("../socket/handlers/combat.ts", import.meta.url), "utf8");
    expect(combat).toContain("const sideBySide = isInParty && !duelFoe;");
    expect(combat).toContain("if (!sideBySide && !isSelf) {");
    expect(combat).toContain("if (currentPlayer.isVanished && !isSelf && !sideBySide) {");
  });
});

describe("a duelist who is taken away", () => {
  test("a summon by a player is refused while its target is in a duel", () => {
    const [a, b] = fighting();
    const said = (p: any) => targetProblem({ id: p.id, username: "cat", location: { map: "town" } }, false);
    expect(said(b)).toBe("Cat is in a duel.");
    expect(said(a)).toBe("Cat is in a duel.");
    forfeitDuel(b.id);
    expect(said(b)).toBeNull();
  });

  test("staff calls a duel that had begun off: nobody wins and nobody loses", () => {
    const [a, b] = fighting();
    ended.length = 0;
    expect(cancelDuel(b.id)).toBe(true);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ reason: "cancelled", winner: null, loser: null });
    expect(isInDuel(a.id)).toBe(false);
    expect(isInDuel(b.id)).toBe(false);
  });

  test("every move by staff calls the duel off before it moves anyone", () => {
    const source = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8");
    /** The text from `from` up to the first `move` after it. */
    const before = (text: string, from: string, move: string): string => {
      const at = text.indexOf(from);
      expect(at).toBeGreaterThan(-1);
      const end = text.indexOf(move, at);
      expect(end).toBeGreaterThan(at);
      return text.slice(at, end);
    };
    const receiver = source("../socket/receiver.ts"), commands = source("../socket/handlers/commands.ts"), editors = source("../socket/handlers/editors.ts");
    // The Player Editor puts a player somewhere, on their map or another.
    expect(before(receiver, "relocate: async (target, map, x, y, direction) => {", "forceStopPlayerMovement(target)")).toContain("cancelDuel(target.id)");
    // /summon, here and from another node.
    expect(before(receiver, 'registerPlayerAction("cells-summon"', "teleportPlayerWrapper(target, map, x, y)")).toContain("cancelDuel(target.id)");
    expect(before(commands, 'case "SUMMON"', "summonMove(")).toContain("cancelDuel(targetPlayer.id)");
    // /teleport and /warp move the admin, and so does making a map.
    expect(before(commands, 'case "TELEPORT"', "player.setLocation(")).toContain("cancelDuel(currentPlayer.id)");
    expect(before(commands, 'case "WARP"', "player.setLocation(")).toContain("cancelDuel(currentPlayer.id)");
    expect(before(editors, "const made = await requestCreateMap(request)", "player.setLocation(")).toContain("cancelDuel(currentPlayer.id)");
    // /respawn, here and from another node, and going to a place from the Creature Editor or the Cutscene Editor.
    expect(before(commands, "async function respawnPlayer(", "player.setLocationByUsername(")).toContain("cancelDuel(targetPlayer.id)");
    expect(before(editors, 'if (result.kind === "goto" && result.goto) {', "placePlayer(")).toContain("cancelDuel(currentPlayer.id)");
    expect(before(editors, "const gotoY = Number(goto?.y);", "placePlayer(")).toContain("cancelDuel(currentPlayer.id)");
  });

  test("there is nothing to call off for a player who is in no duel", () => {
    const a = stand(100, 100);
    ended.length = 0;
    expect(cancelDuel(a.id)).toBe(false);
    expect(ended).toHaveLength(0);
  });
});

describe("what the finishing hit leaves on the loser", () => {
  const nothing = () => {};
  const bleed = { id: 9010, name: "Test Bleed", icon: null, damage: 10, effects: [{ type: "damage_over_time", value: 5, duration: 30, interval: 1 }] } as any;
  const stun = { id: 9011, name: "Test Finisher Stun", icon: null, damage: 10, effects: [{ type: "stun", duration: 30 }] } as any;
  const slow = { id: 9012, name: "Test Finisher Slow", icon: null, damage: 10, effects: [{ type: "slow", value: 50, duration: 30 }] } as any;
  afterEach(() => {
    for (const p of players) {
      clearDots(p.id);
      clearStuns(p.id);
      clearSlows(p.id);
      clearModifiers(p.id);
      p.stunnedUntil = 0;
    }
  });

  test("the duel is decided with the hit, before it has ended: nothing harmful passes between the two from then on", () => {
    const [a, b] = fighting();
    hit(a, b, 500);
    expect(b.stats.health).toBe(1);
    // (the end waits until the hit has been taken off)
    expect(isInDuel(b.id)).toBe(true);
    expect(duelShields(a.id, b.id)).toBe(true);
    expect(duelShields(b.id, a.id)).toBe(true);
    expect(duelCastRefusal(String(a.id), String(b.id), true)).toBe("The duel is over.");
    expect(hit(a, b, 50).toHealth).toBe(0);
  });

  test("its damage over time, stun and slow are not put on them", async () => {
    const [a, b] = fighting();
    // As a cast lands: the hit first, then at once what its spell leaves, with the end of the duel still to come.
    hit(a, b, 500);
    await Promise.all([bleed, stun, slow].map((spell) => applySpellEffects(spell, a, b, nothing, nothing)));
    await settle();
    expect(isInDuel(b.id)).toBe(false);
    expect(dotDebuffs(b)).toHaveLength(0);
    expect(isStunned(b)).toBe(false);
    expect(b.slowPercent ?? 0).toBe(0);
  });

  test("what was being put on when the duel was decided does not come after its end", async () => {
    const [a, b] = fighting();
    // Each of these waits for a moment before it is stored, and the duel is decided and ended in that moment.
    const onTheWay = [bleed, stun, slow].map((spell) => applySpellEffects(spell, a, b, nothing, nothing));
    hit(a, b, 500);
    await Promise.all(onTheWay);
    await settle();
    expect(dotDebuffs(b)).toHaveLength(0);
    expect(isStunned(b)).toBe(false);
    expect(b.slowPercent ?? 0).toBe(0);
  });

  test("a hit that does not finish it leaves what its spell brings", async () => {
    const [a, b] = fighting();
    hit(a, b, 10);
    await applySpellEffects(bleed, a, b, nothing, nothing);
    expect(dotDebuffs(b)).toHaveLength(1);
  });
});

describe("what the two of a duel hold on each other", () => {
  const nothing = () => {};
  /** A spell that ties its target to the caster in the four ways that deal damage by themselves. */
  const hex = {
    id: 9020, name: "Test Hex", icon: null, damage: 0,
    effects: [
      { type: "link", value: 50, duration: 30 },
      { type: "debt", value: 50, duration: 30 },
      { type: "later", cast: "Test Strike", duration: 30 },
      { type: "doll", value: 50, duration: 30 },
    ],
  } as any;
  const KINDS = ["link", "debt", "later", "doll"] as const;
  const tied = (p: any) => KINDS.filter((kind) => tiesOn(String(p.id), kind).length > 0);
  const carried = (p: any) => modifiersOf(p).flatMap((m: any) => m.carried ?? []).map((c: any) => c.type).sort();
  afterEach(() => {
    for (const p of players) {
      clearModifiers(p.id);
      untie(String(p.id));
    }
  });

  test("a link, a debt, a strike that waits and a doll end with the duel, and show no more", async () => {
    const [a, b] = fighting();
    await applySpellEffects(hex, a, b, nothing, nothing);
    expect(tied(b)).toEqual([...KINDS]);
    expect(carried(b)).toEqual(["debt", "doll", "later", "link"]);
    forfeitDuel(b.id);
    expect(tied(b)).toEqual([]);
    expect(carried(b)).toEqual([]);
    expect(modifiersOf(b)).toHaveLength(0);
  });

  test("a debt that ended with the duel is not paid, and a strike that waited does not come", async () => {
    const [a, b] = fighting();
    await applySpellEffects(hex, a, b, nothing, nothing);
    const came: string[] = [];
    const was = openDoors({ pay: () => { came.push("paid"); }, later: () => { came.push("struck"); } });
    try {
      forfeitDuel(b.id);
      passTime(Date.now() + 60_000);
      expect(came).toEqual([]);
    } finally {
      openDoors(was);
    }
  });

  test("what somebody else holds on a duelist stays", async () => {
    const a = stand(100, 100), b = stand(140, 100), other = stand(120, 100);
    await applySpellEffects(hex, other, b, nothing, nothing);
    startDuel(a, b);
    duelTick(afterCountdown());
    forfeitDuel(b.id);
    expect(tied(b)).toEqual([...KINDS]);
    expect(carried(b)).toEqual(["debt", "doll", "later", "link"]);
  });

  test("both of the two are let go, the winner as the loser", async () => {
    const [a, b] = fighting();
    await applySpellEffects(hex, b, a, nothing, nothing);
    forfeitDuel(b.id);
    expect(tied(a)).toEqual([]);
    expect(carried(a)).toEqual([]);
  });
});
