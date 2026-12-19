import log from "../modules/logger";
import { layerNumberOf } from "./layerkey";
import type { ClusterStore } from "./store";

/**
 * Cluster mode: the map and layer each player is on, kept in the shared store so any node can put a party member on
 * the layer of their party (the layers of a map belong to different nodes, so the members of a party are often on
 * another node). Written when a player's layer is set: at login, on a map change and on a layer move.
 */

export interface PlayerLayer { map: string; layer: number }

const key = (username: string) => `cells:playerlayer:${username.toLowerCase()}`;
const leftKey = (username: string, map: string) => `cells:layerleft:${username.toLowerCase()}:${bare(map)}`;
/** A record outlives a session by this much at most: a player who stays online renews it with every layer change. */
export const PLAYER_LAYER_TTL_MS = 24 * 60 * 60 * 1000;

const bare = (map: unknown) => String(map ?? "").replace(/\.json$/, "");

export class PlayerLayers {
  private written = new Map<string, string>();

  /** `returnMs`: how long the layer a player left a map on is kept for their return (0: not kept). */
  constructor(private store: Pick<ClusterStore, "get" | "set">, private returnMs: () => number = () => 0) {}

  /** Records that `username` is on `layerId` (a "map:layer_n" id, or a number) of `map`. Same as last time: nothing is written. */
  async note(username: string, map: string, layerId: string | number | null | undefined): Promise<void> {
    const name = String(username ?? "").toLowerCase();
    if (!name || !map) return;
    const value = JSON.stringify({ map: bare(map), layer: layerNumberOf(layerId) } satisfies PlayerLayer);
    const before = this.written.get(name);
    if (before === value) return;
    this.written.set(name, value);
    if (this.written.size > 20_000) this.written.delete(this.written.keys().next().value as string);
    try {
      // The record before this one: on another node after a handoff, so read when this node has not written it.
      const previous = parseRecord(before ?? (await this.store.get(key(name))));
      await this.store.set(key(name), value, PLAYER_LAYER_TTL_MS);
      const keepMs = this.returnMs();
      // Off to another map: the layer left is kept for a return (sticky layers), from the moment they left.
      if (previous && previous.map !== bare(map) && keepMs > 0) await this.store.set(leftKey(name, previous.map), String(previous.layer), keepMs);
    } catch (error) {
      this.written.delete(name);
      log.warn(`The layer of ${name} could not be recorded: ${error}`);
    }
  }

  /** The layer `username` left `map` on, while it is kept for their return; null when none is. */
  async leftOn(username: string, map: string): Promise<number | null> {
    const raw = await this.store.get(leftKey(String(username ?? ""), map));
    const layer = Number(raw);
    return raw && Number.isInteger(layer) && layer >= 1 ? layer : null;
  }

  async read(username: string): Promise<PlayerLayer | null> {
    return parseRecord(await this.store.get(key(username)));
  }
}

function parseRecord(raw: string | null | undefined): PlayerLayer | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    const layer = Number(parsed?.layer);
    return typeof parsed?.map === "string" && Number.isInteger(layer) && layer >= 1 ? { map: parsed.map, layer } : null;
  } catch {
    return null;
  }
}

/**
 * The layer of `map` the player `self` should move to, so their party plays on one layer; null to stay where they are.
 * Every member works this out alike, so two of them never cross over to each other's layer:
 * - The leader stays: the party comes to them. A leader just logging in (`selfLayer` null) takes the layer the others share.
 * - A member goes to the leader's layer while the leader is online on that map.
 * - Else the party goes to the layer most of its members on that map are on, this one included, the lowest on a tie.
 * Null as well when no other member is online there, or the answer is the layer the player is on.
 */
export async function partyLayerOn(
  map: string,
  self: string,
  selfLayer: number | null,
  members: readonly string[],
  leader: string | null,
  layerOf: (username: string) => Promise<PlayerLayer | null>,
  online: (username: string) => Promise<boolean>,
): Promise<number | null> {
  const here = bare(map);
  const me = String(self ?? "").toLowerCase();
  const lead = String(leader ?? "").toLowerCase();
  if (me && me === lead && selfLayer !== null) return null;
  const others = [...new Set(members.map((m) => String(m ?? "").toLowerCase()))].filter((m) => m && m !== me);
  if (others.length === 0) return null;
  const seen = await Promise.all(others.map(async (name) => {
    const [record, isOnline] = await Promise.all([layerOf(name).catch(() => null), online(name).catch(() => false)]);
    return isOnline && record && record.map === here ? { name, layer: record.layer } : null;
  }));
  const there = seen.filter((s): s is { name: string; layer: number } => s !== null);
  if (there.length === 0) return null;
  const leaderThere = there.find((s) => s.name === lead);
  let target: number;
  if (leaderThere) {
    target = leaderThere.layer;
  } else {
    const counts = new Map<number, number>();
    for (const { layer } of there) counts.set(layer, (counts.get(layer) ?? 0) + 1);
    if (selfLayer !== null) counts.set(selfLayer, (counts.get(selfLayer) ?? 0) + 1);
    target = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0] - b[0])[0]![0];
  }
  return target === selfLayer ? null : target;
}

let current: PlayerLayers | null = null;

export function playerLayers(): PlayerLayers | null {
  return current;
}

export function usePlayerLayers(next: PlayerLayers | null): PlayerLayers | null {
  const previous = current;
  current = next;
  return previous;
}
