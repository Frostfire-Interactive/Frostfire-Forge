import AOI_CONFIG from "../../config/aoi.json";
import { spawnsHere } from "../../cluster";
import { ghosts } from "../../cluster/ghosts";
import { linkCalls } from "../../cluster/linkcalls";
import { mirrorOwner, mirrorPlayers } from "../../cluster/mirrors";
import { onPeerNews, tellPeers } from "../../cluster/peernews";
import log from "../../modules/logger";
import { getIconUrl } from "../../modules/spriteSheetManager";
import assetCache from "../../services/assetCache";
import layerManager, { blockOf } from "../../services/layermanager";
import mapIndex from "../../services/mapindex";
import playerCache from "../../services/playermanager";
import { packetManager } from "../../socket/packet_manager";
import creatures from "../creatures";
import { Events, listener } from "../events";
import { setQuantitySource } from "../itembounds";
import spellEffects from "../spelleffects";
import { giveHanded, messagesOf, plan, stillAllowed, wordsOf, type Attempt, type Written } from "../activities/attempt";
import { fill, ORIGINALS, type Activity } from "../activities/model";
import type { Given, RuleSet } from "../activities/rulesets";
import { activities, forgetActivities, ruleSets } from "../activities/store";
import { hasRoomForAll } from "../vendors";
import { allAreas, DEFAULT_SIZE, forgetAreas } from "./areas";
import { previewSpots } from "./placement";
import { answerGather, receiveGathered, RemoteGatherers, requestGather, withRemoteGatherers, type RemoteGatherer } from "./remote";
import { GatherService, REASONS, type Gatherer, type Play, type ReasonKey } from "./service";
import { GatherSpawner } from "./spawner";
import { GatherSync, type GatherViewer } from "./sync";
import type { GatherArea, GatherNode, GatherNodeSnapshot } from "./types";
import { sameName } from "../../modules/names";

/** Ticks (100 ms each) between refreshes of one player: every player is refreshed every 300 ms. */
const SYNC_EVERY_TICKS = 3;
/** Ticks between reading the live layers of the maps with areas. */
const LAYERS_EVERY_TICKS = 10;

const normMap = (map: unknown) => String(map ?? "").replaceAll(".json", "");

function send(wt: any, packets: any[]): void {
  if (!wt || !wt.send || wt.readyState !== 1) return;
  try {
    for (const p of packets) wt.send(p);
  } catch {
    // Connection closing; the next refresh drops the viewer.
  }
}

/** item name (lower case) -> item, for icons and for checking an area's item exists. */
let itemsByName = new Map<string, any>();

async function refreshItems(): Promise<void> {
  const list = ((await assetCache.get("items")) || []) as any[];
  itemsByName = new Map(list.filter((item) => item?.name).map((item) => [String(item.name).toLowerCase(), item]));
}

/** How each area is gathered, by its id. One that is not here spawns nothing, and what stands of it cannot be gathered. */
export const plays = new Map<number, Play>();

const snapshot = (node: GatherNode): GatherNodeSnapshot => ({
  id: node.id, x: node.x, y: node.y, item: node.item,
  icon: getIconUrl(itemsByName.get(node.item.toLowerCase())?.icon ?? null),
  size: spawner.area(node.areaId)?.size ?? DEFAULT_SIZE,
  reach: plays.get(node.areaId)?.activity.reach ?? ORIGINALS.gathering.reach,
});

function viewer(id: string): GatherViewer | null {
  const p = playerCache.get(id);
  const pos = p?.location?.position;
  if (!p || !p.wt || p.wt.readyState !== 1 || !pos) return null;
  if (typeof pos.x !== "number" || typeof pos.y !== "number") return null;
  return {
    id, wt: p.wt, map: normMap(p.location.map), layerId: layerManager.getPlayerLayer(id),
    x: pos.x, y: pos.y,
    radius: p.aoi?.aoiRadius || (AOI_CONFIG as any).DEFAULT_RADIUS || 1000,
  };
}

export const spawner: GatherSpawner = new GatherSpawner((map) => creatures.navGrids.get(map), {
  onSpawn: (node) => sync.onSpawn(node),
  onDespawn: (node) => sync.onDespawn(node),
  playersInBlock: (layerId, x, y) => layerManager.countInBlock(layerId, blockOf(x, y)),
  // Cluster mode: an area in another node's block is that node's to fill.
  spawnsHere,
});

// Cluster mode: nodes another node owns near the border. Shown here; never taken here (spawner.take does not know them).
const remoteNodes = new Map<number, GatherNode>();

/** A mirror of another node's gathering node. False when the id is a node of this one's own; a resend replaces it. */
export function addRemoteGatherNode(node: GatherNode): boolean {
  if (spawner.get(node.id)) return false;
  const known = remoteNodes.has(node.id);
  remoteNodes.set(node.id, node);
  if (!known) sync.onSpawn(node);
  return true;
}

export function removeRemoteGatherNode(id: number): void {
  const node = remoteNodes.get(id);
  if (!node) return;
  remoteNodes.delete(id);
  sync.onDespawn(node);
}

function remoteNodesNear(map: string, layerId: string, x: number, y: number, radius: number, out: GatherNode[]): GatherNode[] {
  const r2 = radius * radius;
  for (const node of remoteNodes.values()) {
    if (node.map !== map || node.layerId !== layerId) continue;
    if ((node.x - x) ** 2 + (node.y - y) ** 2 <= r2) out.push(node);
  }
  return out;
}

export const sync: GatherSync = new GatherSync({
  nodesNear: (map, layerId, x, y, radius) => {
    const near = spawner.nodesNear(map, layerId, x, y, radius);
    return remoteNodes.size ? remoteNodesNear(map, layerId, x, y, radius, near) : near;
  },
  get: (id) => spawner.get(id) ?? remoteNodes.get(id),
  mapsWithNodes: () => {
    if (!remoteNodes.size) return spawner.maps();
    const maps = new Set(spawner.maps());
    for (const node of remoteNodes.values()) maps.add(node.map);
    return [...maps];
  },
  playersOnMap: (map) => mapIndex.getPlayersOnMap(map),
  resolvePlayer: viewer,
  snapshot,
  sendSpawn: (wt, nodes) => send(wt, packetManager.gatherNodeSpawn(nodes)),
  sendDespawn: (wt, ids) => send(wt, packetManager.gatherNodeDespawn(ids)),
});

function gatherer(id: string): Gatherer | null {
  const p = playerCache.get(id);
  const pos = p?.location?.position;
  if (!p || !pos) return null;
  return {
    id, username: p.username, map: normMap(p.location.map), layerId: layerManager.getPlayerLayer(id),
    x: Number(pos.x), y: Number(pos.y), dead: !!(p.isDead || p.isGhost), stunned: spellEffects.isStunned(p),
    casting: !!p.casting, moving: !!p.moving,
    // in combat as the rest of the game counts it (warps, equipment), or held by a creature
    inCombat: !!p.combat || creatures.combat.isInCombatWith(id),
  };
}

export { giveHanded };

// Cluster mode: players of neighbouring nodes gathering this node's nodes (GATHER_REQUEST), while their request runs.
const remoteGatherers = new RemoteGatherers();

export const service = new GatherService({
  spawner, playOf: (areaId) => plays.get(areaId) ?? null,
  ...withRemoteGatherers({ gatherer, hasRoomFor: hasRoomForAll }, remoteGatherers),
});

// Does nothing until startCluster attaches the links: no neighbour calls before then.
linkCalls.handle("GATHER_REQUEST", (request, from) =>
  answerGather(request, from, { service, gatherers: remoteGatherers, ownerOf: mirrorOwner, mirrorOf: (id) => mirrorPlayers.get(String(id)) }));

/** The node that owns a mirrored gathering node. Null for this node's own nodes, and for unknown ids. */
function remoteGatherOwner(nodeId: number): string | null {
  return remoteNodes.has(nodeId) ? ghosts.ownerOf("gather", nodeId) : null;
}

/** A player here as the owner of a node or of a body is sent them, with whether they have room for `gives`. Null when they left. */
export async function remoteSnapshot(playerId: string, gives: readonly Given[]): Promise<RemoteGatherer | null> {
  const here = gatherer(playerId);
  return here ? { ...here, hasRoom: await hasRoomForAll(here.username, gives) } : null;
}

/** Why a player may not: in the words of the activity, or empty when they are told nothing. */
export type Declined = { ok: false; reason: ReasonKey | null; message: string };
/** A try that began: the node, and what will come of it. */
export interface Started { ok: true; node: GatherNode; attempt: Attempt }
export interface Finished {
  ok: true;
  attempt: Attempt;
  /** Null: a hand-over that was written before. */
  written: Written | null;
  /** What the player is told of it. */
  messages: string[];
}

function declined(reason: ReasonKey, attempt?: Attempt, activity: Pick<Activity, "texts" | "verb"> = attempt?.activity ?? ORIGINALS.gathering): Declined {
  return { ok: false, reason, message: reason === REASONS.casting ? "" : fill(activity.texts[reason], attempt ? wordsOf(attempt) : { verb: activity.verb }) };
}

const standing = (nodeId: number) => spawner.get(nodeId) ?? remoteNodes.get(nodeId);
/** A reason another node answered with. */
const reasonOf = (answer: { reason?: unknown }): ReasonKey => (String(answer.reason) in REASONS ? (answer.reason as ReasonKey) : REASONS.failed);

/** Whether a player may start gathering a node, this one's own or a neighbour's: with what will come of it, which nobody is told. */
export async function startGather(playerId: string, nodeId: unknown): Promise<Started | Declined> {
  const node = standing(Number(nodeId)), player = playerCache.get(playerId);
  if (!node || !player) return declined(REASONS.gone, undefined, (await activities()).find((one) => one.builtin === "gathering"));
  const play = plays.get(node.areaId);
  if (!play) return declined(REASONS.failed);
  const { attempt, refused } = await plan(player, play.activity, play.rule);
  const reason = await mayStart(playerId, node, attempt.gives);
  if (reason) return declined(reason, attempt);
  return refused ? { ok: false, reason: null, message: refused } : { ok: true, node, attempt };
}

async function mayStart(playerId: string, node: GatherNode, gives: Given[]): Promise<ReasonKey | null> {
  const owner = remoteGatherOwner(node.id);
  if (!owner) {
    const started = await service.start(playerId, node.id, gives);
    return started.ok ? null : started.reason;
  }
  const sent = await remoteSnapshot(playerId, gives);
  if (!sent) return REASONS.gone;
  const answer = await requestGather(owner, { phase: "start", nodeId: node.id, gatherer: sent, gives });
  if (!answer.ok) return reasonOf(answer);
  return answer.node?.id === node.id ? null : REASONS.gone;
}

/** The casting is done: looks again, and writes what was settled at the start by the rules it was settled by. */
export async function finishGather(playerId: string, { node, attempt }: Pick<Started, "node" | "attempt">): Promise<Finished | Declined> {
  const { gives } = attempt, player = playerCache.get(playerId);
  if (!player) return declined(REASONS.lost, attempt);
  // the rule set or the activity was deleted during the cast
  if (!plays.has(node.areaId)) return declined(REASONS.failed, attempt);
  // before the node is claimed: the profession may have been given up, or the tool put away, during the cast
  const refused = await stillAllowed(player, attempt);
  if (refused) return { ok: false, reason: null, message: refused };

  let written: Written | null = null, why: string | null = null;
  const give = async (grantId?: string): Promise<boolean | "refused"> => {
    const given = await giveHanded(player, attempt, grantId);
    if (given.ok) written = given.written;
    else why = given.refused;
    return given.ok || (given.refused ? "refused" : false);
  };
  const reason = attempt.failed ? await failed(playerId, node, give) : await won(playerId, player.username, node, gives, give);
  if (why) return { ok: false, reason: null, message: why };
  if (reason) return declined(reason, attempt);
  return { ok: true, attempt, written, messages: messagesOf(attempt, written) };
}

/** A try that failed: the node stays, for anyone. */
async function failed(playerId: string, node: GatherNode, give: () => Promise<boolean | "refused">): Promise<ReasonKey | null> {
  const reason = service.rule(gatherer(playerId), standing(node.id), false);
  if (reason) return reason === REASONS.gone ? REASONS.lost : reason;
  try {
    return (await give()) === true ? null : REASONS.failed;
  } catch (error) {
    log.error(`[Gathering] A try of player ${playerId} could not be written: ${error}`);
    return REASONS.failed;
  }
}

async function won(playerId: string, username: string, node: GatherNode, gives: Given[], give: (grantId?: string) => Promise<boolean | "refused">): Promise<ReasonKey | null> {
  const owner = remoteGatherOwner(node.id);
  if (!owner) {
    const outcome = await service.finish(playerId, node.id, gives, async () => (await give()) === true);
    return outcome.ok ? null : outcome.reason;
  }
  const sent = await remoteSnapshot(playerId, gives);
  if (!sent) return REASONS.lost;
  const answer = await requestGather(owner, { phase: "finish", nodeId: node.id, gatherer: sent, gives });
  if (!answer.ok) return reasonOf(answer);
  // The owner has settled the node: what cannot be written now is parked again, or logged by name as lost.
  const received = await receiveGathered(username, owner, node.id, answer, { gives, stillHere: () => sameName(playerCache.get(playerId)?.username, username), give });
  return received.ok ? null : received.reason;
}

function layersNow(): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const map of spawner.maps()) out.set(map, layerManager.getLayersForMap(map).map((layer) => layer.layerId));
  return out;
}

/** The most of an item any rule set gives at once. */
export function noteGiveQuantities(rules: ReadonlyArray<{ gives: ReadonlyArray<{ max?: unknown }> }>): void {
  const most = rules.flatMap((rule) => rule.gives).reduce((m, give) => Math.max(m, Math.floor(Number(give.max) || 0)), 0);
  setQuantitySource("gathering areas", () => most);
}

/** How an area is gathered, or why it cannot be. */
function playOf(area: GatherArea, rules: RuleSet[], known: Activity[]): Play | string {
  const rule = rules.find((one) => one.id === area.rule_id);
  if (!rule) return "has no rule set";
  const activity = known.find((one) => one.id === rule.activity_id);
  if (!activity) return `goes by ${rule.name}, whose activity is gone`;
  if (activity.where !== "world") return `goes by ${rule.name}, and ${activity.name} is not done in the world`;
  const missing = [area.item, ...rule.gives.map((give) => give.item)].find((item) => !itemsByName.has(item.toLowerCase()));
  return missing === undefined ? { activity, rule } : `needs ${missing}, which is not an item`;
}

/** Reads the areas, and the rule sets and activities they go by, again and gives them to the spawner. What can be done on dead creatures goes by the same. */
async function doReload(): Promise<void> {
  await creatures.refreshBodyActivities();
  await refreshItems();
  const areas = await allAreas(), rules = await ruleSets(), known = await activities();
  const reaches = new Map([...plays].map(([id, play]) => [id, play.activity.reach]));
  plays.clear();
  const usable = areas.filter((area) => {
    const play = playOf(area, rules, known);
    if (typeof play !== "string") return plays.set(area.id, play);
    log.warn(`[Gathering] Area ${area.id} on ${area.map} ${play}: it spawns nothing.`);
    return false;
  });
  const maps = [...new Set(usable.map((area) => area.map))];
  await creatures.wantNavGrids(maps);
  for (const map of maps) {
    // objects stand where they were put, whatever the map
    if (!creatures.navGrids.get(map) && usable.some((area) => area.map === map && area.radius > 0)) log.warn(`[Gathering] ${map} has no collision data: its areas spawn nothing.`);
  }
  const now = Date.now();
  spawner.setAreas(usable, now);
  noteGiveQuantities(rules);
  spawner.setLayers(layersNow(), now);
  // Nodes that stay are sent again when they are reached from further or nearer than before.
  const moved = new Set(usable.filter((area) => reaches.has(area.id) && reaches.get(area.id) !== plays.get(area.id)!.activity.reach).map((area) => area.map));
  for (const map of moved) for (const id of mapIndex.getPlayersOnMap(map)) sync.resync(id);
}

let reloading: Promise<void> = Promise.resolve();

/** Reads the areas again (start, and every editor change). Reloads run one after another, never overlapping. */
export function reloadAreas(): Promise<void> {
  const run = reloading.then(doReload, doReload);
  reloading = run.catch(() => {});
  return run;
}

/** The client cleared its nodes (LOAD_MAP): send those around the player again. */
export function resyncPlayer(playerId: string): void {
  sync.resync(playerId);
}

let initialized = false;

export async function init(): Promise<void> {
  if (initialized) return;
  initialized = true;
  await reloadAreas();

  let tick = 0;
  listener.on(Events.FIXED_UPDATE, () => {
    try {
      const now = Date.now();
      tick++;
      if (tick % LAYERS_EVERY_TICKS === 0) spawner.setLayers(layersNow(), now);
      spawner.tick(now);
      // the nodes that spawned this tick (and since: editor saves, restores), one packet per player
      sync.flush();
      sync.refresh(tick % SYNC_EVERY_TICKS, SYNC_EVERY_TICKS);
    } catch (error) {
      log.error(`[Gathering] Tick failed: ${error}`);
    }
  });
  listener.on(Events.SERVER_TICK, () => {
    refreshItems().catch(() => {});
  });
  const leave = (payload: any) => {
    const id = payload?.player?.id;
    if (id) sync.forget(id);
  };
  listener.on(Events.PLAYER_LOGOUT, leave);
  listener.on(Events.PLAYER_DISCONNECT, leave);
  log.success(`Gathering started: ${spawner.maps().length} map(s) with areas`);
}

// ------------------------------------------------------------------ editor

/** Where the nodes of an area would stand at once, or null when its map has no collision data. An object stands where it was put. */
export async function previewArea(map: string, area: Pick<GatherArea, "x" | "y" | "radius" | "max_nodes">): Promise<Array<{ x: number; y: number }> | null> {
  if (area.radius === 0) return [{ x: area.x, y: area.y }];
  if (!creatures.navGrids.get(map)) await creatures.wantNavGrids([map]);
  const grid = creatures.navGrids.get(map);
  return grid ? previewSpots(grid, area, area.max_nodes, Math.random).map(({ x, y }) => ({ x, y })) : null;
}

/** An activity, a rule set or an area was saved or deleted here: carried out here, and told to the region. */
export async function areasChanged(by: string): Promise<void> {
  await areasChangedHere();
  void tellPeers("gathering-areas", { by });
}

async function areasChangedHere(): Promise<void> {
  try {
    await reloadAreas();
  } catch (error) {
    log.error(`[Gathering] Reloading the areas after an editor change failed: ${error}`);
  }
}

onPeerNews("gathering-areas", async () => {
  await Promise.all([forgetActivities(), forgetAreas()]);
  await areasChangedHere();
});

export default { init, reloadAreas, resyncPlayer, service, startGather, finishGather, remoteSnapshot, spawner, sync, areasChanged };
