import { expect, test } from "bun:test";
import { BlockTable } from "../cluster/blocks";
import { layerKey, LAYERS_PREPARED, LAYERS_SPARE, parseLayerKey } from "../cluster/layerkey";
import { MapCatalogue, type MapExtent } from "../cluster/maps";
import { MemoryStore } from "../cluster/memorystore";
import { LayerSeats, mapsToPrepare } from "../cluster/seats";
import { LayerManager } from "../services/layermanager";

const extent: MapExtent = { name: "main", widthPx: 8192, heightPx: 4096, blocksX: 2, blocksY: 1 };
const own = (nodeId: string) => ({ nodeId, epoch: 1, since: 0 });

const report = (nodeId: string, players: number, over: Record<string, unknown> = {}) =>
  ({ nodeId, at: 1, players, creatures: 0, blocks: {}, ...over }) as any;

/** A node's seats over a store whose tables give block 0,0 of layer n to owners[n - 1]. */
async function node(self: string, owners: string[], opts: { cap?: number; calls?: (peer: string, body: any) => boolean; loads?: any[] } = {}) {
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  for (let n = 1; n <= owners.length; n++) await blocks.write(layerKey("main", n), { epoch: 1, owners: { "0,0": own(owners[n - 1]!) } });
  const counts = new Map<string, number>();
  const asked: string[] = [];
  const seats = new LayerSeats({
    store, blocks, self, maps: ["main"], cap: opts.cap ?? 2,
    countInBlock: (layerId, block) => counts.get(`${layerId}|${block}`) ?? 0,
    calls: {
      handle: () => () => {},
      call: async (peer: string, _name: string, body: unknown) => {
        asked.push(`${peer} ${(body as any).layer}`);
        return { ok: true, answer: opts.calls ? opts.calls(peer, body) : true } as any;
      },
    },
    loads: async () => opts.loads ?? [],
  });
  await seats.start([extent]);
  await seats.prepare("main");
  return { store, blocks, seats, counts, asked };
}

test("layer keys: layer 1 is the map's own name, layer n is its own table", () => {
  expect(layerKey("main.json", "main:layer_1")).toBe("main");
  expect(layerKey("main", "main:layer_3")).toBe("main@layer3");
  expect(layerKey("main", null)).toBe("main");
  expect(parseLayerKey("main@layer3")).toEqual({ map: "main", layer: 3 });
  expect(parseLayerKey("main")).toEqual({ map: "main", layer: 1 });
});

test("a map's prepared layers are published for the coordinator once it is prepared", async () => {
  const { store, seats } = await node("a", ["a"]);
  expect(seats.layersOf("main")).toEqual(Array.from({ length: LAYERS_PREPARED }, (_, i) => i + 1));
  const names = (await new MapCatalogue(store).all()).map((entry) => entry.name);
  for (let n = 2; n <= LAYERS_PREPARED; n++) expect(names).toContain(layerKey("main", n));
});

test("a seat is held by that layer's owner there, and layers fill in order: the next opens when one is full", async () => {
  const { seats, counts } = await node("a", ["a", "b", "c"], { cap: 2 });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "a", layer: 1 });
  // Layer 1 has room for a second player: the second is seated with the first, though b and c have no one.
  expect(await seats.find("main", 10, 10, "p2")).toEqual({ nodeId: "a", layer: 1 });
  // Layer 1 full (its owner refuses): the next goes to layer 2.
  counts.set("main:layer_1|0,0", 2);
  seats.take("p1");
  seats.take("p2");
  expect(await seats.find("main", 10, 10, "p3")).toEqual({ nodeId: "b", layer: 2 });
});

test("the second player on a map with one player and room on layer 1 is seated on layer 1, though another layer's node is less loaded", async () => {
  const { seats, asked } = await node("x", ["a", "b"], { cap: 250, loads: [report("a", 1), report("b", 0)] });
  expect(await seats.find("main", 10, 10, "second")).toEqual({ nodeId: "a", layer: 1 });
  expect(asked).toEqual(["a 1"]);
});

test("a member of a party is seated on the party's layer when it has room, though a lower layer has room", async () => {
  const loads = [report("a", 1), report("b", 0), report("c", 40)];
  const { seats } = await node("x", ["a", "b", "c"], { cap: 100, loads });
  expect(await seats.find("main", 10, 10, "solo")).toEqual({ nodeId: "a", layer: 1 });
  expect(await seats.find("main", 10, 10, "member", 3)).toEqual({ nodeId: "c", layer: 3 });
});

test("a party layer that is refused falls back to the lowest layer with room", async () => {
  const loads = [report("a", 1), report("b", 0), report("c", 0)];
  const { seats } = await node("x", ["a", "b", "c"], { cap: 100, loads, calls: (peer) => peer !== "c" });
  expect(await seats.find("main", 10, 10, "member", 3)).toEqual({ nodeId: "a", layer: 1 });
});

test("over their caps, logins between two load reports do not all go to the owner the last report showed least loaded", async () => {
  const loads = [report("a", 10, { at: 100 }), report("b", 12, { at: 100 }), report("c", 12, { at: 100 })];
  let clock = 200;
  // Every layer full: each login is taken over a cap, least loaded first.
  const { seats } = await node("x", ["a", "b", "c"], { cap: 100, loads, calls: (_peer, body) => body.force === true });
  (seats as any).now = () => clock++;
  const owners: string[] = [];
  for (let i = 0; i < 12; i++) {
    (seats as any).fullUntil.clear();
    owners.push((await seats.find("main", 10, 10, `p${i}`))!.nodeId);
  }
  const count = (id: string) => owners.filter((o) => o === id).length;
  // a starts two lighter: it takes the most, and the three share the rest (equally loaded owners take turns).
  expect(count("a")).toBeGreaterThanOrEqual(5);
  expect(count("b")).toBeGreaterThanOrEqual(3);
  expect(count("c")).toBeGreaterThanOrEqual(3);
});

test("seats given before an owner's last report are counted in it, not again", async () => {
  let clock = 50;
  const loads = [report("a", 0, { at: 0 }), report("b", 0, { at: 0 })];
  const { seats } = await node("x", ["a", "b"], { cap: 100, loads });
  (seats as any).now = () => clock;
  expect((await seats.find("main", 10, 10, "p1"))!.nodeId).toBe("a");
  // a reports again after that seat, its player counted.
  loads[0] = report("a", 1, { at: 60 });
  loads[1] = report("b", 5, { at: 60 });
  clock = 70;
  expect((await seats.find("main", 10, 10, "p2"))!.nodeId).toBe("a");
});

test("maps listed at start have their layers prepared before any login", async () => {
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  const seats = new LayerSeats({ store, blocks, self: "a", maps: ["main"], countInBlock: () => 0, calls: { handle: () => () => {}, call: async () => ({ ok: false, why: "down" }) as any } });
  await seats.start([extent], ["main"]);
  expect(seats.layersOf("main")).toHaveLength(LAYERS_PREPARED);
  expect((await new MapCatalogue(store).all()).map((entry) => entry.name)).toContain(layerKey("main", 2));
});

test("the maps prepared at start: the start map and the worlds, never houses, interiors, copies or layers", () => {
  const e = (name: string): MapExtent => ({ ...extent, name });
  const worlds = new Set(["overworld", "underworld"]);
  expect(mapsToPrepare([e("overworld"), e("underworld"), e("town"), e("house_1_2"), e("overworld~ab12"), e("overworld@layer3"), e("inn")], "town.json", (m) => worlds.has(m)))
    .toEqual(["overworld", "underworld", "town"]);
});

test("a map no seat was asked on has only its own table", async () => {
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  const seats = new LayerSeats({ store, blocks, self: "a", maps: ["main"], countInBlock: () => 0, calls: { handle: () => () => {}, call: async () => ({ ok: false, why: "down" }) as any } });
  await seats.start([extent]);
  expect(seats.layersOf("main")).toEqual([1]);
  expect((await new MapCatalogue(store).all()).map((entry) => entry.name)).toEqual([]);
});

test("a layer whose owner refuses is skipped for the next", async () => {
  const { seats, asked } = await node("a", ["b", "c", "d"], { calls: (peer) => peer !== "b" });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "c", layer: 2 });
  expect(asked).toEqual(["b 1", "c 2"]);
});

test("the arriving player takes the seat, which stops counting", async () => {
  const { seats } = await node("a", ["a"], { cap: 1 });
  expect(seats.hold({ map: "main", layer: 1, x: 10, y: 10, account: "Alice" })).toBe(true);
  expect(seats.hold({ map: "main", layer: 1, x: 10, y: 10, account: "bob" })).toBe(false);
  expect(seats.take("alice")).toBe("main:layer_1");
  expect(seats.take("alice")).toBeNull();
  expect(seats.pendingIn("main:layer_1", "0,0")).toBe(0);
});

test("a node holds no seat on a layer it does not own there", async () => {
  const { seats } = await node("a", ["b"]);
  expect(seats.hold({ map: "main", layer: 1, x: 10, y: 10, account: "alice" })).toBe(false);
});

test("a new layer opens when the seat found leaves fewer spare layers than LAYERS_SPARE", async () => {
  const owners = Array.from({ length: LAYERS_PREPARED }, () => "a");
  const { seats, store } = await node("a", owners, { cap: 1 });
  // Fill every layer but the spare ones.
  for (let i = 0; i < LAYERS_PREPARED - LAYERS_SPARE; i++) await seats.find("main", 10, 10, `p${i}`);
  expect(seats.layersOf("main")).toHaveLength(LAYERS_PREPARED);
  await seats.find("main", 10, 10, "next");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const names = (await new MapCatalogue(store).all()).map((entry) => entry.name);
  expect(names).toContain(layerKey("main", LAYERS_PREPARED + 1));
  expect(seats.layersOf("main")).toHaveLength(LAYERS_PREPARED + 1);
});

test("the layer manager puts a player only on a layer this node owns where they stand", async () => {
  const { seats } = await node("a", ["a", "b", "a"]);
  const manager = new LayerManager({ maxPlayersPerBlock: 1 });
  manager.useLayerOwnership(seats);
  expect(manager.assignPlayerToLayer("1", "main", 10, 10)).toBe("main:layer_1");
  // Layer 2 is b's there: the next goes on layer 3.
  expect(manager.assignPlayerToLayer("2", "main", 10, 10)).toBe("main:layer_3");
});

test("a held seat's layer is used when the player arrives, even with no one on it yet", async () => {
  const { seats } = await node("a", ["b", "a"]);
  const manager = new LayerManager();
  manager.useLayerOwnership(seats);
  seats.keepFor("alice", "main", 2, 10, 10);
  const layerId = seats.take("alice")!;
  expect(parseLayerKey(layerKey("main", layerId)).layer).toBe(2);
  expect(manager.assignPlayerToLayer("1", "main", 10, 10, layerId)).toBe("main:layer_2");
});

test("when every laid-out layer is full they take players over their cap in turn, each on its own node", async () => {
  // Layers 1 and 2 laid out (a, b), the prepared ones above them not yet: both full, no seat is left.
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  await blocks.write("main", { epoch: 1, owners: { "0,0": own("a") } });
  await blocks.write(layerKey("main", 2), { epoch: 1, owners: { "0,0": own("b") } });
  const asked: string[] = [];
  const seats = new LayerSeats({
    store, blocks, self: "a", maps: ["main"], cap: 1,
    countInBlock: () => 1,
    calls: {
      handle: () => () => {},
      call: async (peer: string, _name: string, body: any) => {
        asked.push(`${peer} ${body.layer}${body.force ? " force" : ""}`);
        return { ok: true, answer: body.force === true } as any;
      },
    },
  });
  await seats.start([extent]);
  await seats.prepare("main");
  expect(await seats.find("main", 10, 10, "late1")).toEqual({ nodeId: "a", layer: 1 });
  expect(await seats.find("main", 10, 10, "late2")).toEqual({ nodeId: "b", layer: 2 });
  // b was asked for a seat with room each time (refused), and over its cap only on its turn.
  expect(asked.filter((entry) => entry.endsWith("force"))).toEqual(["b 2 force"]);
});

test("a seat goes to the lowest layer with room, not the least-loaded layer's owner", async () => {
  const { seats, asked } = await node("x", ["a", "b", "c"], {
    cap: 10,
    loads: [report("a", 90), report("b", 5), report("c", 40)],
  });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "a", layer: 1 });
  expect(asked).toEqual(["a 1"]);
});

test("a lagging owner ranks behind every owner that is keeping up", async () => {
  const { seats } = await node("a", ["a", "b", "c"], {
    cap: 10,
    loads: [report("a", 0, { lagMs: 900 }), report("b", 50), report("c", 60)],
  });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "b", layer: 2 });
});

test("an owner with no live load report is not asked", async () => {
  const { seats, asked } = await node("a", ["dead", "b"], {
    cap: 10,
    loads: [report("b", 0)],
  });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "b", layer: 2 });
  expect(asked).toEqual(["b 2"]);
});

test("the highest layer nearly full opens the next layers", async () => {
  const owners = Array.from({ length: LAYERS_PREPARED }, () => "a");
  const { seats, store } = await node("a", owners, {
    cap: 100,
    loads: [report("a", 0, { blocks: { [`${layerKey("main", LAYERS_PREPARED)}|0,0`]: 80 } })],
  });
  await seats.find("main", 10, 10, "p1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  const names = (await new MapCatalogue(store).all()).map((entry) => entry.name);
  expect(names).toContain(layerKey("main", LAYERS_PREPARED + 1));
});

test("a seat found opens the spare layers above it, and no more", async () => {
  const { seats } = await node("a", ["a"], { cap: 5 });
  await seats.find("main", 10, 10, "p1");
  await new Promise((resolve) => setTimeout(resolve, 10));
  // Layer 1 in use: layers up to 1 + LAYERS_SPARE are open (the prepared ones already are), none beyond them.
  expect(seats.layersOf("main")).toHaveLength(Math.max(LAYERS_PREPARED, 1 + LAYERS_SPARE));
});

test("an owner this node has no link to is sent the login, which it seats when it arrives", async () => {
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  for (let n = 1; n <= 2; n++) await blocks.write(layerKey("main", n), { epoch: 1, owners: { "0,0": own(n === 1 ? "b" : "c") } });
  const seats = new LayerSeats({
    store, blocks, self: "a", maps: ["main"], cap: 5, countInBlock: () => 0,
    calls: { handle: () => () => {}, call: async (peer: string) => (peer === "b" ? { ok: false, why: "down", unsent: true } : { ok: true, answer: true }) as any },
  });
  await seats.start([extent]);
  await seats.prepare("main");
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "b", layer: 1 });
});

test("a timed-out owner is not sent the login: only one with no link at all", async () => {
  const { seats } = await node("a", ["b", "c"], { cap: 5 });
  (seats as any).deps.calls.call = async (peer: string) => (peer === "b" ? { ok: false, why: "timeout" } : { ok: true, answer: true });
  expect(await seats.find("main", 10, 10, "p1")).toEqual({ nodeId: "c", layer: 2 });
});

test("a login sent here without a seat is seated on the lowest layer with room this node owns there", async () => {
  const { seats, counts } = await node("a", ["a", "b", "a"], { cap: 2 });
  counts.set("main:layer_1|0,0", 1);
  expect(seats.holdHere("main.json", 10, 10, "p1")).toBe(true);
  expect(seats.take("p1")).toBe("main:layer_1");
  counts.set("main:layer_1|0,0", 2);
  expect(seats.holdHere("main.json", 10, 10, "p0")).toBe(true);
  expect(seats.take("p0")).toBe("main:layer_3");
  // Both owned layers full: over the cap on the least filled, never on a layer another node owns.
  counts.set("main:layer_1|0,0", 2);
  counts.set("main:layer_3|0,0", 3);
  expect(seats.holdHere("main", 10, 10, "p2")).toBe(true);
  expect(seats.take("p2")).toBe("main:layer_1");
});

test("a login sent here without a seat where this node owns no layer is not seated", async () => {
  const { seats } = await node("a", ["b", "c"], { cap: 2 });
  expect(seats.holdHere("main", 10, 10, "p1")).toBe(false);
  expect(seats.holds("p1")).toBe(false);
});

test("one read of the load reports serves the searches of a moment, and an old one serves while the next is read", async () => {
  let reads = 0;
  let clock = 1_000;
  const store = new MemoryStore();
  const blocks = new BlockTable(store);
  await blocks.write("main", { epoch: 1, owners: { "0,0": own("a") } });
  const seats = new LayerSeats({
    store, blocks, self: "a", maps: ["main"], cap: 100, countInBlock: () => 0, now: () => clock,
    calls: { handle: () => () => {}, call: async () => ({ ok: true, answer: true }) as any },
    loads: async () => { reads++; return [report("a", reads, { at: clock })]; },
  });
  await seats.start([extent]);
  await Promise.all(Array.from({ length: 20 }, (_, i) => seats.find("main", 10, 10, `p${i}`)));
  expect(reads).toBe(1);
  clock += 1_000;
  await seats.find("main", 10, 10, "q1");
  await Bun.sleep(0);
  expect(reads).toBe(2);
  clock += 10_000;
  await seats.find("main", 10, 10, "q2");
  expect(reads).toBe(3);
});

test("a login handed here without a seat takes one here before any seat search", async () => {
  const { readFileSync } = await import("fs");
  const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
  const held = receiver.indexOf("seats.holds(username)) return false;");
  const here = receiver.indexOf("seats.holdHere(spawn.map, spawn.x, spawn.y, username)) return false;");
  expect(held).toBeGreaterThan(0);
  expect(here).toBeGreaterThan(held);
  expect(here).toBeLessThan(receiver.indexOf("seats.find(spawn.map, spawn.x, spawn.y, username, prefer)"));
});
