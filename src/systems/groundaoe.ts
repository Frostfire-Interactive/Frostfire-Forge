import AOI_CONFIG from "../config/aoi.json";
import playerCache from "../services/playermanager";
import layerManager from "../services/layermanager";
import { broadcastEffectsUpdate, applySpellEffects, cancelEffect, getVanishedEffectId } from "./spelleffects";
import { packetManager } from "../socket/packet_manager";
import log from "../modules/logger";
import { setPlayerCombat, listener, Events } from "./events";
import { broadcastToAOIBestEffort, getPlayersNearPoint } from "../socket/aoi";
import playerSystem from "./player";
import { areaSpellHarms, PVP_BODY, pvpEnabled } from "./pvpzone";
import { isHeld } from "./cutsceneheld";
import { healingTaken, healPlayer, setSheltered, takeHit } from "./hits";
import { armorOf, modifierFlag } from "./modifiers";
import { lowerSolid, raiseSolid } from "./solids";
import { giveModifier } from "./modifiereffects";
import { setInOwnArea } from "./selfstate";
import { againstPlayers, crowdFactor, effectOf, effectsOf, fitted, stateFactor, type TargetState } from "./spellpower";
import { setAreaAt, stateOfPlayer } from "./targetstate";
import { nextEntityId } from "../cluster/entityids";
import { mirrorsOnLayerNear } from "../cluster/mirrors";
import { inParty as inPartyList } from "../socket/partystate.ts";
import { areDueling, duelShields, onDuelOver } from "./duels";

export interface GroundAoeZone {
  id: string;
  spellId: number;
  spellName: string;
  casterId: string;
  casterUsername: string;
  /** Without ".json": the key players are filed under. */
  mapName: string;
  /** The caster's layer when it was cast: only that layer's players see it or are hit by it. Null: no layer. */
  layerId: string | null;
  position: { x: number; y: number };
  radius: number;
  duration: number;
  tickInterval: number;
  damagePerTick: number;
  damageType: "damage" | "heal";
  particles: string[] | null;
  effects: any[] | null;
  spell: any;
  /** The players this zone has been shown to (and not yet removed from): the ones its despawn must reach. */
  viewers: Set<string>;
  createdAt: number;
  expiresAt: number;
  nextTickAt: number;
  /** It goes where its caster goes. */
  follows?: boolean;
  /** It moves: which way (one step, null while there is none), how fast (px a second), and whether toward the nearest enemy. */
  drift?: { way: { x: number; y: number } | null; speed: number; seeks: boolean; movedAt: number; soughtAt: number };
  /** How many heals are left in it: it is gone with the last. */
  sips?: number;
  /** It does nothing until an enemy is in it, or its caster casts `cast`: then `blast`, all at once. */
  trap?: { cast: string; blast: unknown; timed?: boolean; more?: number; /** Only a death in it sets it off, again and again: how far around who died. */ deaths?: number };
  /** The middles of the circles it is made of, when it is not one: a trail, a wall. `position` is the middle of all. */
  points?: { x: number; y: number }[];
  /** It hits who comes into it, at most once in `every` ms, and does nothing else. `in`: who is in it now. */
  wall?: { every: number; hit: Map<string, number>; in: Set<string> };
  /** It does nothing by itself: what it does lands on an enemy in it that casts a spell. */
  waits?: boolean;
  /** Enemies in it cannot target anyone outside of it. */
  closes?: boolean;
  /** Its caster and their party go to another zone of the caster's from it. `came`: who came out of it and has not left it since. */
  passage?: { to: string; came: Set<string> };
  /** Each hit makes the next on the same target stronger by `value` percent, up to `most` times. */
  grows?: { value: number; most: number; hits: Map<string, number> };
  /** The whole cast, for what is not done by its ticks. */
  blast?: unknown;
  /** What its hits gave its caster so far, for what is limited for each cast (spellthen.ts). */
  gave?: Map<string, number>;
  /** Who had a tick of it already ("c:" and a creature's id, or a player's id): what is `once` they get no more. */
  met?: Set<string>;
  /** How many its tick reaches now. */
  reached?: number;
  /** How many casts it echoed. */
  echoed?: number;
  /** It takes this much (percent) off what its caster's party takes in it from enemies outside of it. */
  shelters?: number;
  /** It holds the resource its caster gathers by damaging enemies in it, until they touch it. */
  collects?: { held: number; most: number; near: number };
  /** Nobody walks or casts through it: how wide it stands (px). */
  solid?: number;
  /** A line between its caster and another zone of theirs, which it needs: that zone's id, and when it is shown next. */
  tether?: { to: string; shownAt: number };
}

/** The effects of a zone's tick on one it reaches: those that happen once only the first time. */
export function tickEffects(zone: GroundAoeZone, who: string): any[] {
  const effects = zone.effects ?? [];
  if (!effects.some((e) => e?.once)) return effects;
  zone.met ??= new Set();
  if (!zone.met.has(who)) {
    zone.met.add(who);
    return effects;
  }
  return effects.filter((e) => !e?.once);
}

/** Whether a spot is in a zone. */
export function inZone(zone: GroundAoeZone, at: { x: number; y: number }): boolean {
  for (const p of zone.points ?? [zone.position]) if ((at.x - p.x) ** 2 + (at.y - p.y) ** 2 <= zone.radius ** 2) return true;
  return false;
}
/** How far from its middle a zone reaches. */
export const spanOf = (zone: GroundAoeZone): number =>
  zone.points ? zone.radius + Math.max(0, ...zone.points.map((p) => Math.hypot(p.x - zone.position.x, p.y - zone.position.y))) : zone.radius;

/** What the next hit of a zone on somebody is multiplied by for those before it. */
export function growth(zone: GroundAoeZone, who: string): number {
  if (!zone.grows) return 1;
  const before = zone.grows.hits.get(who) ?? 0;
  zone.grows.hits.set(who, before + 1);
  return 1 + (zone.grows.value * Math.min(before, zone.grows.most)) / 100;
}

/** Whether something keeps who stands at `from` from targeting `to`. `enemy`: whether the caster of a zone is one of theirs. */
export const closedIn = (map: unknown, layerId: string | null, from: { x: number; y: number }, to: { x: number; y: number }, enemy: (casterId: string) => boolean): boolean =>
  getZonesOnMap(String(map ?? "")).some((z) => z.closes && z.expiresAt > Date.now() && (z.layerId === layerId || layerId === null) && inZone(z, from) && !inZone(z, to) && enemy(z.casterId));

setInOwnArea((player, spell, now) => {
  const at = player?.location?.position, id = String(player?.id);
  return !!at && getZonesOnMap(String(player.location.map ?? "")).some((z) => z.casterId === id && z.expiresAt > now && (spell === "" || z.spellName.toLowerCase() === spell.toLowerCase()) && z.layerId === layerManager.getPlayerLayer(id) && inZone(z, at));
});

const holds = (z: GroundAoeZone, layerId: string | null, now: number): boolean => z.expiresAt > now && (z.layerId === layerId || layerId === null);

/** A player's own area of a spell that lies on the ground now: the newest. */
export const areaOf = (caster: any, spell: string, now: number = Date.now()): GroundAoeZone | undefined =>
  getZonesOnMap(String(caster?.location?.map ?? "")).findLast((z) => z.casterId === String(caster.id) && !z.tether && z.spellName.toLowerCase() === spell.toLowerCase() && holds(z, layerManager.getPlayerLayer(String(caster.id)), now));

setAreaAt((map, at, casterId, spell, now) =>
  getZonesOnMap(String(map ?? "")).some((z) => z.casterId === casterId && z.expiresAt > now && z.spellName.toLowerCase() === spell.toLowerCase() && z.layerId === layerManager.getPlayerLayer(casterId) && inZone(z, at)));

setSheltered((target, from) => {
  const at = target?.location?.position;
  const there = from?.at ?? (from ? playerCache.get(from.id)?.location?.position : null);
  if (!at || !there || from!.id === String(target.id)) return 0;
  let most = 0;
  for (const z of getZonesOnMap(String(target.location.map ?? ""))) {
    if (!z.shelters || z.shelters <= most || !holds(z, layerManager.getPlayerLayer(String(target.id)), Date.now()) || !inZone(z, at) || inZone(z, there)) continue;
    if (z.casterId === String(target.id) || inPartyList(playerCache.get(z.casterId), target.username)) most = z.shelters;
  }
  return most;
});

/** Told of each enemy a tick of a zone hits; set by spellthen.ts. */
let zoneNews: ((zone: GroundAoeZone, caster: any, state: TargetState) => void) | null = null;
export const setZoneNews = (fn: typeof zoneNews): void => { zoneNews = fn; };
export const zoneHit = (zone: GroundAoeZone, caster: any, state: TargetState): void => { if (caster) zoneNews?.(zone, caster, state); };

/** What a wall or a passage does at each pass; set by spellhits.ts. */
let passHandler: ((zone: GroundAoeZone) => Promise<void>) | null = null;
export const setPassHandler = (fn: typeof passHandler): void => { passHandler = fn; };

/** Where the enemy nearest to a zone is; set by spellhits.ts. */
let seekHandler: ((zone: GroundAoeZone) => Promise<{ x: number; y: number } | null>) | null = null;
export const setSeekHandler = (fn: typeof seekHandler): void => { seekHandler = fn; };
const SEEK_MS = 1000, SEEK_STOPS_PX = 8;

/** Moves a zone that drifts, and turns one that goes after an enemy. */
async function drift(zone: GroundAoeZone, now: number): Promise<void> {
  const d = zone.drift!, seconds = Math.max(0, now - d.movedAt) / 1000;
  d.movedAt = now;
  if (d.way) zone.position = { x: zone.position.x + d.way.x * d.speed * seconds, y: zone.position.y + d.way.y * d.speed * seconds };
  if (!d.seeks || now - d.soughtAt < SEEK_MS) return;
  d.soughtAt = now;
  const to = (await seekHandler?.(zone)) ?? null, far = to ? Math.hypot(to.x - zone.position.x, to.y - zone.position.y) : 0;
  const was = d.way;
  d.way = to && far > SEEK_STOPS_PX ? { x: (to.x - zone.position.x) / far, y: (to.y - zone.position.y) / far } : null;
  if (!was && !d.way) return;
  const packet = spawnPacket(zone);
  for (const playerId of zone.viewers) sendTo(playerCache.get(playerId), packet);
}

/** Lets go what lies in wait once an enemy is in it, or (`over`) its time is; set by spellhits.ts. */
let trapHandler: ((zone: GroundAoeZone, over: boolean) => Promise<void>) | null = null;
export const setTrapHandler = (fn: typeof trapHandler): void => { trapHandler = fn; };

/** The most circles one zone can be made of. */
const MOST_POINTS = 60;
const SCHEDULER_INTERVAL_MS = 250;
let schedulerInterval: ReturnType<typeof setInterval> | null = null;

const zonesByMap = new Map<string, GroundAoeZone[]>();
const zoneOccupants = new Map<string, Set<string>>();
const remoteZones = new Map<string, GroundAoeZone>();

let playerDeathHandler: ((player: any, attacker: any, damageInfo: { damage: number; isCrit: boolean }) => Promise<void>) | null = null;

/** Applies a zone tick to creatures inside it and answers what it dealt; registered by the creature system. */
type CreatureZoneHandler = (zone: GroundAoeZone, caster: any) => number | void;
let creatureZoneHandler: CreatureZoneHandler | null = null;

export function setCreatureZoneHandler(handler: CreatureZoneHandler) {
  creatureZoneHandler = handler;
}

export function setPlayerDeathHandler(handler: typeof playerDeathHandler) {
  playerDeathHandler = handler;
}

/** Sends a player's stats to their party members by name, wherever they are; registered by the receiver. */
let partyStatsSender: ((player: any) => void) | null = null;

export function setPartyStatsSender(handler: typeof partyStatsSender) {
  partyStatsSender = handler;
}

/** A player's new stats from a zone's effects (a barrier, a heal over time): to who can see them and to their party. */
export function broadcastZoneStats(player: any): void {
  broadcastToAOIBestEffort(player, packetManager.updateStats({ id: player.id, target: player.id, stats: player.stats }));
  partyStatsSender?.(player);
}

type MirrorZoneHitHandler = (caster: any, mirror: any, zone: GroundAoeZone, damage: number) => Promise<unknown>;
let mirrorZoneHitHandler: MirrorZoneHitHandler | null = null;

export function setMirrorZoneHitHandler(handler: MirrorZoneHitHandler | null) {
  mirrorZoneHitHandler = handler;
}

function zoneAudience(zone: GroundAoeZone): any[] {
  const { x, y } = zone.position;
  return getPlayersNearPoint(x, y, zone.mapName, AOI_CONFIG.DEFAULT_RADIUS, zone.layerId).filter((player) => {
    const pPos = player.location.position;
    const sight = player.aoi?.aoiRadius || AOI_CONFIG.DEFAULT_RADIUS;
    return (pPos.x - x) ** 2 + (pPos.y - y) ** 2 <= sight * sight;
  });
}

// Reliable: a lost spawn leaves a zone nobody sees, a lost despawn one that never ends.
function sendTo(player: any, packets: any[]) {
  if (!player?.wt || player.wt.readyState !== 1) return;
  // A send that throws (a stream that just closed) must not stop the pass: the zones after this one still tick.
  try {
    for (const packet of packets) player.wt.send(packet);
  } catch (error) {
    log.debug(`Ground AoE packet not sent to ${player.id}: ${error}`);
  }
}

/** A zone of several circles is shown as that many. */
const shownAs = (zone: GroundAoeZone): { id: string; x: number; y: number }[] =>
  zone.tether ? [] : zone.points ? zone.points.map((p, i) => ({ id: `${zone.id}:${i}`, x: p.x, y: p.y })) : [{ id: zone.id, ...zone.position }];

const despawnPackets = (zone: GroundAoeZone): any[] => shownAs(zone).flatMap(({ id }) => packetManager.groundAoeDespawn({ id }));

const spawnPacket = (zone: GroundAoeZone): any[] => shownAs(zone).flatMap(({ id, x, y }) => packetManager.groundAoeSpawn({
    id,
    spell: zone.spellName,
    casterId: zone.casterId,
    x,
    y,
    radius: zone.radius,
    duration: Math.max(0, Math.ceil((zone.expiresAt - Date.now()) / 1000)),
    damageType: zone.damageType,
    particles: zone.particles,
    casterUsername: zone.casterUsername,
    ...(zone.follows ? { follows: true } : {}),
    ...(zone.drift?.way ? { drift: { x: zone.drift.way.x * zone.drift.speed, y: zone.drift.way.y * zone.drift.speed } } : {}),
    ...(zone.solid ? { solid: zone.solid } : {}),
  }));

// The despawn goes to everyone the zone was shown to, wherever they have walked since (connected ones only).
function despawnToViewers(zone: GroundAoeZone) {
  const packet = despawnPackets(zone);
  for (const playerId of zone.viewers) sendTo(playerCache.get(playerId), packet);
  zone.viewers.clear();
}

function syncViewers(zone: GroundAoeZone) {
  const audience = new Map<string, any>();
  for (const player of zoneAudience(zone)) audience.set(String(player.id), player);
  for (const [playerId, player] of audience) {
    if (zone.viewers.has(playerId)) continue;
    zone.viewers.add(playerId);
    sendTo(player, spawnPacket(zone));
  }
  const despawn = despawnPackets(zone);
  for (const playerId of zone.viewers) {
    if (audience.has(playerId)) continue;
    zone.viewers.delete(playerId);
    sendTo(playerCache.get(playerId), despawn);
  }
}

export function resyncZonesFor(player: any, fresh = false): void {
  if (!player?.wt) return;
  const playerId = String(player.id);
  const mapName = String(player.location?.map ?? "").replaceAll(".json", "");
  const layerId = layerManager.getPlayerLayer(playerId);
  const despawn = despawnPackets;
  for (const zone of [...getAllZones(), ...remoteZones.values()]) {
    if (fresh) zone.viewers.delete(playerId);
    else if (zone.viewers.has(playerId) && (zone.layerId !== layerId || zone.mapName !== mapName)) {
      zone.viewers.delete(playerId);
      sendTo(player, despawn(zone));
    }
  }
  const pos = player.location?.position;
  if (!pos) return;
  const sight = player.aoi?.aoiRadius || AOI_CONFIG.DEFAULT_RADIUS;
  const inRange = (z: GroundAoeZone) => z.mapName === mapName && z.layerId === layerId && (z.position.x - pos.x) ** 2 + (z.position.y - pos.y) ** 2 <= sight * sight;
  for (const zone of [...getZonesInRange(mapName, layerId, pos.x, pos.y, sight), ...[...remoteZones.values()].filter(inRange)]) {
    if (zone.viewers.has(playerId)) continue;
    zone.viewers.add(playerId);
    sendTo(player, spawnPacket(zone));
  }
}

export function addRemoteZone(r: any): boolean {
  if (findZoneById(String(r.id))) return false;
  const zone: GroundAoeZone = {
    id: String(r.id),
    spellId: Number(r.spellId) || 0,
    spellName: String(r.spellName ?? ""),
    casterId: String(r.casterId ?? ""),
    casterUsername: String(r.casterUsername ?? ""),
    mapName: String(r.mapName ?? "").replaceAll(".json", ""),
    layerId: r.layerId ?? null,
    position: { x: Number(r.x) || 0, y: Number(r.y) || 0 },
    radius: Number(r.radius) || 0,
    duration: Number(r.duration) || 0,
    // Never ticked here: no interval, damage, effects or spell.
    tickInterval: 0,
    damagePerTick: 0,
    damageType: r.damageType === "heal" ? "heal" : "damage",
    particles: Array.isArray(r.particles) ? r.particles : null,
    effects: null,
    spell: null,
    viewers: remoteZones.get(String(r.id))?.viewers ?? new Set<string>(),
    createdAt: Number(r.createdAt) || Date.now(),
    expiresAt: Number(r.expiresAt) || 0,
    nextTickAt: Infinity,
    ...(Array.isArray(r.points) ? { points: r.points.slice(0, MOST_POINTS).map((p: any) => ({ x: Number(p?.x) || 0, y: Number(p?.y) || 0 })) } : {}),
  };
  remoteZones.set(zone.id, zone);
  syncViewers(zone);
  startScheduler();
  return true;
}

export function removeRemoteZone(id: string): void {
  const zone = remoteZones.get(id);
  if (!zone) return;
  remoteZones.delete(id);
  despawnToViewers(zone);
  if (getTotalZoneCount() === 0) stopScheduler();
}

function generateZoneId(): string {
  return `groundaoe_${nextEntityId()}`;
}

export function spawnZone(zoneData: {
  spellId: number;
  spellName: string;
  casterId: string;
  casterUsername: string;
  mapName: string;
  position: { x: number; y: number };
  radius: number;
  duration: number;
  tickInterval: number;
  damagePerTick: number;
  damageType: "damage" | "heal";
  particles: string[] | null;
  effects: any[] | null;
  spell: any;
  follows?: boolean;
  sips?: number;
  trap?: GroundAoeZone["trap"];
  points?: { x: number; y: number }[];
  /** What only some zones do (see GroundAoeZone). */
  more?: Pick<GroundAoeZone, "drift" | "wall" | "waits" | "closes" | "passage" | "grows" | "blast" | "gave" | "shelters" | "solid" | "tether" | "collects">;
}): GroundAoeZone {
  const now = Date.now();
  const mapName = String(zoneData.mapName ?? "").replaceAll(".json", "");
  const durationMs = zoneData.duration * 1000;
  const tickIntervalMs = (zoneData.tickInterval || 1) * 1000;

  const zone: GroundAoeZone = {
    id: generateZoneId(),
    spellId: zoneData.spellId,
    spellName: zoneData.spellName,
    casterId: zoneData.casterId,
    casterUsername: zoneData.casterUsername,
    mapName,
    layerId: layerManager.getPlayerLayer(zoneData.casterId),
    position: zoneData.position,
    radius: zoneData.radius,
    duration: durationMs,
    tickInterval: tickIntervalMs,
    damagePerTick: zoneData.damagePerTick,
    damageType: zoneData.damageType,
    particles: zoneData.particles,
    effects: zoneData.effects,
    spell: zoneData.spell,
    viewers: new Set<string>(),
    createdAt: now,
    expiresAt: now + durationMs,
    nextTickAt: now + tickIntervalMs,
    ...(zoneData.follows ? { follows: true } : {}),
    ...(zoneData.sips ? { sips: zoneData.sips } : {}),
    ...(zoneData.trap ? { trap: zoneData.trap } : {}),
    ...(zoneData.points ? { points: zoneData.points.slice(0, MOST_POINTS) } : {}),
    ...zoneData.more,
  };

  if (!zonesByMap.has(zone.mapName)) {
    zonesByMap.set(zone.mapName, []);
  }
  zonesByMap.get(zone.mapName)!.push(zone);
  if (zone.solid) raiseSolid({ id: zone.id, map: zone.mapName, layerId: zone.layerId, ...zone.position, width: zone.solid });

  const initialOccupants = new Set<string>();
  for (const player of getPlayersNearPoint(zone.position.x, zone.position.y, zone.mapName, spanOf(zone), zone.layerId)) {
    if (!zone.points || inZone(zone, player.location.position)) initialOccupants.add(player.id);
  }
  zoneOccupants.set(zone.id, initialOccupants);

  syncViewers(zone);

  startScheduler();

  return zone;
}

export function removeZone(zoneId: string): boolean {
  let found = false;
  for (const [mapName, zones] of zonesByMap.entries()) {
    const idx = zones.findIndex((z) => z.id === zoneId);
    if (idx !== -1) {
      const [zone] = zones.splice(idx, 1);
      if (zones.length === 0) {
        zonesByMap.delete(mapName);
      }
      despawnToViewers(zone);
      if (zone.solid) lowerSolid(zone.id);
      found = true;
      break;
    }
  }

  const occupants = zoneOccupants.get(zoneId);
  if (occupants) {
    const zone = findZoneById(zoneId);
    for (const playerId of occupants) {
      const player = playerCache.get(playerId);
      if (player) {
        listener.emit(Events.PLAYER_LEFT_AOE, { player, zoneId, spellName: zone?.spellName || "" } as any);
      }
    }
    zoneOccupants.delete(zoneId);
  }

  if (found && getTotalZoneCount() === 0) {
    stopScheduler();
  }
  return found;
}

// A duel is over: the harmful areas its two players left on the ground go with it, so none of them kills who was left at 1 health.
onDuelOver((aId, bId) => {
  for (const zone of getAllZones()) {
    if (zone.damageType !== "heal" && (zone.casterId === aId || zone.casterId === bId)) removeZone(zone.id);
  }
});

export function clearZonesForMap(map: string): void {
  const mapName = String(map ?? "").replaceAll(".json", "");
  const zones = zonesByMap.get(mapName);
  if (zones && zones.length > 0) {
    for (const zone of zones) {
      despawnToViewers(zone);
      if (zone.solid) lowerSolid(zone.id);
      const occupants = zoneOccupants.get(zone.id);
      if (occupants) {
        for (const playerId of occupants) {
          const player = playerCache.get(playerId);
          if (player) {
            listener.emit(Events.PLAYER_LEFT_AOE, { player, zoneId: zone.id, spellName: zone.spellName } as any);
          }
        }
        zoneOccupants.delete(zone.id);
      }
    }
  }
  zonesByMap.delete(mapName);
  if (getTotalZoneCount() === 0) {
    stopScheduler();
  }
}

/** Puts a zone somewhere else: it goes on from there. */
export function moveZone(zone: GroundAoeZone, to: { x: number; y: number }): void {
  despawnToViewers(zone);
  zone.position = { x: to.x, y: to.y };
  syncViewers(zone);
}

/** The maps that have zones of this node's own. */
export function zoneMaps(): string[] {
  return [...zonesByMap.keys()];
}

export function getZonesOnMap(mapName: string): GroundAoeZone[] {
  return zonesByMap.get(String(mapName ?? "").replaceAll(".json", "")) || [];
}

export function getZonesInRange(mapName: string, layerId: string | null, x: number, y: number, radius: number): GroundAoeZone[] {
  return getZonesOnMap(mapName).filter(
    (z) => z.layerId === layerId && (z.position.x - x) ** 2 + (z.position.y - y) ** 2 <= radius * radius
  );
}

export function getAllZones(): GroundAoeZone[] {
  const all: GroundAoeZone[] = [];
  for (const zones of zonesByMap.values()) {
    all.push(...zones);
  }
  return all;
}

function getTotalZoneCount(): number {
  // Remote zones keep the scheduler running for their viewer pass.
  let count = remoteZones.size;
  for (const zones of zonesByMap.values()) {
    count += zones.length;
  }
  return count;
}

export function findZoneById(zoneId: string): GroundAoeZone | undefined {
  for (const zones of zonesByMap.values()) {
    const found = zones.find((z) => z.id === zoneId);
    if (found) return found;
  }
  return undefined;
}

function startScheduler(): void {
  if (schedulerInterval) return;
  schedulerInterval = setInterval(() => {
    processZoneTicks().catch((err) => {
      log.error(`GroundAoe tick error: ${err}`);
    });
  }, SCHEDULER_INTERVAL_MS);
}

function stopScheduler(): void {
  if (schedulerInterval) {
    clearInterval(schedulerInterval);
    schedulerInterval = null;
  }
}

/** Exported for tests; the scheduler calls it. */
export async function processZoneTicks(): Promise<void> {
  const now = Date.now();
  const zonesToRemove: string[] = [];

  for (const [mapName, zones] of zonesByMap.entries()) {
    for (let i = zones.length - 1; i >= 0; i--) {
      const zone = zones[i];

      if (now >= zone.expiresAt) {
        if (zone.trap?.timed) await trapHandler?.(zone, true);
        zonesToRemove.push(zone.id);
        continue;
      }

      if (zone.follows) {
        const live = playerCache.get(zone.casterId), at = live?.location?.position;
        if (!at || live.isDead || live.isGhost || String(live.location.map).replaceAll(".json", "") !== mapName || layerManager.getPlayerLayer(zone.casterId) !== zone.layerId) {
          zonesToRemove.push(zone.id);
          continue;
        }
        zone.position = { x: at.x, y: at.y };
      }

      if (zone.drift) await drift(zone, now);

      if (zone.tether) {
        const live = playerCache.get(zone.casterId), other = zones.find((z) => z.id === zone.tether!.to && z.expiresAt > now);
        if (!other || !live?.location?.position || live.isDead || live.isGhost || String(live.location.map).replaceAll(".json", "") !== mapName) {
          zonesToRemove.push(zone.id);
          continue;
        }
      }

      // Every pass, not only on the zone's own tick: someone who walks into view should see it at once.
      syncViewers(zone);

      if (zone.trap) {
        if (!zone.trap.timed) await trapHandler?.(zone, false);
        continue;
      }
      if (zone.wall || zone.passage || zone.collects) {
        await passHandler?.(zone);
        continue;
      }
      if (zone.waits || zone.solid) continue;

      if (zone.nextTickAt <= now) {
        zone.nextTickAt += zone.tickInterval;

        const caster = playerCache.get(zone.casterId);
        const isHeal = zone.damageType === "heal";

        const affectedPlayers: any[] = [];
        const currentOccupants = new Set<string>();
        // Only this layer's players within the radius can be hit.
        for (const player of getPlayersNearPoint(zone.position.x, zone.position.y, mapName, spanOf(zone), zone.layerId)) {
          if (zone.points && !inZone(zone, player.location.position)) continue;
          if (player.isGuest) continue;
          // Ghosts and corpses are unaffected by ground effects.
          if (player.isGhost || player.isDead) continue;
          // An admin in stealth is out of the game for everyone else: the zone neither touches nor counts them.
          if (player.isStealth) continue;
          const pPos = player.location.position;

          currentOccupants.add(player.id);

          // The two of a running duel are enemies, of one party or not, and wherever they stand.
          const duelFoe = areDueling(zone.casterId, String(player.id));
          const inParty = !duelFoe && inPartyList(caster, player.username);
          // A duel keeps out everyone who has no part in it, both ways (duels.ts).
          if (duelShields(zone.casterId, player.id, !isHeal)) continue;

          if (isHeal) {
            if (player.id !== zone.casterId && !inParty) continue;
            // (of what is used up, only who is hurt takes any)
            if (zone.sips !== undefined && player.stats?.health >= player.stats?.total_max_health) continue;
          } else {
            if (player.id === zone.casterId || inParty) continue;
            // A player held in a cutscene is out of harm's way, and one the ground does nothing to.
            if (isHeld(player) || modifierFlag(player, "no_ground")) continue;
            // A hostile zone harms nobody standing in a no-PvP zone, nor anyone while its caster stands in one.
            const allowed = (position: { x: number; y: number }) => playerSystem.isInPvPZone(mapName, position as PositionData, PVP_BODY);
            if (!duelFoe && !(await areaSpellHarms(caster?.location?.position, pPos, allowed, pvpEnabled(player.username)))) continue;
          }
          affectedPlayers.push(player);
        }

        const prevOccupants = zoneOccupants.get(zone.id) || new Set<string>();
        for (const playerId of currentOccupants) {
          if (!prevOccupants.has(playerId)) {
            const entered = playerCache.get(playerId);
            if (entered) {
              listener.emit(Events.PLAYER_ENTER_AOE, { player: entered, zoneId: zone.id, spellName: zone.spellName } as any);
            }
          }
        }
        for (const playerId of prevOccupants) {
          if (!currentOccupants.has(playerId)) {
            const left = playerCache.get(playerId);
            if (left) {
              listener.emit(Events.PLAYER_LEFT_AOE, { player: left, zoneId: zone.id, spellName: zone.spellName } as any);
            }
          }
        }
        zoneOccupants.set(zone.id, currentOccupants);

        // Players of neighbouring nodes standing in the zone: the same checks, then the hit goes to their owner.
        const mirrorHits: Promise<unknown>[] = [];
        if (caster && mirrorZoneHitHandler) {
          for (const mirror of mirrorsOnLayerNear(mapName, zone.position.x, zone.position.y, spanOf(zone), zone.layerId)) {
            if (mirror.isGuest || mirror.isGhost || mirror.isDead || mirror.isStealth) continue;
            const mPos = mirror.location?.position;
            if (!mPos || (zone.points && !inZone(zone, mPos))) continue;
            // The duel's rules hold for a player of another node as for one here (duels.ts): a duelist's area harms
            // nobody but their opponent, and the opponent is an enemy, of one party or not, and wherever they stand.
            // The opponent may be held by another node: this node holds a copy of the duel and knows them for it.
            const duelFoe = areDueling(zone.casterId, String(mirror.id));
            if (duelShields(zone.casterId, mirror.id, !isHeal)) continue;
            const inParty = !duelFoe && inPartyList(caster, mirror.username);
            if (isHeal) {
              if (!inParty) continue;
            } else {
              if (inParty) continue;
              const allowed = (position: { x: number; y: number }) => playerSystem.isInPvPZone(mapName, position as PositionData, PVP_BODY);
              if (!duelFoe && !(await areaSpellHarms(caster.location?.position, mPos, allowed, pvpEnabled(mirror.username)))) continue;
            }
            let tickDamage = zone.damagePerTick;
            if (tickDamage > 0 && !isHeal) {
              tickDamage = Math.round(tickDamage * againstPlayers(zone.spell));
              const av = mirror.stats?.stat_avoidance || 0;
              if (Math.random() * 100 < av) tickDamage = 0;
              if (tickDamage > 0) {
                const ar = mirror.stats?.stat_armor || 0;
                tickDamage = Math.floor(tickDamage * (1 - Math.min(ar, 75) / 100));
              }
            }
            mirrorHits.push(mirrorZoneHitHandler(caster, mirror, zone, tickDamage).catch((e) => log.error(`Ground AoE hit on a mirror failed: ${e}`)));
          }
        }

        // Creatures standing in the zone take the tick too (hostile zones only).
        let dealt = 0;
        zone.reached = affectedPlayers.length;
        if (!isHeal && creatureZoneHandler) {
          try {
            dealt += creatureZoneHandler(zone, caster || null) || 0;
          } catch (e) {
            log.error(`Ground AoE creature tick failed: ${e}`);
          }
        }

        const hurtMost = isHeal ? [...affectedPlayers].sort((a, b) => a.stats.health / a.stats.total_max_health - b.stats.health / b.stats.total_max_health)[0] : null;
        for (const player of affectedPlayers) {
          if (zone.sips !== undefined) {
            if (zone.sips <= 0) break;
            zone.sips--;
          }
          const state = { ...stateOfPlayer(player, zone.casterId), alone: zone.reached === 1 };
          if (!isHeal) zoneHit(zone, caster, state);
          let tickDamage = Math.round(zone.damagePerTick * (isHeal ? 1 : growth(zone, String(player.id))) * crowdFactor(zone.spell, zone.reached ?? 1, player === affectedPlayers[0], player === hurtMost) * (caster ? stateFactor(caster, zone.spell, state, isHeal) : 1) * (isHeal ? 1 : againstPlayers(zone.spell)));

          if (tickDamage > 0 && !isHeal) {
            const av = player.stats?.stat_avoidance || 0;
            if (Math.random() * 100 < av) tickDamage = 0;
            if (tickDamage > 0) {
              const ar = armorOf(player);
              tickDamage = Math.floor(tickDamage * (1 - Math.min(ar, 75) / 100));
            }
          }

          if (tickDamage > 0 && !isHeal) {
            // (what health loses is what is shown, here as before)
            tickDamage = takeHit(player, tickDamage, { id: zone.casterId, periodic: true }).toHealth;
            dealt += tickDamage;
          }
          if (isHeal && tickDamage < 0) tickDamage = -healingTaken(player, -tickDamage);

          player.stats.health = Math.round((player.stats.health || 0) - tickDamage);
          if (isHeal && player.stats.health > player.stats.total_max_health) {
            player.stats.health = player.stats.total_max_health;
          }

          if (!isHeal && tickDamage !== 0) {
            setPlayerCombat(player, true);
            player.last_attack = performance.now();
            if (caster) {
              setPlayerCombat(caster, true);
              caster.last_attack = performance.now();
            }
          }

          if (!isHeal && tickDamage > 0 && player.isVanished) {
            const vanishId = getVanishedEffectId(player);
            if (vanishId) {
              cancelEffect(player, vanishId);
              broadcastEffectsUpdate(player);
            }
          }

          if (player.stats.health <= 0) {
            if (playerDeathHandler && caster) {
              try {
                await playerDeathHandler(player, caster, { damage: tickDamage, isCrit: false });
              } catch (e) {
                log.error(`GroundAoe death handler failed: ${e}`);
              }
            } else if (player.stats.health <= 0) {
              player.stats.health = 1;
            }
          }

          if (tickDamage !== 0) {
            broadcastToAOIBestEffort(player, packetManager.updateStats({
              id: zone.casterId,
              target: player.id,
              stats: player.stats,
              isCrit: false,
              damage: tickDamage,
            }));
            // Party frames follow the hit too, for members out of view.
            partyStatsSender?.(player);
          }

          if (caster && zone.spell && zone.effects && zone.effects.length > 0 && player.stats.health! > 0) {
            // Its effects reach the player's bars, buff icons and party frames, as a cast's do.
            await applySpellEffects(fitted({ ...zone.spell, effects: tickEffects(zone, String(player.id)) }, state), caster, player, broadcastZoneStats, broadcastEffectsUpdate);
          }
        }
        await Promise.all(mirrorHits);

        if (zone.sips !== undefined && zone.sips <= 0) zonesToRemove.push(zone.id);

        if (caster?.stats && !caster.isDead && zone.spell) {
          // A share of what it dealt heals who left it there, and some of it is theirs only while they stand in it.
          const share = Number(effectOf(zone.spell, "drain")?.value) || 0;
          if (share > 0 && dealt > 0) healPlayer(caster, (dealt * share) / 100, caster, zone.spellName);
          const at = caster.location?.position;
          const here = at && String(caster.location.map).replaceAll(".json", "") === mapName && inZone(zone, at);
          if (here) for (const effect of effectsOf(zone.spell, "modifier")) if (effect.who === "inside") await giveModifier(caster, zone.spell, effect);
          const shared = effectsOf(zone.spell, "modifier").filter((e) => e.who === "party");
          if (shared.length) for (const p of getPlayersNearPoint(zone.position.x, zone.position.y, mapName, spanOf(zone), zone.layerId)) {
            if (!inZone(zone, p.location.position) || p.isDead || p.isGhost || (p.id !== zone.casterId && !inPartyList(caster, p.username))) continue;
            for (const effect of shared) await giveModifier(p, zone.spell, effect);
          }
        }
      }
    }
  }

  for (const zoneId of zonesToRemove) {
    removeZone(zoneId);
  }

  // Remote zones: the viewer pass only. An expired one waits for its owner's despawn.
  for (const zone of remoteZones.values()) {
    if (now < zone.expiresAt) syncViewers(zone);
  }
}

