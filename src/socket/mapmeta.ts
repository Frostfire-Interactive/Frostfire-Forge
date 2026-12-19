import packet from "../modules/packet";

/**
 * LOAD_MAP without re-sending what the client keeps. A map's metadata is the same for everyone on it but for the spawn
 * (spawnX, spawnY, direction): its static part (warps, tilesets, zones, ...) is hashed, the client keeps it by that hash
 * and names the hashes it holds in its AUTH packet (`mapMeta`). A map it holds at that hash is sent as its spawn only.
 */

/** At most this many held maps are taken from an AUTH packet: the client names its most recent. */
const MAX_HELD = 32;

/** The client's held map hashes from its AUTH packet (`mapMeta`: map name -> hash), checked and bounded. */
export function heldMapMeta(raw: unknown): Map<string, string> {
  const out = new Map<string, string>();
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [name, hash] of Object.entries(raw as Record<string, unknown>)) {
    if (out.size >= MAX_HELD) break;
    if (typeof hash === "string" && hash.length > 0 && hash.length <= 32 && name.length > 0 && name.length <= 128) out.set(name, hash);
  }
  return out;
}

/** A map's static part as JSON and its hash. */
export type MapStatic = { json: string; hash: string };

const SPAWN_KEYS = new Set(["spawnX", "spawnY", "direction"]);

/** The static part of `metadata` (all but the spawn), as JSON, and its hash. */
export function staticOf(metadata: Record<string, unknown>): MapStatic {
  const rest: Record<string, unknown> = {};
  for (const key of Object.keys(metadata)) if (!SPAWN_KEYS.has(key)) rest[key] = metadata[key];
  const json = JSON.stringify(rest);
  return { json, hash: Bun.hash(json).toString(36) };
}

/**
 * The LOAD_MAP packet for this connection. `held` is the static part made once for the map (staticOf), or null when it
 * must be made from `metadata` now. The client is taken to keep what it is sent in full, so the next time it is not.
 */
export function loadMapPacket(wt: any, metadata: Record<string, any>, held: MapStatic | null): Uint8Array[] {
  const part = held ?? staticOf(metadata);
  const name = String(metadata.name ?? "");
  const spawn = `"spawnX":${JSON.stringify(metadata.spawnX ?? 0)},"spawnY":${JSON.stringify(metadata.spawnY ?? 0)},"direction":${JSON.stringify(metadata.direction ?? "down")},"metaHash":${JSON.stringify(part.hash)}`;
  const known: Map<string, string> | undefined = wt?.data?.mapMeta;
  if (known?.get(name) === part.hash) {
    return [packet.encode(`{"type":"LOAD_MAP","data":{"name":${JSON.stringify(name)},${spawn},"cached":true}}`)];
  }
  if (known && name) known.set(name, part.hash);
  const body = part.json === "{}" ? `{${spawn}}` : `{${spawn},${part.json.slice(1)}`;
  return [packet.encode(`{"type":"LOAD_MAP","data":${body}}`)];
}
