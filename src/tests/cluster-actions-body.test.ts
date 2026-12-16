import { afterEach, beforeEach, expect, mock, spyOn, test } from "bun:test";
import { grantKey, grants } from "../cluster/grants";
import { linkCalls } from "../cluster/linkcalls";
import { MemoryStore } from "../cluster/memorystore";
import { mirrorOwner, mirrorPlayers } from "../cluster/mirrors";
import log from "../modules/logger";
import * as bodies from "../systems/activities/bodies";
import { BODY, ORIGINALS, type Activity } from "../systems/activities/model";
import type { RemoteGatherer } from "../systems/gathering/remote";
import { linkPair, settle } from "./cluster-fakelink";
import { playing } from "./gathering-helpers";
import { databaseModule, mockQuery } from "./setup";

// Dead creatures near a border: what the server they lie on answers a neighbor's player, and what a neighbor's viewer is told.
mock.module("../controllers/sqldatabase", () => databaseModule({ default: mockQuery }));
mock.module("../config/settings.json", () => ({ default: { creatures: {} }, creatures: {} }));

const { answerBody } = await import("../systems/activities/bodyremote");
const { default: creatures, creatureGhostKind: kind } = await import("../systems/creatures") as any;
const { createAuras } = await import("../systems/creatures/auras");
const { AIState } = await import("../systems/creatures/types");
const { default: playerCache } = await import("../services/playermanager");

const WOLF = 7, SKIN = 1;
const hides = [{ item: "Copper Ore", quantity: 2 }];
const of = { type: "beast", level: 5, template: 30 };
const skin = (over: Partial<Activity> = {}): Activity => ({ ...ORIGINALS.gathering, id: SKIN, builtin: null, name: "Skin", verb: "skin", where: "creatures", body: { ...BODY }, ...over });
const rule = { ...playing().rule, activity_id: SKIN, gives: [{ item: "Copper Ore", chance: 100, min: 1, max: 3, skill: 0 }], creatures: { types: [{ type: "beast", from: 1, to: 10 }], named: [] } };

const remote = (over: Partial<RemoteGatherer> = {}): RemoteGatherer => ({
  id: "7", username: "alice", map: "main", layerId: "L1", x: 110, y: 100, dead: false, stunned: false, casting: false, moving: false, inCombat: false, hasRoom: true, ...over,
});
const stands = (over: Record<string, unknown> = {}) => ({ id: "7", username: "alice", remote: true, mirrorFrom: "b", location: { map: "main", position: { x: 110, y: 100 } }, ...over });

let out: { warn: string[]; info: string[] }, loot: string[], lies: boolean;
const restores: Array<() => void> = [];

const deps = {
  bodyOn: (id: number) => (lies && id === WOLF ? { map: "main", layerId: "L1", x: 100, y: 100, of, state: bodies.bodyState(id)! } : null),
  ownerOf: mirrorOwner, mirrorOf: (id: string) => mirrorPlayers.get(id) as any, lag: () => 1000,
};
const ask = (phase: string, over: object = {}, from = "b") => answerBody({ phase, creatureId: WOLF, activity: SKIN, gatherer: remote(), gives: hides, ...over } as any, from, deps);

beforeEach(() => {
  out = { warn: [], info: [] }, loot = [], lies = true;
  for (const level of ["warn", "info"] as const) {
    const spied = spyOn(log, level).mockImplementation((message: string) => { out[level].push(String(message)); });
    restores.push(() => spied.mockRestore());
  }
  const lootOf = bodies.setLootOf(() => loot);
  restores.push(() => bodies.setLootOf(lootOf));
  bodies.useActivities([skin()], [rule]);
  bodies.died(WOLF, ["alice"], false);
  bodies.lootKnown(WOLF);
  mirrorPlayers.set("7", stands());
});
afterEach(() => {
  bodies.forgetBody(WOLF);
  bodies.useActivities([], []);
  mirrorPlayers.clear();
  linkCalls.detach();
  for (const restore of restores.splice(0).reverse()) restore();
});

test("a start holds the body, and a finish uses it up and hands over what was settled, once", async () => {
  expect(await ask("start")).toEqual({ ok: true });
  expect(bodies.isHeld(WOLF)).toBe(true);
  expect(await ask("finish")).toEqual({ ok: true, gives: hides });
  expect(bodies.bodyState(WOLF)!.used).toEqual([SKIN]);
  expect([bodies.isHeld(WOLF), bodies.bodyGoes(WOLF, 1e15)]).toEqual([false, true]);
  expect(out.info.filter((line) => line.includes("alice") && line.includes("2 x Copper Ore"))).toHaveLength(1);
  expect(await ask("finish")).toEqual({ ok: false, reason: "lost" });
});

test("a player here who was faster leaves nothing for the one over the border, and the other way around", async () => {
  await ask("start");
  bodies.useUp(WOLF, SKIN);
  expect(await ask("finish")).toEqual({ ok: false, reason: "lost" });
  bodies.giveBack(WOLF, SKIN);
  expect(await ask("finish")).toMatchObject({ ok: true });
  expect(bodies.useUp(WOLF, SKIN)).toBe(false);
});

test("what is handed over is parked before the answer goes out, so that it outlives a lost answer", async () => {
  const store = new MemoryStore();
  grants.attach(store, "a");
  restores.push(() => grants.detach());
  const answer = await ask("finish");
  expect([answer.ok, typeof answer.grantId]).toEqual([true, "string"]);
  expect(JSON.parse(String(await store.get(grantKey(answer.grantId!))))).toMatchObject({ username: "alice", items: [{ itemName: "Copper Ore", quantity: 2 }], copper: 0, call: "BODY_REQUEST" });
});

test("a start or a finish that cannot be is refused: who asks, where they stand, and how they are", async () => {
  const cases: Array<[string, object, string | undefined, string, string]> = [
    // [what, over, from, the reason of a start, the reason of a finish]
    ["another server's player", {}, "c", "gone", "gone"],
    ["another player's id", { gatherer: remote({ id: "8" }) }, undefined, "gone", "gone"],
    ["another player's name", { gatherer: remote({ username: "mallory" }) }, undefined, "gone", "gone"],
    ["no position", { gatherer: remote({ x: undefined as any }) }, undefined, "gone", "gone"],
    ["far from its mirror", { gatherer: remote({ x: 400 }) }, undefined, "gone", "lost"],
    ["another layer", { gatherer: remote({ layerId: "L2" }) }, undefined, "gone", "lost"],
    ["dead", { gatherer: remote({ dead: true }) }, undefined, "dead", "dead"],
    ["stunned", { gatherer: remote({ stunned: true }) }, undefined, "stunned", "stunned"],
    ["in combat", { gatherer: remote({ inCombat: true }) }, undefined, "combat", "combat"],
    ["full bags", { gatherer: remote({ hasRoom: false }) }, undefined, "full", "full"],
    ["no such activity", { activity: 99 }, undefined, "gone", "lost"],
    ["no such body", { creatureId: 99 }, undefined, "gone", "lost"],
  ];
  bodies.useActivities([skin({ peace: true })], [rule]);
  for (const [what, over, from, start, finish] of cases) {
    expect(await ask("start", over, from), `start: ${what}`).toEqual({ ok: false, reason: start } as any);
    expect(await ask("finish", over, from), `finish: ${what}`).toEqual({ ok: false, reason: finish } as any);
  }
  mirrorPlayers.set("7", stands({ location: { map: "main", position: { x: 400, y: 100 } } }));
  expect(await ask("start", { gatherer: remote({ x: 400 }) })).toEqual({ ok: false, reason: "far" });
  expect([bodies.isHeld(WOLF), bodies.bodyState(WOLF)!.used]).toEqual([false, []]);
});

test("the body's own rules hold for a neighbor's player", async () => {
  loot = ["rita"];
  expect(await ask("start")).toEqual({ ok: false, reason: "unlooted" });
  bodies.useActivities([skin({ body: { ...BODY, looted: false, who: "group" } })], [rule]);
  bodies.died(WOLF, ["rita"], false);
  expect(await ask("start")).toEqual({ ok: false, reason: "notyours" });
});

test("more than the rule set gives, what is no list, and no phase are refused and logged", async () => {
  for (const over of [{ gives: [{ item: "Copper Ore", quantity: 40 }] }, { gives: [{ item: "Crown", quantity: 1 }] }, { gives: "all" }, { phase: "take" }]) {
    out.warn.length = 0;
    expect(await ask("finish", over)).toEqual({ ok: false, reason: "failed" });
    expect(out.warn.length, JSON.stringify(over)).toBe(1);
    expect(out.warn[0]).toContain("alice");
  }
  expect(bodies.bodyState(WOLF)!.used).toEqual([]);
});

test("one who breaks off lets go, and one whose server went down is let go when the hold runs out", async () => {
  await ask("start");
  expect(await ask("leave", {}, "c")).toEqual({ ok: false, reason: "gone" });
  expect(bodies.isHeld(WOLF)).toBe(true);
  // wherever they stand by then
  expect(await ask("leave", { gatherer: remote({ x: 900 }) })).toEqual({ ok: true });
  expect(bodies.isHeld(WOLF)).toBe(false);
  await ask("start");
  expect([bodies.isHeld(WOLF), bodies.isHeld(WOLF, Date.now() + 120_000)]).toEqual([true, false]);
});

// ------------------------------------------------------------------ what a neighbor's viewer is told

test("a viewer of a body on another server is told what they can do on it as its state comes in", () => {
  const ID = 779001, told: any[] = [];
  const ann: any = {
    id: "u7", username: "Ann", location: { map: "main.json", position: { x: 300, y: 300 } }, stats: {},
    wt: { readyState: 1, send: (packet: Uint8Array) => { const { type, data } = JSON.parse(new TextDecoder().decode(packet)); if (type === "CREATURE_USES") told.push(data.uses.map((one: any) => one.name)); } },
  };
  bodies.useActivities([skin()], [{ ...rule, creatures: { types: [], named: [30] } }]);
  const state = { used: [], group: ["ann"], looters: ["ann"], personal: false };
  playerCache.add("u7", ann);
  restores.push(() => { playerCache.remove("u7"); creatures.sync.forget("u7"); kind.despawn(ID); });
  expect(kind.spawn({
    id: ID, templateId: 30, spawnId: 0, map: "main", layerId: null, x: 300, y: 300, dir: "down", moving: false, level: 5, health: 0, maxHealth: 50,
    state: AIState.DEAD, victimId: null, tapper: null, casting: null, auras: [], looters: ["ann"], body: state,
  }, "b")).toBe(true);
  const viewers = spyOn(creatures.sync, "viewersOf").mockImplementation((id: any) => new Set(id === ID ? ["u7"] : []));
  restores.push(() => viewers.mockRestore());
  kind.update(ID, { looters: [], body: { ...state, looters: [] } });
  expect(told).toEqual([["Skin"]]);
  kind.update(ID, { health: 0 });
  expect(told).toHaveLength(1);
  kind.update(ID, { body: { ...state, looters: [], used: [SKIN] } });
  expect(told).toEqual([["Skin"], []]);
  // what is no state of a body is none
  kind.update(ID, { body: { used: "all" } });
  expect(creatures.bodySeenBy(ann, ID)).toBeNull();
});

test("what is shown of a body over the border is its state, and nothing for one that lives", () => {
  const ID = 779002;
  const wolf: any = {
    id: ID, templateId: 30, spawnId: 0, map: "main", layerId: null, x: 1, y: 1, dir: "down", level: 5, health: 5, maxHealth: 5, state: AIState.IDLE, move: null, casting: null, auras: createAuras(),
    combat: { threat: { victimId: null }, tapper: null },
  };
  creatures.registry.add(wolf);
  restores.push(() => { creatures.registry.remove(ID); bodies.forgetBody(ID); });
  expect(kind.state(ID).body).toBeNull();
  wolf.state = AIState.DEAD;
  bodies.died(ID, ["ann"], true);
  bodies.lootKnown(ID);
  expect(kind.state(ID).body).toEqual({ used: [], group: ["ann"], looters: [], personal: true });
});

test("the server asks itself nothing: its handler answers a neighbor's call", async () => {
  const { LinkCalls } = await import("../cluster/linkcalls");
  const { a, b } = linkPair(), caller = new LinkCalls();
  caller.attach(a);
  linkCalls.attach(b);
  const asked = caller.call<any>("b", "BODY_REQUEST", { phase: "start", creatureId: 1, activity: 1, gatherer: remote(), gives: [] });
  await settle();
  expect(await asked).toMatchObject({ ok: true, answer: { ok: false, reason: "gone" } });
  caller.detach();
});
