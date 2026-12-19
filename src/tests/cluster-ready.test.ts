import { afterEach, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { clusterReady, namesRun, onClusterReady, READY_KEY, readyRecord, stopReadyWatch, watchReady } from "../cluster/clusterready";
import { MemoryStore } from "../cluster/memorystore";

afterEach(() => stopReadyWatch());

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test("the ready record names each live node's run, and a node is ready only for its own run", () => {
  const raw = readyRecord([{ nodeId: "node-1", startedAt: 10 }, { nodeId: "node-2", startedAt: 20 }], 99);
  expect(namesRun(raw, "node-1", 10)).toBe(true);
  expect(namesRun(raw, "node-2", 20)).toBe(true);
  // A record from an earlier start of the cluster: another run of the node.
  expect(namesRun(raw, "node-1", 11)).toBe(false);
  expect(namesRun(raw, "node-3", 30)).toBe(false);
  expect(namesRun(null, "node-1", 10)).toBe(false);
  expect(namesRun("not json", "node-1", 10)).toBe(false);
});

test("out of cluster mode a node is always ready", () => {
  expect(clusterReady()).toBe(true);
});

test("a cluster node is not ready until the record names its run, then stays ready and says so once", async () => {
  const store = new MemoryStore();
  await store.set(READY_KEY, readyRecord([{ nodeId: "node-1", startedAt: 1 }], 0));
  let told = 0;
  const off = onClusterReady(() => told++);
  watchReady(store, "node-1", 5, 5);
  await wait(20);
  expect(clusterReady()).toBe(false);
  await store.set(READY_KEY, readyRecord([{ nodeId: "node-1", startedAt: 5 }, { nodeId: "node-2", startedAt: 6 }], 1));
  await wait(30);
  expect(clusterReady()).toBe(true);
  // A record that no longer names it (a node went down later) does not shut it again.
  await store.del(READY_KEY);
  await wait(30);
  expect(clusterReady()).toBe(true);
  expect(told).toBe(1);
  off();
});

test("wiring: the coordinator writes the record once settled, nodes watch it and tell the Gateway", () => {
  const src = (p: string) => readFileSync(join(import.meta.dir, "..", ...p.split("/")), "utf8");
  expect(src("cluster/coordinator.ts")).toContain("if (settled) await this.store.set(READY_KEY, readyRecord(liveNodes, this.now()), READY_TTL_MS);");
  expect(src("cluster/index.ts")).toContain("watchReady(store, self, startedAt);");
  const client = src("modules/gateway-client.ts");
  expect(client.split("clusterReady: clusterReady()").length - 1).toBe(2);
  expect(src("socket/server.ts")).toContain("onClusterReady(() => { void gatewayClient?.heartbeatNow(); });");
});
