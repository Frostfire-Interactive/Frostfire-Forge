import { findPlayersWithTargetInAOI, getPlayersNearPoint } from "../socket/aoi";
import log from "../modules/logger";
import ignores from "../systems/ignores";
import { fromWire, toWire } from "./linkproto";
import type { LinkSender } from "./linktransport";
import { mirrorByUsername } from "./mirrors";
import { MIRROR_KEEP_PX, MIRROR_RADIUS_PX, nodesWithin, type Owners } from "./strip";
import { inParty } from "../socket/partystate.ts";
import { tablesSeeing } from "./layerkey";

/** The largest radius a neighbour's AOI_EVENT is delivered with here. */
const MAX_REMOTE_RADIUS_PX = MIRROR_KEEP_PX * 2;

let state: { links: LinkSender; ownersOf: (map: string) => Owners } | null = null;

export function attachAoiEvents(links: LinkSender, ownersOf: (map: string) => Owners): void {
  state = { links, ownersOf };
  // The handler cannot be taken back off the links: it delivers only while these links are attached.
  links.on("AOI_EVENT", (data) => {
    if (state?.links !== links) return;
    // An event reaches across one strip at most: a larger radius from the wire would scan the whole map.
    const radius = Math.min(Number(data?.radius), MAX_REMOTE_RADIUS_PX);
    const speaker = typeof data?.speaker === "string" && data.speaker ? data.speaker : undefined;
    const hidden = data?.hidden === "stealth" || data?.hidden === "vanished" ? { as: data.hidden as Hidden, who: String(data?.who ?? "") } : undefined;
    deliverLocal(String(data?.map ?? ""), data?.layerId ?? null, Number(data?.x), Number(data?.y), radius, fromWire(data?.packets), !!data?.bestEffort, speaker, hidden);
  });
}

/** How the one an event comes from is hidden: stealthed (admins see them) or vanished (admins and their party do). */
type Hidden = "stealth" | "vanished";
type ForwardOptions = { bestEffort?: boolean; speaker?: string; hidden?: Hidden; who?: string };

export function detachAoiEvents(): void {
  state = null;
}

export function aoiEvent(map: string, layerId: string | null, x: number, y: number, radius: number, packets: Uint8Array[], options: { bestEffort?: boolean } = {}): void {
  deliverLocal(map, layerId, x, y, radius, packets, !!options.bestEffort);
  forwardAoiEvent(map, layerId, x, y, radius, packets, options);
}

export function forwardAoiEvent(map: string, layerId: string | null, x: number, y: number, radius: number, packets: Uint8Array[], options: ForwardOptions = {}): void {
  if (!state || packets.length === 0) return;
  const bare = map.replace(/\.json$/, "");
  // The owners there on the event's layer, or (an event on no layer) on every layer of the map.
  const tables = tablesSeeing(bare, layerId);
  let peers = nodesWithin(state.ownersOf(tables[0]!), x, y, radius, state.links.self);
  for (let i = 1; i < tables.length; i++) {
    const more = nodesWithin(state.ownersOf(tables[i]!), x, y, radius, state.links.self);
    if (more.size > 0) peers = new Set([...peers, ...more]);
  }
  if (peers.size === 0) return;
  const message = { map: bare, layerId, x, y, radius, packets: toWire(packets), bestEffort: !!options.bestEffort,
    ...(options.speaker ? { speaker: options.speaker } : {}),
    ...(options.hidden ? { hidden: options.hidden, who: options.who ?? "" } : {}) };
  for (const peer of peers) if (state.links.isUp(peer)) state.links.send(peer, "AOI_EVENT", message);
}

export function forwardFromPlayer(player: any, packets: () => Uint8Array[], options: { bestEffort?: boolean; speaker?: string } = {}): void {
  if (!state) return;
  const position = player.location.position;
  const hidden: Hidden | undefined = player.isStealth ? "stealth" : player.isVanished ? "vanished" : undefined;
  forwardAoiEvent(String(player.location.map), player.aoi?.layerId ?? null, Number(position.x), Number(position.y), MIRROR_RADIUS_PX, packets(),
    hidden ? { ...options, hidden, who: String(player.username ?? "") } : options);
}

function send(player: any, packets: Uint8Array[], bestEffort: boolean): void {
  const wt = player?.wt;
  if (!wt || wt.readyState !== 1) return;
  try {
    for (const packet of packets) {
      if (bestEffort && typeof wt.sendBestEffort === "function") wt.sendBestEffort(packet);
      else wt.send(packet);
    }
  } catch (error) {
    log.debug(`AOI event not sent to ${player.id}: ${error}`);
  }
}

function deliverLocal(map: string, layerId: string | null, x: number, y: number, radius: number, packets: Uint8Array[], bestEffort: boolean, speaker?: string, hidden?: { as: Hidden; who: string }): void {
  if (!map || !Number.isFinite(x) || !Number.isFinite(y) || !(radius > 0)) return;
  // A null layer reaches every layer (as broadcastToAOIAtPosition treats it).
  let listeners = getPlayersNearPoint(x, y, map, radius, layerId ?? undefined);
  // From a hidden player: only the listeners who may see them (as chat.ts and broadcastFishing keep it on their node).
  if (hidden) listeners = listeners.filter((p) => p.isAdmin || (hidden.as === "vanished" && !!hidden.who && inParty(p, hidden.who)));
  if (!speaker) {
    for (const player of listeners) send(player, packets, bestEffort);
    return;
  }

  const mirror = mirrorByUsername(speaker);
  if (mirror) {
    const viewers = new Set(findPlayersWithTargetInAOI(mirror.id).map((p) => String(p.id)));
    listeners = listeners.filter((p) => viewers.has(String(p.id)));
  }
  if (listeners.length === 0) return;
  ignores.notIgnoring(speaker, listeners.map((p) => p.username)).then((heard) => {
    const hearing = new Set(heard);
    for (const player of listeners) if (hearing.has(player.username)) send(player, packets, bestEffort);
  }, (error) => {
    // Ignore lists that cannot be read hold nothing back, as in chatgate: chat goes on.
    log.error(`Ignore lists could not be read, so a line from ${speaker} is not held back by them: ${error}`);
    for (const player of listeners) send(player, packets, bestEffort);
  });
}
