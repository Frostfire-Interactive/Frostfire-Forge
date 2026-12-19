import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { MemoryStore } from "../cluster/memorystore";
import { PlayerLayers, partyLayerOn, type PlayerLayer } from "../cluster/partylayers";

// Cluster mode: each layer of a map is played on its own nodes, so a party is brought onto one layer through a record of
// where each player is, kept in the shared store.

const records = (map: Record<string, PlayerLayer>) => async (name: string) => map[name] ?? null;
const onlineSet = (names: string[]) => async (name: string) => names.includes(name);

test("a player's layer is recorded by name, read back on any node, and a repeat is not written again", async () => {
  const store = new MemoryStore();
  let writes = 0;
  const counted = { get: (k: string) => store.get(k), set: (k: string, v: string, ttl?: number) => { writes++; return store.set(k, v, ttl); } };
  const layers = new PlayerLayers(counted);
  await layers.note("Lillious", "overworld.json", "overworld:layer_4");
  await layers.note("Lillious", "overworld.json", "overworld:layer_4");
  expect(writes).toBe(1);
  expect(await new PlayerLayers(store).read("lillious")).toEqual({ map: "overworld", layer: 4 });
  await layers.note("Lillious", "overworld", "overworld:layer_1");
  expect(await layers.read("LILLIOUS")).toEqual({ map: "overworld", layer: 1 });
  expect(await layers.read("nobody")).toBeNull();
});

test("a member goes to the leader's layer when the leader is online on that map", async () => {
  const layer = await partyLayerOn("overworld", "dev", 2, ["Lead", "dev", "third"], "Lead",
    records({ lead: { map: "overworld", layer: 4 }, third: { map: "overworld", layer: 2 } }), onlineSet(["lead", "third"]));
  expect(layer).toBe(4);
  // Already there: nothing to do.
  expect(await partyLayerOn("overworld", "dev", 4, ["lead", "dev"], "lead", records({ lead: { map: "overworld", layer: 4 } }), onlineSet(["lead"]))).toBeNull();
});

test("the leader stays on their layer: the party comes to them", async () => {
  expect(await partyLayerOn("overworld", "lead", 2, ["lead", "b", "c"], "lead",
    records({ b: { map: "overworld", layer: 3 }, c: { map: "overworld", layer: 3 } }), onlineSet(["b", "c"]))).toBeNull();
});

test("two members on two nodes never cross over to each other's layer (the leader on layer 2, a member on layer 3)", async () => {
  const where = records({ developer: { map: "overworld", layer: 2 }, lillious: { map: "overworld", layer: 3 } });
  const both = onlineSet(["developer", "lillious"]);
  const members = ["Developer", "Lillious"];
  // Each node works it out at the same moment, from the same records.
  const [leaderMoves, memberMoves] = await Promise.all([
    partyLayerOn("overworld", "Developer", 2, members, "Developer", where, both),
    partyLayerOn("overworld", "Lillious", 3, members, "Developer", where, both),
  ]);
  expect(leaderMoves).toBeNull();
  expect(memberMoves).toBe(2);
});

test("with no leader online there, every member picks the same layer: the one most share, themselves counted, the lowest on a tie", async () => {
  const where = records({ a: { map: "overworld", layer: 5 }, b: { map: "overworld", layer: 3 }, lead: { map: "underworld", layer: 1 } });
  const on = onlineSet(["a", "b", "lead"]);
  const members = ["lead", "a", "b"];
  // a on 5 and b on 3, one each: both choose 3, so only a moves.
  expect(await partyLayerOn("overworld", "a", 5, members, "lead", where, on)).toBe(3);
  expect(await partyLayerOn("overworld", "b", 3, members, "lead", where, on)).toBeNull();
  // A third member on 5 makes 5 the most shared: b goes there, they stay.
  const more = records({ a: { map: "overworld", layer: 5 }, b: { map: "overworld", layer: 3 }, c: { map: "overworld", layer: 5 } });
  expect(await partyLayerOn("overworld", "b", 3, ["a", "b", "c"], null, more, onlineSet(["a", "b", "c"]))).toBe(5);
  expect(await partyLayerOn("overworld", "c", 5, ["a", "b", "c"], null, more, onlineSet(["a", "b", "c"]))).toBeNull();
});

test("at login (no layer yet) the leader too takes the layer the others share", async () => {
  expect(await partyLayerOn("overworld", "lead", null, ["lead", "b"], "lead", records({ b: { map: "overworld", layer: 6 } }), onlineSet(["b"]))).toBe(6);
});

test("no layer is chosen for a player alone on the map, or whose members are offline", async () => {
  expect(await partyLayerOn("overworld", "me", 1, ["me"], "me", records({}), onlineSet([]))).toBeNull();
  // A record outlives a logout: an offline member's old layer is not followed.
  expect(await partyLayerOn("overworld", "me", 1, ["me", "b"], "b", records({ b: { map: "overworld", layer: 5 } }), onlineSet([]))).toBeNull();
  // A member whose record or online check fails is passed over.
  const failing = async () => { throw new Error("store down"); };
  expect(await partyLayerOn("overworld", "me", 1, ["me", "b"], "b", failing, onlineSet(["b"]))).toBeNull();
});

const receiver = readFileSync(join(import.meta.dir, "..", "socket", "receiver.ts"), "utf8");
const aoi = readFileSync(join(import.meta.dir, "..", "socket", "aoi.ts"), "utf8");
const cluster = readFileSync(join(import.meta.dir, "..", "cluster", "index.ts"), "utf8");

test("wiring: the record runs with the layer seats, and every layer set is recorded, the first at login included", () => {
  expect(cluster).toContain("usePlayerLayers(new PlayerLayers(store, ");
  expect(cluster).toContain("usePlayerLayers(null);");
  const init = aoi.slice(aoi.indexOf("export async function initializePlayerAOI"));
  expect(init.slice(0, init.indexOf("spatialGrid.addPlayer"))).toContain("layerSet(player);");
  const notify = aoi.slice(aoi.indexOf("export function notifyLayerChanged"));
  expect(notify.slice(0, 200)).toContain("layerSet(playerCache.get(playerId));");
  expect(receiver).toContain("setLayerSetHandler((p) => {");
  expect(receiver).toContain("void playerLayers()?.note(String(p.username), String(p.location.map), p.aoi?.layerId);");
});

test("wiring: a login seat prefers the party's layer, and a party update brings the member onto it", () => {
  expect(receiver).toContain("arrivalLayer(username, spawn.map).then((prefer) => seats.find(spawn.map, spawn.x, spawn.y, username, prefer))");
  const update = receiver.slice(receiver.indexOf(`registerPlayerAction("party-update"`));
  expect(update.slice(0, update.indexOf("registerPlayerAction(", 10))).toContain("void joinPartyLayer(p, { leader, members })");
  expect(receiver).toContain("setRemotePartySync((member, party) => joinPartyLayer(member, party));");
});

test("wiring: a member is moved here when this node plays the party's layer there, else handed to the node that does", () => {
  const join = receiver.slice(receiver.indexOf("async function joinPartyLayer"));
  const body = join.slice(0, join.indexOf("\n}\n"));
  expect(body).toContain("if (seats.ownsHere(map, target, pos.x, pos.y)) {");
  expect(body).toContain("movePlayerToLayerHere(member, layerIdOf(map, target), sendAnimationTo)");
  expect(body).toContain("member.handoffLayer = target;");
  expect(body).toContain("await playerHandoff.handOff(member, owner);");
  expect(body).toContain("handoffBlocked(member, owner, handoffChecks) !== null");
});

// Sticky layers: a player who leaves a map and comes back soon is seated on the layer they left (layerReturnMinutes).

test("the layer a player leaves a map on is kept for the return time, and only when they go to another map", async () => {
  const store = new MemoryStore();
  let keepMs = 30 * 60_000;
  const node = new PlayerLayers(store, () => keepMs);
  await node.note("Lillious", "overworld", "overworld:layer_4");
  // A layer move on the same map is not a leaving.
  await node.note("Lillious", "overworld", "overworld:layer_3");
  expect(await node.leftOn("lillious", "overworld")).toBeNull();
  // Into a house: overworld's layer 3 is kept.
  await node.note("Lillious", "house_1.json", "house_1:layer_1");
  expect(await node.leftOn("Lillious", "overworld.json")).toBe(3);
  expect(await node.leftOn("lillious", "house_1")).toBeNull();
  // 0 keeps nothing.
  keepMs = 0;
  await node.note("Lillious", "overworld", "overworld:layer_2");
  expect(await node.leftOn("lillious", "house_1")).toBeNull();
});

test("the layer left is kept when the house is played on another node: the record before it is read from the store", async () => {
  const store = new MemoryStore();
  await new PlayerLayers(store, () => 60_000).note("dev", "overworld", "overworld:layer_5");
  // Handed off: the house's node has written nothing for this player yet.
  await new PlayerLayers(store, () => 60_000).note("dev", "house_1", "house_1:layer_1");
  expect(await new PlayerLayers(store).leftOn("dev", "overworld")).toBe(5);
});

test("the layer left expires after the return time", async () => {
  const store = new MemoryStore();
  const node = new PlayerLayers(store, () => 20);
  await node.note("dev", "overworld", "overworld:layer_2");
  await node.note("dev", "house_1", "house_1:layer_1");
  expect(await node.leftOn("dev", "overworld")).toBe(2);
  await Bun.sleep(40);
  expect(await node.leftOn("dev", "overworld")).toBeNull();
});

test("wiring: warps and logins are seated on the party's layer first, else the layer left there", () => {
  const arrival = receiver.slice(receiver.indexOf("async function arrivalLayer"));
  const body = arrival.slice(0, arrival.indexOf("\n}\n"));
  expect(body.indexOf("partyLayerAtLogin(username, map)")).toBeGreaterThan(-1);
  expect(body.indexOf("leftOn(username, map)")).toBeGreaterThan(body.indexOf("partyLayerAtLogin(username, map)"));
  const finder = receiver.slice(receiver.indexOf("function warpSeatFinder"));
  expect(finder.slice(0, finder.indexOf("\n}\n"))).toContain("arrivalLayer(account, map).then((prefer) => seats.find(map, x, y, account, prefer))");
  expect(receiver).toContain("arrivalLayer(username, spawn.map).then((prefer) => seats.find(spawn.map, spawn.x, spawn.y, username, prefer))");
  expect(cluster).toContain(`new PlayerLayers(store, () => Math.max(0, Number(setting("layerReturnMinutes")) || 0) * 60_000)`);
});

test("the return time is its own game setting, 0 to 1440 minutes, 30 by default", async () => {
  const { SETTINGS } = await import("../systems/gamesettings/registry");
  const entry: any = (SETTINGS as any[]).find((s) => s.key === "layerReturnMinutes");
  expect(entry).toBeDefined();
  expect(entry.default).toBe(30);
  expect(entry.min).toBe(0);
  expect(entry.max).toBe(1440);
  expect(entry.integer).toBe(true);
});
