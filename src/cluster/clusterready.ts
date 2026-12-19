import type { NodeInfo } from "./nodes";
import type { ClusterStore } from "./store";

/**
 * Whether the cluster is up: no login is let in until it is. The coordinator, which knows how many nodes the region
 * starts (CLUSTER_EXPECTED_NODES), writes a ready record once every one of them is live (or its settle time is over,
 * coordinator.ts), naming each live node's run. A node is ready once the record names its own run (its start time), so a
 * record left from an earlier start of the cluster opens nothing. Each node tells the Gateway (gateway-client.ts), whose
 * login queue holds every login of the realm until all its nodes say so. Once ready, a node stays ready: a node that goes
 * down later does not shut the realm.
 */

export const READY_KEY = "cells:ready";
/** The record is written on every coordinator pass while settled; one not written for this long is gone. */
export const READY_TTL_MS = 60_000;
/** How often a node not yet ready reads the record. */
export const READY_POLL_MS = 500;

/** The ready record for the live nodes: each node's id and the start time of its run. */
export function readyRecord(live: readonly Pick<NodeInfo, "nodeId" | "startedAt">[], at: number): string {
  const runs: Record<string, number> = {};
  for (const node of live) runs[node.nodeId] = node.startedAt;
  return JSON.stringify({ at, runs });
}

/** Whether the record names this run of `self`. */
export function namesRun(raw: string | null, self: string, startedAt: number): boolean {
  if (!raw) return false;
  try {
    const runs = (JSON.parse(raw) as { runs?: Record<string, unknown> } | null)?.runs;
    return !!runs && runs[self] === startedAt;
  } catch {
    return false;
  }
}

let watching: { ready: boolean } | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
const listeners = new Set<() => void>();

/** Whether this node may take logins: true out of cluster mode, and once the ready record named this node's run. */
export function clusterReady(): boolean {
  return watching === null || watching.ready;
}

/** Runs `listener` when this node becomes ready (the Gateway is told at once, not at its next heartbeat). */
export function onClusterReady(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Starts reading the ready record for this node's run (cluster/index.ts); `stopReadyWatch` undoes it. */
export function watchReady(store: Pick<ClusterStore, "get">, self: string, startedAt: number, pollMs = READY_POLL_MS): void {
  stopReadyWatch();
  const state = { ready: false };
  watching = state;
  const look = async () => {
    timer = null;
    if (watching !== state) return;
    let raw: string | null = null;
    try {
      raw = await store.get(READY_KEY);
    } catch {
      // The store cannot be read: looked at again on the next poll.
    }
    if (watching !== state) return;
    if (namesRun(raw, self, startedAt)) {
      state.ready = true;
      for (const listener of [...listeners]) {
        try { listener(); } catch { /* a listener never stops the others */ }
      }
      return;
    }
    timer = setTimeout(look, pollMs);
    (timer as any).unref?.();
  };
  void look();
}

export function stopReadyWatch(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  watching = null;
}
