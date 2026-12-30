import * as classEditor from "../../systems/classeditor";
import { sendSpellBook as sendBook, teach } from "../../systems/classes";
import { sendTalents, settleTalentSpells } from "../../systems/talentchoice";
import { buildOf, talentRules } from "../../systems/talents";
import subclasses from "../../systems/subclasses";
import { sendSubclass, subclassFor } from "../../systems/subclasschoice";
import * as dungeonEditor from "../../systems/dungeoneditor";
import { handleBattlegroundEditorPacket } from "../../systems/battlegroundeditor";
import * as portalEditor from "../../systems/portaleditor";
import * as stoneEditor from "../../systems/stoneeditor";
import { forgetPortalsOn, forgetStonesOn } from "../dungeons";
import { waysChanged } from "../../systems/mapways";
import { cleanChests, cleanPortals, mapObjectOptionsFor, type SummoningStoneObject } from "../../systems/mapobjects";
import type { DungeonPortalObject, MapChestObject } from "../../systems/dungeons/types";
import { dungeonDefs } from "../../systems/dungeons/definitions";
import * as controlPanel from "../../systems/controlpanel";
import * as cutsceneEditor from "../../systems/cutscenes";
import * as cutscenePlayer from "../../systems/cutsceneplayer";
import * as itemEditor from "../../systems/itemeditor";
import * as lootEditor from "../../systems/looteditor";
import * as mailboxEditor from "../../systems/mailboxeditor";
import * as worldMapEditor from "../../systems/worldmapeditor";
import * as professionEditor from "../../systems/professioneditor";
import { forgetRecipes, forgetStations } from "../../systems/crafting";
import { dropAllRows } from "../../services/datacache";
import { forgetProfessions } from "../../systems/professions";
import { forgetStationKinds } from "../../systems/stationkinds";
import * as mountEditor from "../../systems/mounteditor";
import * as gameSettingsEditor from "../../systems/gamesettingseditor";
import { listSpriteSheets } from "../../systems/creatures/editor";
import * as playerEditor from "../../systems/playereditor";
import * as questEditor from "../../systems/quests/editor";
import * as spellEditor from "../../systems/spelleditor";
import * as weatherEditor from "../../systems/weathereditor";
import { clusterMapAdded } from "../../cluster/index";
import { onPeerNews, tellPeers } from "../../cluster/peernews";
import achievements from "../../systems/achievements";
import assetCache from "../../services/assetCache";
import creatures from "../../systems/creatures";
import * as tiles from "../../systems/activities/tiles";
import { saveTileMarks, tileEditorData } from "../../systems/editors/tilerecords";
import footprints from "../../systems/footprints";
import tileWaves from "../../systems/tilewaves";
import tileSnow from "../../systems/tilesnow";
import tileReflect from "../../systems/tilereflect";
import { forgetActivities } from "../../systems/activities/store";
import gathering from "../../systems/gathering";
import { forgetAreas } from "../../systems/gathering/areas";
import log from "../../modules/logger";
import { clientSettings, onSettingsChanged, readAgain } from "../../systems/gamesettings/store";
import lootTable from "../../systems/lootTable";
import npcSystem from "../../systems/npcs";
import { hasLook, loadLooks, particlesOfLooks, renameInLooks } from "../../systems/classlooks";
import { broadcastEffectsUpdate } from "../../systems/spelleffects";
import particles, { renameInList } from "../../systems/particles";
import permissions from "../../systems/permissions";
import player, { clearMapCache } from "../../systems/player.ts";
import playerCache from "../../services/playermanager.ts";
import { addCreatedMap, adoptCreatedMap } from "../../modules/assetloader";
import { getWorldMap, refreshWorldMap } from "../../modules/worldmaps";
import { startMapSave } from "../../modules/mapsaves";
import { MAP_NAME_RE, mayCreateMaps, readCreateMap, requestCreateMap } from "../../systems/mapcreate";
import { mayEditTileSounds, readTileSoundChanges, saveTileSounds } from "../../systems/tilesounds";
import { packetManager } from "../packet_manager";
import { respawnMapChests } from "../../systems/placedchestsglue";
import { saveMapChunks, saveMapProperties, applyChunksWithRebase, reloadMap, syncMapFromAssetServer } from "../../modules/assetloader";
import { serverFetch } from "../../modules/https_servers.ts";
import { activeEditorsByMap, despawnBatchQueue, editorEditHistory, filterPlayersByMap, professionEditorWorld, mailboxEditorWorld, worldMapEditorWorld, sendWorldMap, mapPropertiesCache, maps, placePlayer, runForControlPanel, sendCraftStations, sendMailboxes, sendPacket, spawnBatchQueue, spiritHealerFor, spiritHealerSprite, subclassChanged, transitionPlayerToMap, resendMapMarkers } from "../receiver";
import type { PacketContext } from "./context";
import { COPY_EDITOR_NOTICE, editorRefusedInCopy } from "../../systems/dungeons/rules";
import { applyZones, sizeAfterSave, zonesForSave, type MapZone } from "../../modules/zones";
import { cancelDuel } from "../../systems/duels";

// Packet handlers moved from receiver.ts's packetReceiver switch (phase 6, Task 1). The case bodies are unchanged.

/** A save in the map editor's Sounds, Footprints, Wave, Snow, Reflect or Activities tab: what every player online is sent. */
export type TileDataChange =
  | { kind: "sounds"; tilesets: Record<string, any> }
  | { kind: "footprints"; tilesets: Record<string, any> }
  | { kind: "waves"; tilesets: Record<string, any> }
  | { kind: "snow"; tilesets: Record<string, any>; footstep?: string }
  | { kind: "reflect"; tilesets: Record<string, any> }
  | { kind: "activities" };

/** Sends the tiles as they are now to every player online on this node. The marks of activities are read again first: what a click does is worked out from them here. */
async function tileDataHere(change: TileDataChange): Promise<void> {
  let packet: any;
  if (change.kind === "sounds") packet = packetManager.tileSounds({ tilesets: change.tilesets });
  else if (change.kind === "footprints") packet = packetManager.tileFootprints({ tilesets: change.tilesets });
  else if (change.kind === "waves") packet = packetManager.tileWaves({ tilesets: change.tilesets });
  else if (change.kind === "snow") packet = packetManager.tileSnow({ tilesets: change.tilesets, footstep: change.footstep ?? "" });
  else if (change.kind === "reflect") packet = packetManager.tileReflect({ tilesets: change.tilesets });
  else {
    await tiles.forgetMarks();
    packet = packetManager.activityTiles(await tiles.publicTiles());
  }
  for (const online of Object.values(playerCache.list()) as any[]) {
    if (online?.wt) sendPacket(online.wt, packet);
  }
}

/** Every player online in the region is sent the tiles: here, and in a cluster on the region's other nodes. */
async function tileDataChanged(change: TileDataChange): Promise<void> {
  await tileDataHere(change);
  void tellPeers("tile-data", change);
}

/** Sends a saved particle to every player online on this node whose connection is open. */
function particleSavedHere(particle: Particle): void {
  const updatePacket = packetManager.particleUpdated(particle);
  for (const player of Object.values(playerCache.list()) as any[]) {
    if (player?.wt && player.wt.readyState === 1) sendPacket(player.wt, updatePacket); // readyState 1 = OPEN
  }
}

/** The particle NPCs of the maps held here that name `from` are made to name `to`. Returns how many there were. */
function particleRenamedHere(from: string, to: string): number {
  let mapRefs = 0;
  for (const n of npcSystem.getMapNpcs()) {
    if (typeof n.particles === "string" && (n.particles as string).split(",").some((x) => x.trim() === from)) {
      (n as any).particles = renameInList(n.particles as string, from, to);
      mapRefs++;
    }
  }
  return mapRefs;
}

/** Shows a particle test to the players of `map` on this node. */
function testParticleHere(map: string, event: Record<string, unknown>): void {
  const packet = packetManager.custom({ type: "TEST_PARTICLE_EVENT", data: event });
  for (const player of filterPlayersByMap(map)) {
    if (player?.wt) sendPacket(player.wt, packet);
  }
}

/** Cluster mode: a particle saved or renamed in the particle editor on another node of the region. The list is shared. */
onPeerNews("particle", (news) => {
  const saved = news?.saved;
  if (saved && typeof saved === "object" && typeof saved.name === "string" && saved.name) {
    void looksChangedHere();
    return particleSavedHere(saved);
  }
  const from = news?.renamed?.from, to = news?.renamed?.to;
  if (typeof from === "string" && typeof to === "string" && from && to) particleRenamedHere(from, to);
});

/** Cluster mode: a particle tested by an admin on another node of the region. */
onPeerNews("test-particle", (news) => {
  const map = news?.map, event = news?.event;
  if (typeof map === "string" && map && event && typeof event === "object") testParticleHere(map, event);
});

/** Cluster mode: tiles saved in the map editor on another node of the region. */
onPeerNews("tile-data", (news) => {
  const kind = news?.kind;
  if (kind === "activities") return tileDataHere({ kind });
  const tilesets = news?.tilesets;
  if (kind === "snow" && tilesets && typeof tilesets === "object" && !Array.isArray(tilesets)) {
    return tileDataHere({ kind, tilesets, footstep: typeof news?.footstep === "string" ? news.footstep : "" });
  }
  if ((kind === "sounds" || kind === "footprints" || kind === "waves" || kind === "snow" || kind === "reflect") && tilesets && typeof tilesets === "object" && !Array.isArray(tilesets)) {
    return tileDataHere({ kind, tilesets });
  }
});

const editorNudges = {
  creature: {
    packet: (by: string) => packetManager.creatureEditorUpdated({ by }),
    mayHaveOpen: () => {
      const open = new Set(creatures.editorViewerIds());
      return (other: any) => open.has(other.id);
    },
  },
  item: { packet: (by: string) => packetManager.itemEditorUpdated({ by }), mayHaveOpen: () => (other: any) => itemEditor.canUseEditor(other) },
  mount: { packet: (by: string) => packetManager.mountEditorUpdated({ by }), mayHaveOpen: () => (other: any) => mountEditor.canUseEditor(other) },
  gamesettings: { packet: (by: string) => packetManager.gameSettingsEditorUpdated({ by }), mayHaveOpen: () => (other: any) => gameSettingsEditor.canUseEditor(other) },
  cutscene: { packet: (by: string) => packetManager.cutsceneEditorUpdated({ by }), mayHaveOpen: () => (other: any) => cutsceneEditor.canUseEditor(other) },
  spell: { packet: (by: string) => packetManager.spellEditorUpdated({ by }), mayHaveOpen: () => (other: any) => spellEditor.mayHaveEditorOpen(other) },
  weather: { packet: (by: string) => packetManager.weatherEditorUpdated({ by }), mayHaveOpen: () => (other: any) => weatherEditor.mayHaveEditorOpen(other) },
  class: { packet: (by: string) => packetManager.classEditorUpdated({ by }), mayHaveOpen: () => (other: any) => classEditor.mayHaveEditorOpen(other) },
  dungeon: { packet: (by: string) => packetManager.dungeonEditorUpdated({ by }), mayHaveOpen: () => (other: any) => dungeonEditor.mayHaveEditorOpen(other) },
  quest: { packet: (by: string) => packetManager.questEditorUpdated({ by }), mayHaveOpen: () => (other: any) => other.wt.readyState === 1 && questEditor.canUseEditor(other) },
};
export type EditorKind = keyof typeof editorNudges;

/** A game setting loaded, saved here or saved on another node: every player here gets the live values the client mirrors. */
let spiritHealerLook = "";
onSettingsChanged(() => {
  const settings = packetManager.gameSettings(clientSettings());
  // The Spirit Healer's look changed: every ghost here sees its own healer in the new one at once.
  const look = JSON.stringify(spiritHealerSprite());
  const restyled = look !== spiritHealerLook;
  spiritHealerLook = look;
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt) continue;
    sendPacket(other.wt, settings);
    if (restyled && other.isGhost) {
      const healer = spiritHealerFor(other);
      if (healer) sendPacket(other.wt, packetManager.spiritHealer(healer));
    }
  }
});

/** Tells this node's open editors of the kind, but the saver's (`exceptId`), that `by` saved. */
function editorsUpdatedHere(kind: EditorKind, by: string, exceptId?: string): void {
  const nudge = editorNudges[kind];
  const updated = nudge.packet(by);
  const mayHaveOpen = nudge.mayHaveOpen();
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt || other.id === exceptId) continue;
    if (mayHaveOpen(other)) sendPacket(other.wt, updated);
  }
}

/** A save in an editor: its other open copies in the region are told. */
function editorsUpdated(kind: EditorKind, admin: any): void {
  editorsUpdatedHere(kind, admin.username, admin.id);
  void tellPeers("editor-updated", { kind, by: admin.username });
}

/** What looks are made of has changed: everyone who had one, or has one now, is shown as they are. */
async function looksChangedHere(): Promise<void> {
  const local = (Object.values(playerCache.list()) as any[]).filter((p) => p?.wt && !p.remote);
  const had = new Set(local.filter(hasLook));
  await loadLooks();
  const particles = packetManager.spellParticles(particlesOfLooks());
  for (const p of local) sendPacket(p.wt, particles);
  for (const p of local) if (had.has(p) || hasLook(p)) broadcastEffectsUpdate(p);
}

/** A class or subclass was saved or deleted: every player here sees their subclass window as it is now, and one without a subclass has the default of the class. */
async function subclassesChangedHere(): Promise<void> {
  await subclasses.list();
  // (a tree may have changed under everyone)
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt || other.characterClass == null) continue;
    if (!subclasses.held(other)) {
      other.subclassId = await subclassFor(other.username, other.characterClass);
      if (other.subclassId !== null) await subclassChanged(other);
    }
    const level = Number(other.stats?.level) || 1;
    const talents = await buildOf(other.username, subclasses.held(other), level);
    const had = talentRules(other);
    other.talents = talents;
    const { learned, forgot } = await settleTalentSpells(other.username, other.characterClass, level, other.subclassId);
    if (JSON.stringify(had) !== JSON.stringify(talentRules(other))) await subclassChanged(other);
    if (learned.length) await teach(other, learned);
    else if (forgot || had.length || talentRules(other).length) await sendBook(other);
    await sendSubclass(other);
    await sendTalents(other);
  }
  await looksChangedHere();
}

/** Cluster mode: a save in an editor on another node of the region. */
onPeerNews("editor-updated", async (news) => {
  const kind = news?.kind;
  if (typeof kind !== "string" || !Object.hasOwn(editorNudges, kind)) return;
  // The open game settings editors ask for the list at once: read the saved settings first, so they get the new
  // values even if the cache's change news has not arrived yet (the later reload it brings is harmless).
  if (kind === "gamesettings") await readAgain();
  if (kind === "class") await subclassesChangedHere();
  editorsUpdatedHere(kind as EditorKind, typeof news?.by === "string" ? news.by : "");
});

/** A dungeon saved or deleted: every player here draws its portals again, from previews asked for anew. */
function dungeonPortalsChangedHere(): void {
  const changed = packetManager.dungeonPortalsChanged();
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (other?.wt) sendPacket(other.wt, changed);
  }
}

/** Cluster mode: a dungeon saved or deleted on another node. */
onPeerNews("dungeon-portals", () => dungeonPortalsChangedHere());

/** The mailboxes of a map changed: its players here see them where they now stand, and the open editors but the saver's are told. */
async function mailboxesChangedHere(map: string, by: string, exceptId?: string): Promise<void> {
  const updated = packetManager.mailboxEditorUpdated({ by });
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt) continue;
    if (String(other.location?.map ?? "").replaceAll(".json", "") === map) await sendMailboxes(other.wt, map);
    if (other.id !== exceptId && mailboxEditor.mayHaveEditorOpen(other)) sendPacket(other.wt, updated);
  }
}

/** Cluster mode: the mailboxes of a map saved on another node. A map can be split between nodes; each shows its own players. */
onPeerNews("mailboxes", (news) => {
  const map = news?.map;
  if (typeof map !== "string" || !map) return;
  return mailboxesChangedHere(map, typeof news?.by === "string" ? news.by : "");
});

/** The world map of a map changed: its players here are sent it again, and the open editors but the saver's are told. */
async function worldMapChangedHere(map: string, by: string, exceptId?: string): Promise<void> {
  const updated = packetManager.worldMapEditorUpdated({ by });
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt) continue;
    if (String(other.location?.map ?? "").replaceAll(".json", "") === map) await sendWorldMap(other.wt, map);
    if (other.id !== exceptId && worldMapEditor.mayHaveEditorOpen(other)) sendPacket(other.wt, updated);
  }
}

/** Cluster mode: a world map saved on another node: its picture is asked for anew. */
onPeerNews("world-map", (news) => {
  const map = news?.map;
  if (typeof map !== "string" || !map) return;
  worldMapEditor.forgetPictures();
  return worldMapChangedHere(map, typeof news?.by === "string" ? news.by : "");
});

/** The crafting stations of maps changed (or, with no maps, only records): their players here see the stations where they now stand, and the open profession editors but the saver's are told. */
async function craftStationsChangedHere(maps: string[], by: string, exceptId?: string): Promise<void> {
  const updated = packetManager.professionEditorUpdated({ by });
  for (const other of Object.values(playerCache.list()) as any[]) {
    if (!other?.wt) continue;
    const map = String(other.location?.map ?? "").replaceAll(".json", "");
    if (maps.includes(map)) await sendCraftStations(other.wt, map);
    if (other.id !== exceptId && professionEditor.mayHaveEditorOpen(other)) sendPacket(other.wt, updated);
  }
}

/** Cluster mode: something of the profession editor saved on another node. Each node reads it all again and shows its own players. */
onPeerNews("crafting", async (news) => {
  await forgetRecipes();
  await forgetStations();
  await forgetProfessions();
  await forgetStationKinds();
  await Promise.all([forgetActivities(), forgetAreas()]);
  if (news?.skillsGone === true) await dropAllRows("character_professions");
  const maps = (Array.isArray(news?.maps) ? news.maps : []).filter((map: unknown): map is string => typeof map === "string");
  return craftStationsChangedHere(maps, typeof news?.by === "string" ? news.by : "");
});

type ChunkAt = { chunkX: number; chunkY: number };

async function zonesSavedHere(mapName: string, zones: MapZone[]): Promise<void> {
  const file = `${mapName.replace(".json", "")}.json`;
  const world = getWorldMap(mapName);
  if (world) applyZones(world.map.data as any, zones);
  const cached = ((await assetCache.get("maps")) as any[] | null)?.find((m: any) => m.name === file);
  if (cached?.data && cached !== world?.map) applyZones(cached.data, zones);
  const update = packetManager.mapZones({ mapName: file, zones });
  for (const p of filterPlayersByMap(mapName)) sendPacket(p.wt, update);
}

/** Who may save a map; the object pickers of the map editor ask the same. */
async function canSaveMaps(username: string): Promise<boolean> {
  const perms = String((await permissions.get(username)) ?? "").split(",");
  return perms.includes("server.admin") || perms.includes("server.*");
}

/** The chests and dungeon portals of a SAVE_MAP, checked; a list that is not sent stays undefined. */
function cleanMapObjects(save: { chests?: unknown; dungeonPortals?: unknown }): { chests?: MapChestObject[]; dungeonPortals?: DungeonPortalObject[] } | { error: string } {
  let chests: MapChestObject[] | undefined, dungeonPortals: DungeonPortalObject[] | undefined;
  if (save.chests !== undefined) {
    const clean = cleanChests(save.chests);
    if ("error" in clean) return { error: `Cannot save chests: ${clean.error}` };
    chests = clean.chests;
  }
  if (save.dungeonPortals !== undefined) {
    const clean = cleanPortals(save.dungeonPortals);
    if ("error" in clean) return { error: `Cannot save dungeon portals: ${clean.error}` };
    dungeonPortals = clean.portals;
  }
  return { chests, dungeonPortals };
}

type WorldSave = { world: string; mapName: string; changed: ChunkAt[]; graveyards?: any[]; warps?: any[]; zones?: MapZone[]; chests?: any[]; dungeonPortals?: any[]; summoningStones?: any[] };

async function worldSavedHere(save: WorldSave, exceptId?: unknown): Promise<void> {
  const world = getWorldMap(save.world);
  if (!world) return;
  const { changed, graveyards, warps, zones, chests, dungeonPortals, summoningStones } = save;
  editorEditHistory.delete(save.mapName);
  if (graveyards || warps || chests || dungeonPortals || summoningStones) {
    if (world.properties) {
      if (graveyards) world.properties.graveyards = graveyards;
      if (warps) world.properties.warps = warps;
      if (chests) world.properties.chests = chests;
      if (dungeonPortals) world.properties.dungeonPortals = dungeonPortals;
      if (summoningStones) world.properties.summoningStones = summoningStones;
    }
    // movement reads the warps from its own cache, and the ways into dungeons and buildings are worked out from them
    clearMapCache(save.world);
    waysChanged();
  }
  if (changed.length > 0) tiles.forgetMap(save.world);
  if (changed.length > 0 || graveyards || warps || zones || chests || dungeonPortals || summoningStones) await refreshWorldMap(save.world);
  if (chests) respawnMapChests(`${save.world.replace(".json", "")}.json`, chests);
  if (dungeonPortals) portalsChangedHere(save.world, dungeonPortals);
  if (summoningStones) stonesChangedHere(save.world, summoningStones);
  if (zones) await zonesSavedHere(save.world, zones);
  if (changed.length === 0) return;
  const update = packetManager.updateChunks({ chunks: changed });
  for (const other of filterPlayersByMap(save.world)) if (other.id !== exceptId) sendPacket(other.wt, update);
}

async function startSaveHere(name: string): Promise<{ tell: (news: string, data: unknown) => void; end: (saved: boolean) => void }> {
  const map = name.replace(/\.json$/, "");
  const end = startMapSave(map);
  await tellPeers("map-saving", { map });
  let told = false;
  return {
    tell(news, data) {
      told = true;
      void tellPeers(news, data);
    },
    end(saved) {
      end(saved);
      if (!told) void tellPeers("map-not-saved", { map });
    },
  };
}

const savesElsewhere = new Map<string, Array<{ end: (saved: boolean) => void; timer: ReturnType<typeof setTimeout> }>>();
const SAVE_ELSEWHERE_MS = 60_000;
const saveKey = (from: unknown, map: string) => `${String(from)} ${map.replace(/\.json$/, "")}`;

/** Ends the oldest save of the map under way on that node, with whether it saved. */
function endSaveElsewhere(from: unknown, map: string, saved: boolean): void {
  const key = saveKey(from, map);
  const list = savesElsewhere.get(key);
  const save = list?.shift();
  if (!save) return;
  if (list!.length === 0) savesElsewhere.delete(key);
  clearTimeout(save.timer);
  save.end(saved);
}

/** Cluster mode: a map editor save under way on another node, told of before it writes anything. */
onPeerNews("map-saving", (news, from) => {
  const map = news?.map;
  if (typeof map !== "string" || !map) return;
  const end = startMapSave(map);
  // the saves of one node all wait as long: the first to time out is the oldest still under way
  const timer = setTimeout(() => endSaveElsewhere(from, map, false), SAVE_ELSEWHERE_MS);
  (timer as any).unref?.();
  const key = saveKey(from, map);
  savesElsewhere.set(key, [...(savesElsewhere.get(key) ?? []), { end, timer }]);
});

/** Cluster mode: a map editor save on another node that ended without saving anything for the region to take in. */
onPeerNews("map-not-saved", (news, from) => {
  const map = news?.map;
  if (typeof map !== "string" || !map) return;
  endSaveElsewhere(from, map, false);
});

/** Cluster mode: a world saved in the map editor on another node. A map can be split between nodes; each shows its own players. */
onPeerNews("world-saved", async (news, from) => {
  const world = news?.world;
  if (typeof world !== "string" || !world || !Array.isArray(news?.changed)) return;
  const listed = (value: unknown) => (Array.isArray(value) && value.length > 0 ? value : undefined);
  // an empty zone list is a save too: it removes every zone
  const zones = Array.isArray(news?.zones) ? news.zones as MapZone[] : undefined;
  let saved = false;
  try {
    await worldSavedHere({ world, mapName: typeof news?.mapName === "string" ? news.mapName : world, changed: news.changed, graveyards: listed(news.graveyards), warps: listed(news.warps), zones, chests: Array.isArray(news?.chests) ? news.chests : undefined, dungeonPortals: Array.isArray(news?.dungeonPortals) ? news.dungeonPortals : undefined, summoningStones: Array.isArray(news?.summoningStones) ? news.summoningStones : undefined });
    saved = true;
  } finally {
    endSaveElsewhere(from, world, saved);
  }
});

/** A plain map saved in the map editor, as its players are shown it: the move of its origin in px when it grew left or up, its size in tiles, and the saved chunks. */
type MapSaveView = { shiftX: number; shiftY: number; width: number; height: number; chunks: ChunkAt[] };

function showMapSaveHere(map: string, view: MapSaveView, exceptId?: unknown): void {
  const onMap = filterPlayersByMap(map);
  const { shiftX, shiftY, width, height } = view;
  if (shiftX > 0 || shiftY > 0) {
    for (const p of onMap) {
      if (!p.location?.position) continue;
      p.location.position.x = (Number(p.location.position.x) || 0) + shiftX;
      p.location.position.y = (Number(p.location.position.y) || 0) + shiftY;
      playerCache.set(p.id, p);
    }
    const rebase = packetManager.mapRebase({ shiftX, shiftY, width, height });
    for (const p of onMap) sendPacket(p.wt, rebase);
    return;
  }
  const bounds = packetManager.mapRebase({ shiftX: 0, shiftY: 0, width, height });
  for (const p of onMap) sendPacket(p.wt, bounds);
  const update = packetManager.updateChunks({ chunks: view.chunks });
  for (const p of onMap) if (p.id !== exceptId) sendPacket(p.wt, update);
}

async function mapSavedElsewhere(mapName: string, view: MapSaveView, zones?: MapZone[]): Promise<void> {
  await syncMapFromAssetServer(mapName);
  await reloadMap(mapName);
  // A map with no chests has them all removed; one missing from the properties says nothing of its chests
  const props = mapPropertiesCache.find((m: any) => m.name === `${mapName.replace(".json", "")}.json`);
  if (props) respawnMapChests(`${mapName.replace(".json", "")}.json`, props.chests ?? []);
  clearMapCache(mapName);
  editorEditHistory.delete(mapName);
  showMapSaveHere(mapName, view);
  if (zones) await zonesSavedHere(mapName, zones);
}

/** A map's portals changed: the cached lists are dropped and the map's players here draw the new ones. */
function portalsChangedHere(map: string, portals: unknown[]): void {
  forgetPortalsOn();
  const file = `${map.replace(/\.json$/, "")}.json`;
  const update = packetManager.mapPortals({ mapName: file, portals });
  for (const p of filterPlayersByMap(file)) sendPacket(p.wt, update);
  // Their maps mark the dungeons where the portals now stand.
  void resendMapMarkers();
}

/** A map's summoning stones changed: the cached lists are dropped and the map's players here draw the new ones. */
function stonesChangedHere(map: string, stones: unknown[]): void {
  forgetStonesOn();
  const file = `${map.replace(/\.json$/, "")}.json`;
  const update = packetManager.mapSummoningStones({ mapName: file, stones });
  for (const p of filterPlayersByMap(file)) sendPacket(p.wt, update);
}

/**
 * One map's portals saved from the portal editor or an instance editor link: written as SAVE_MAP writes them (the asset
 * server, the shared map properties, and the world or the map file here), then taken in by every node of the region.
 */
async function writeMapPortals(map: string, portals: DungeonPortalObject[], by: string): Promise<void> {
  const name = map.replace(/\.json$/, "");
  const file = `${name}.json`;
  const saving = await startSaveHere(name);
  let saved = false;
  try {
    const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8081";
    const world = getWorldMap(name);
    const response = await serverFetch(`${assetServerUrl}/save-map-properties`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mapName: world ? name : file, dungeonPortals: portals,
        serverId: process.env.SERVER_ID || "game-server", authKey: process.env.ASSET_SERVER_AUTH_KEY || process.env.GATEWAY_AUTH_KEY,
      }),
    });
    const result = await response.json().catch(() => ({ error: response.statusText })) as any;
    if (!response.ok || result?.success === false) throw new Error(result?.error || `the asset server answered ${response.status}`);
    const propsList = await assetCache.get("mapProperties");
    const props = propsList?.find((m: any) => m.name === file);
    if (props) props.dungeonPortals = portals;
    if (propsList) await assetCache.add("mapProperties", propsList);
    if (world) {
      const save: WorldSave = { world: name, mapName: name, changed: [], dungeonPortals: portals };
      saving.tell("world-saved", save);
      await worldSavedHere(save);
    } else {
      const cachedMaps = (await assetCache.get("maps")) as MapData[] | null;
      const held = cachedMaps?.find((m: any) => m.name === file);
      if (held?.data) (held.data as any).dungeonPortals = portals;
      await saveMapProperties(file, undefined, undefined, undefined, undefined, portals);
      await reloadMap(file);
      if (props) props.dungeonPortals = portals;
      saving.tell("map-portals", { mapName: file });
      portalsChangedHere(file, portals);
    }
    saved = true;
    log.info(`Portals of ${name} saved by ${by}: ${portals.length}`);
  } finally {
    saving.end(saved);
  }
}
portalEditor.setPortalWriter(writeMapPortals);

/** One map's summoning stones saved from the stone editor: written as writeMapPortals writes portals. */
async function writeMapStones(map: string, stones: SummoningStoneObject[], by: string): Promise<void> {
  const name = map.replace(/\.json$/, "");
  const file = `${name}.json`;
  const saving = await startSaveHere(name);
  let saved = false;
  try {
    const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8081";
    const world = getWorldMap(name);
    const response = await serverFetch(`${assetServerUrl}/save-map-properties`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mapName: world ? name : file, summoningStones: stones,
        serverId: process.env.SERVER_ID || "game-server", authKey: process.env.ASSET_SERVER_AUTH_KEY || process.env.GATEWAY_AUTH_KEY,
      }),
    });
    const result = await response.json().catch(() => ({ error: response.statusText })) as any;
    if (!response.ok || result?.success === false) throw new Error(result?.error || `the asset server answered ${response.status}`);
    const propsList = await assetCache.get("mapProperties");
    const props = propsList?.find((m: any) => m.name === file);
    if (props) props.summoningStones = stones;
    if (propsList) await assetCache.add("mapProperties", propsList);
    forgetStonesOn();
    if (world) {
      const save: WorldSave = { world: name, mapName: name, changed: [], summoningStones: stones };
      saving.tell("world-saved", save);
      await worldSavedHere(save);
    } else {
      const cachedMaps = (await assetCache.get("maps")) as MapData[] | null;
      const held = cachedMaps?.find((m: any) => m.name === file);
      if (held?.data) (held.data as any).summoningStones = stones;
      await saveMapProperties(file, undefined, undefined, undefined, undefined, undefined, stones);
      await reloadMap(file);
      if (props) props.summoningStones = stones;
      saving.tell("map-stones", { mapName: file });
      stonesChangedHere(file, stones);
    }
    saved = true;
    log.info(`Summoning stones of ${name} saved by ${by}: ${stones.length}`);
  } finally {
    saving.end(saved);
  }
}
stoneEditor.setStoneWriter(writeMapStones);

/** Cluster mode: a map's summoning stones saved on another node (a world's come with world-saved). */
onPeerNews("map-stones", async (news, from) => {
  const mapName = news?.mapName;
  if (typeof mapName !== "string" || !mapName) return;
  let saved = false;
  try {
    await syncMapFromAssetServer(mapName);
    await reloadMap(mapName);
    const props = mapPropertiesCache.find((m: any) => m.name === mapName);
    stonesChangedHere(mapName, Array.isArray(props?.summoningStones) ? props.summoningStones : []);
    saved = true;
  } finally {
    endSaveElsewhere(from, mapName, saved);
  }
});

/** Cluster mode: a map's portals saved on another node (a world's come with world-saved). */
onPeerNews("map-portals", async (news, from) => {
  const mapName = news?.mapName;
  if (typeof mapName !== "string" || !mapName) return;
  let saved = false;
  try {
    await syncMapFromAssetServer(mapName);
    await reloadMap(mapName);
    const props = mapPropertiesCache.find((m: any) => m.name === mapName);
    portalsChangedHere(mapName, Array.isArray(props?.dungeonPortals) ? props.dungeonPortals : []);
    saved = true;
  } finally {
    endSaveElsewhere(from, mapName, saved);
  }
});

async function mapJoinsCluster(name: string): Promise<void> {
  const props = mapPropertiesCache.find((m: any) => m.name === `${name}.json`);
  if (!props) return;
  await clusterMapAdded(name, props.width * props.tileWidth, props.height * props.tileHeight);
}

/** Cluster mode: a map made in the map editor on another node is taken in here too, and joins the cluster here. */
onPeerNews("map-created", async (news) => {
  const name = news?.name;
  const kind = news?.kind === "world" ? "world" : news?.kind === "map" ? "map" : null;
  if (typeof name !== "string" || !MAP_NAME_RE.test(name) || !kind) return;
  if (!(maps as any[]).some((m: any) => m.name === `${name}.json`)) await adoptCreatedMap(name, kind);
  await mapJoinsCluster(name);
});

onPeerNews("map-saved", async (news, from) => {
  const mapName = news?.mapName;
  const view = news?.view;
  if (typeof mapName !== "string" || !mapName || !view || typeof view !== "object" || !Array.isArray(view.chunks)) return;
  const zones = Array.isArray(news?.zones) ? news.zones as MapZone[] : undefined;
  let saved = false;
  try {
    await mapSavedElsewhere(mapName, { shiftX: Number(view.shiftX) || 0, shiftY: Number(view.shiftY) || 0, width: view.width, height: view.height, chunks: view.chunks }, zones);
    saved = true;
  } finally {
    endSaveElsewhere(from, mapName, saved);
  }
});

/** Live tile edits, relayed to the admins editing the map on this node but their sender (`exceptId`). */
function tileEditsHere(map: string, relay: { senderId: unknown; mapName: unknown; edits: unknown[] }, exceptId?: unknown): void {
  const targets = filterPlayersByMap(map).filter((p) => p.isAdmin && p.id !== exceptId && p.wt?.readyState === 1);
  if (targets.length === 0) return;
  const packet = packetManager.editorTileEdit(relay);
  for (const p of targets) sendPacket(p.wt, packet);
}

onPeerNews("editor-tile-edit", (news) => {
  const map = news?.map;
  const edits = news?.edits;
  if (typeof map !== "string" || !map || !Array.isArray(edits)) return;
  const mapName = typeof news?.mapName === "string" ? news.mapName : map;
  if (activeEditorsByMap.has(map)) {
    if (!editorEditHistory.has(mapName)) editorEditHistory.set(mapName, []);
    // no player of this node sent them
    editorEditHistory.get(mapName)!.push({ senderId: -1, mapName, edits });
  }
  tileEditsHere(map, { senderId: news?.senderId ?? null, mapName, edits });
});

/** A layer lock or unlock, relayed to the admins editing the map on this node but its sender (`exceptId`). */
function layerLockHere(map: string, relay: { mapName: unknown; layerName: unknown; locked: unknown }, exceptId?: unknown): void {
  const targets = filterPlayersByMap(map).filter((p) => p.isAdmin && p.id !== exceptId && p.wt?.readyState === 1);
  if (targets.length === 0) return;
  const packet = packetManager.editorLayerLock(relay);
  for (const p of targets) sendPacket(p.wt, packet);
}

/** Cluster mode: a layer locked or unlocked in the map editor on another node. */
onPeerNews("editor-layer-lock", (news) => {
  const map = news?.map;
  if (typeof map !== "string" || !map || typeof news?.layerName !== "string") return;
  layerLockHere(map, { mapName: news.mapName ?? map, layerName: news.layerName, locked: news.locked });
});

export const handles: ReadonlySet<string> = new Set(["EDITOR_TILE_EDIT", "EDITOR_LAYER_LOCK", "EDITOR_OPEN", "EDITOR_CLOSE", "BATTLEGROUND_EDITOR_LIST", "BATTLEGROUND_EDITOR_SAVE", "BATTLEGROUND_EDITOR_DELETE", "CREATURE_EDITOR_LIST", "CREATURE_EDITOR_CLOSE", "CREATURE_EDITOR_SAVE_TEMPLATE", "CREATURE_EDITOR_DELETE_TEMPLATE", "CREATURE_EDITOR_SAVE_ABILITY", "CREATURE_EDITOR_DELETE_ABILITY", "CREATURE_EDITOR_SAVE_ABILITIES", "CREATURE_EDITOR_SAVE_SPAWN", "CREATURE_EDITOR_DELETE_SPAWN", "CREATURE_EDITOR_SAVE_PATH", "CREATURE_EDITOR_DELETE_PATH", "CREATURE_EDITOR_SAVE_LINKGROUP", "CREATURE_EDITOR_DELETE_LINKGROUP", "CREATURE_EDITOR_SAVE_POOL", "CREATURE_EDITOR_DELETE_POOL", "CREATURE_EDITOR_ACTION", "ITEM_EDITOR_LIST", "ITEM_EDITOR_SEARCH", "ITEM_EDITOR_SAVE", "ITEM_EDITOR_DELETE", "MOUNT_EDITOR_LIST", "MOUNT_EDITOR_SAVE", "MOUNT_EDITOR_DELETE", "GAME_SETTINGS_EDITOR_LIST", "GAME_SETTINGS_EDITOR_SAVE", "GAME_SETTINGS_EDITOR_RESET", "GAME_SETTINGS_EDITOR_PREVIEW", "CUTSCENE_EDITOR_LIST", "CUTSCENE_EDITOR_SAVE", "CUTSCENE_EDITOR_DELETE", "CUTSCENE_EDITOR_RESOLVE", "CUTSCENE_EDITOR_PLAY", "CUTSCENE_EDITOR_GOTO", "SPELL_EDITOR_LIST", "SPELL_EDITOR_SEARCH", "SPELL_EDITOR_SAVE", "SPELL_EDITOR_DELETE", "SPELL_EDITOR_LEARN", "WEATHER_EDITOR_LIST", "WEATHER_EDITOR_SAVE", "WEATHER_EDITOR_DELETE", "CLASS_EDITOR_LIST", "CLASS_EDITOR_SAVE", "CLASS_EDITOR_DELETE", "CLASS_EDITOR_SAVE_SUBCLASS", "CLASS_EDITOR_DELETE_SUBCLASS", "DUNGEON_EDITOR_LIST", "DUNGEON_EDITOR_SAVE", "DUNGEON_EDITOR_DELETE", "PORTAL_EDITOR_LIST", "PORTAL_EDITOR_SAVE", "PORTAL_EDITOR_DELETE", "SUMMON_STONE_EDITOR_LIST", "SUMMON_STONE_EDITOR_SAVE", "SUMMON_STONE_EDITOR_DELETE", "LOOT_EDITOR_CREATE_TABLE", "LOOT_EDITOR_DELETE_TABLE", "LOOT_EDITOR_ADD_ITEM", "LOOT_EDITOR_REMOVE_ITEM", "LOOT_EDITOR_UPDATE_ITEM", "LOOT_EDITOR_SET_GEAR", "PLAYER_EDITOR_LOAD", "PLAYER_EDITOR_SEARCH", "PLAYER_EDITOR_ACTION", "CONTROL_PANEL_LOAD", "CONTROL_PANEL_QUERY", "CONTROL_PANEL_ACTION", "CREATURE_DEBUG_SUBSCRIBE", "TOGGLE_QUEST_EDITOR", "QUEST_EDITOR_DATA", "QUEST_EDITOR_SEARCH", "QUEST_EDITOR_SAVE", "QUEST_EDITOR_DELETE", "QUEST_EDITOR_CLOSE", "CREATE_MAP", "SAVE_TILE_SOUNDS", "SAVE_TILE_FOOTPRINTS", "SAVE_TILE_WAVES", "SAVE_TILE_SNOW", "SAVE_TILE_REFLECT", "SAVE_MAP", "SAVE_PARTICLE", "DELETE_PARTICLE", "RENAME_PARTICLE", "LIST_PARTICLES", "TEST_PARTICLE", "TILE_ACTIVITY_LIST", "TILE_ACTIVITY_SAVE", "MAILBOX_EDITOR_LIST", "MAILBOX_EDITOR_SAVE", "MAILBOX_EDITOR_DELETE", "WORLD_MAP_EDITOR_LIST", "WORLD_MAP_EDITOR_SAVE", "PROFESSION_EDITOR_LIST", "PROFESSION_EDITOR_SAVE_RECIPE", "PROFESSION_EDITOR_DELETE_RECIPE", "PROFESSION_EDITOR_SAVE_STATIONS", "PROFESSION_EDITOR_SAVE_PROFESSION", "PROFESSION_EDITOR_DELETE_PROFESSION", "PROFESSION_EDITOR_SAVE_STATION_KIND", "PROFESSION_EDITOR_DELETE_STATION_KIND", "PROFESSION_EDITOR_SAVE_ACTIVITY", "PROFESSION_EDITOR_RESET_ACTIVITY", "PROFESSION_EDITOR_DELETE_ACTIVITY", "PROFESSION_EDITOR_ADD_ACTIVITY", "PROFESSION_EDITOR_REMOVE_ACTIVITY", "PROFESSION_EDITOR_SPLIT_ACTIVITY", "PROFESSION_EDITOR_SAVE_RULE", "PROFESSION_EDITOR_DELETE_RULE", "PROFESSION_EDITOR_SAVE_AREA", "PROFESSION_EDITOR_DELETE_AREA", "PROFESSION_EDITOR_PREVIEW_AREA", "ACHIEVEMENT_EDITOR_LIST", "ACHIEVEMENT_EDITOR_SAVE", "ACHIEVEMENT_EDITOR_DELETE", "LIST_LOOT_TABLES", "MAP_OBJECT_OPTIONS"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  if (currentPlayer && editorRefusedInCopy(type, currentPlayer.location?.map, data)) {
    sendPacket(wt, packetManager.notify({ message: COPY_EDITOR_NOTICE }));
    if (type === "EDITOR_OPEN") sendPacket(wt, packetManager.editorSyncReady({ mapName: currentPlayer.location.map }));
    return;
  }
  switch (type) {

      case "EDITOR_TILE_EDIT": {
        if (!currentPlayer || !currentPlayer.isAdmin) return;
        const editData = data as any;
        if (!editData || !Array.isArray(editData.edits)) return;

        const mapName = editData.mapName;
        if (mapName) {
          // Store in history so new editors can sync unsaved work
          if (!editorEditHistory.has(mapName)) {
            editorEditHistory.set(mapName, []);
          }
          editorEditHistory.get(mapName)!.push({ senderId: wt.data.id, mapName, edits: editData.edits });
        }

        // to the admins editing the map here, and (cluster mode) on the region's other nodes
        const relay = { senderId: wt.data.id, mapName: editData.mapName, edits: editData.edits };
        tileEditsHere(currentPlayer.location.map, relay, wt.data.id);
        void tellPeers("editor-tile-edit", { map: currentPlayer.location.map, ...relay });
        break;
      }

      case "EDITOR_LAYER_LOCK": {
        // Relay layer lock/unlock changes to other admins on the same map.
        if (!currentPlayer || !currentPlayer.isAdmin) return;
        const lockData = data as any;
        if (!lockData || lockData.mapName !== currentPlayer.location.map) return;
        // to the admins editing the map here, and (cluster mode) on the region's other nodes
        const relay = { mapName: lockData.mapName, layerName: lockData.layerName, locked: lockData.locked };
        layerLockHere(currentPlayer.location.map, relay, wt.data.id);
        void tellPeers("editor-layer-lock", { map: currentPlayer.location.map, ...relay });
        break;
      }

      case "EDITOR_OPEN": {
        if (!currentPlayer) return;
        const mapName = currentPlayer.location.map;
        if (!currentPlayer.isAdmin) {
          sendPacket(wt, packetManager.editorSyncReady({ mapName }));
          break;
        }
        if (!activeEditorsByMap.has(mapName)) {
          activeEditorsByMap.set(mapName, new Set());
        }
        activeEditorsByMap.get(mapName)!.add(wt.data.id);

        // Replay all unsaved edits as one batch.
        const history = editorEditHistory.get(mapName);
        if (history && history.length > 0) {
          const allEdits: any[] = [];
          for (const entry of history) {
            if (!Array.isArray(entry.edits)) continue;
            for (const edit of entry.edits) {
              allEdits.push(edit);
            }
          }
          if (allEdits.length > 0) {
            sendPacket(wt, packetManager.editorTileEdit({ mapName, edits: allEdits }));
          }
        }

        sendPacket(wt, packetManager.editorSyncReady({ mapName }));
        break;
      }

      case "EDITOR_CLOSE": {
        if (!currentPlayer || !currentPlayer.isAdmin) return;
        for (const [mapName, editors] of activeEditorsByMap.entries()) {
          if (!editors.delete(wt.data.id)) continue;
          if (editors.size === 0) {
            activeEditorsByMap.delete(mapName);
            // No editors left on this map - clear unsaved edit history
            editorEditHistory.delete(mapName);
          }
        }
        break;
      }

      case "CREATURE_EDITOR_LIST":
      case "CREATURE_EDITOR_CLOSE":
      case "CREATURE_EDITOR_SAVE_TEMPLATE":
      case "CREATURE_EDITOR_DELETE_TEMPLATE":
      case "CREATURE_EDITOR_SAVE_ABILITY":
      case "CREATURE_EDITOR_DELETE_ABILITY":
      case "CREATURE_EDITOR_SAVE_ABILITIES":
      case "CREATURE_EDITOR_SAVE_SPAWN":
      case "CREATURE_EDITOR_DELETE_SPAWN":
      case "CREATURE_EDITOR_SAVE_PATH":
      case "CREATURE_EDITOR_DELETE_PATH":
      case "CREATURE_EDITOR_SAVE_LINKGROUP":
      case "CREATURE_EDITOR_DELETE_LINKGROUP":
      case "CREATURE_EDITOR_SAVE_POOL":
      case "CREATURE_EDITOR_DELETE_POOL":
      case "CREATURE_EDITOR_ACTION": {
        if (!currentPlayer) return;
        // Permission is re-checked on every editor packet, not just on /ce.
        if (!creatures.canUseEditor(currentPlayer)) {
          sendPacket(wt, packetManager.notify({ message: "You don't have permission to use the creature editor." }));
          break;
        }
        const result = await creatures.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.creatureEditorData(result.data));
          break;
        }
        if (result.kind === "goto" && result.goto) {
          // Another map is a teleport; the map they are on is a jump like an admin teleport, without reloading it (placePlayer).
          // An admin in a duel who goes there calls it off: the opponent is not handed a win (duels.ts cancelDuel).
          cancelDuel(currentPlayer.id);
          await placePlayer(currentPlayer, result.goto.map, result.goto.x, result.goto.y);
          sendPacket(wt, packetManager.creatureEditorResult({ ok: true, errors: [], action: type }));
          break;
        }
        if (result.kind === "result") {
          sendPacket(wt, packetManager.creatureEditorResult({ ok: result.ok, errors: result.errors, id: result.id, action: type }));
          if (result.ok) editorsUpdated("creature", currentPlayer);
        }
        break;
      }

      case "ITEM_EDITOR_LIST":
      case "ITEM_EDITOR_SEARCH":
      case "ITEM_EDITOR_SAVE":
      case "ITEM_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // Permission is re-checked on every editor packet, not just on /ie.
        if (!itemEditor.canUseEditor(currentPlayer)) {
          sendPacket(wt, packetManager.notify({ message: "You don't have permission to use the item editor." }));
          break;
        }
        const result = await itemEditor.handleEditorPacket(type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.itemEditorData(result.data));
          break;
        }
        if (result.kind === "search") {
          sendPacket(wt, packetManager.itemEditorResults(result.data));
          break;
        }
        sendPacket(wt, packetManager.itemEditorResult({ ok: result.ok, errors: result.errors, name: result.name, action: type }));
        if (result.ok) {
          // Tell every other open editor to reload.
          editorsUpdated("item", currentPlayer);
        }
        break;
      }

      case "MOUNT_EDITOR_LIST":
      case "MOUNT_EDITOR_SAVE":
      case "MOUNT_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these, not just on /mounteditor.
        const result = await mountEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.mountEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: mountEditor.DENIED }));
        sendPacket(wt, packetManager.mountEditorResult({ ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, action: type, data: result.data }));
        if (result.changed) {
          // Tell every other open editor to reload.
          editorsUpdated("mount", currentPlayer);
        }
        break;
      }

      case "GAME_SETTINGS_EDITOR_LIST":
      case "GAME_SETTINGS_EDITOR_SAVE":
      case "GAME_SETTINGS_EDITOR_RESET":
      case "GAME_SETTINGS_EDITOR_PREVIEW": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these, not just on /gamesettings.
        const result = await gameSettingsEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          // The sheets a sprite sheet setting is picked from, as the NPC editor offers them.
          const spriteSheets = await listSpriteSheets().catch(() => ({}));
          sendPacket(wt, packetManager.gameSettingsEditorData({ ...result.data, spriteSheets }));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: gameSettingsEditor.DENIED }));
        sendPacket(wt, packetManager.gameSettingsEditorResult({ ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, action: type, data: result.data }));
        if (result.changed) {
          // Tell every other open editor to reload.
          editorsUpdated("gamesettings", currentPlayer);
        }
        break;
      }

      case "CUTSCENE_EDITOR_LIST":
      case "CUTSCENE_EDITOR_SAVE":
      case "CUTSCENE_EDITOR_DELETE":
      case "CUTSCENE_EDITOR_RESOLVE": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these, not just on /cutsceneeditor.
        const result = await cutsceneEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.cutsceneEditorData(result.data));
          break;
        }
        if (result.kind === "resolved") {
          sendPacket(wt, packetManager.cutsceneEditorResolved({ doc: result.doc }));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: cutsceneEditor.DENIED }));
        sendPacket(wt, packetManager.cutsceneEditorResult({ ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, action: type, doc: result.doc }));
        if (result.changed) {
          // Tell every other open editor to reload.
          editorsUpdated("cutscene", currentPlayer);
        }
        break;
      }

      case "CUTSCENE_EDITOR_PLAY":
      case "CUTSCENE_EDITOR_GOTO": {
        if (!currentPlayer) return;
        if (!cutsceneEditor.canUseEditor(currentPlayer)) {
          sendPacket(wt, packetManager.notify({ message: cutsceneEditor.DENIED }));
          break;
        }
        if (type === "CUTSCENE_EDITOR_PLAY") {
          // The saved scene, played as a player would see it: held, from the server's packet, with its end.
          const played = await cutscenePlayer.begin(currentPlayer, String((data as any)?.name ?? ""), { force: true });
          if (!played.ok) sendPacket(wt, packetManager.notify({ message: `The cutscene could not be played: ${played.reason}` }));
          break;
        }
        // Go to a place, to lay a scene out there. Not while a scene holds them, and only to a map there is.
        const goto = data as { map?: unknown; x?: unknown; y?: unknown } | null;
        const gotoMap = String(goto?.map ?? "").replace(".json", "");
        const gotoX = Number(goto?.x);
        const gotoY = Number(goto?.y);
        if (cutscenePlayer.inScene(currentPlayer)) {
          sendPacket(wt, packetManager.notify({ message: "Stop the cutscene first (/cutscene stop)" }));
          break;
        }
        if (!gotoMap || !mapPropertiesCache.some((m: any) => m.name === `${gotoMap}.json`) || !Number.isFinite(gotoX) || !Number.isFinite(gotoY)) {
          sendPacket(wt, packetManager.notify({ message: "There is no such place to go to" }));
          break;
        }
        // An admin in a duel who goes there calls it off: the opponent is not handed a win (duels.ts cancelDuel).
        cancelDuel(currentPlayer.id);
        await placePlayer(currentPlayer, gotoMap, gotoX, gotoY);
        break;
      }

      case "SPELL_EDITOR_LIST":
      case "SPELL_EDITOR_SEARCH":
      case "SPELL_EDITOR_SAVE":
      case "SPELL_EDITOR_DELETE":
      case "SPELL_EDITOR_LEARN": {
        if (!currentPlayer) return;
        // The handler checks permission first, against the database, on every one of these.
        const result = await spellEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.spellEditorData(result.data));
          break;
        }
        if (result.kind === "search") {
          sendPacket(wt, packetManager.spellEditorResults(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: spellEditor.DENIED }));
        sendPacket(wt, packetManager.spellEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, action: type, deleted: result.deleted,
        }));
        if (result.ok && result.changed) {
          // Tell every other open editor to reload.
          editorsUpdated("spell", currentPlayer);
          if (result.deleted?.creatures) {
            // Its abilities went with it: running creatures stop casting it.
            await creatures.dataChanged({});
            editorsUpdated("creature", currentPlayer);
          }
          if (result.deleted?.classes) editorsUpdated("class", currentPlayer);
        }
        break;
      }

      case "WEATHER_EDITOR_LIST":
      case "WEATHER_EDITOR_SAVE":
      case "WEATHER_EDITOR_DELETE": {
        if (!currentPlayer) return;
        const result = await weatherEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.weatherEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: weatherEditor.DENIED }));
        sendPacket(wt, packetManager.weatherEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, notes: result.notes, action: type, data: result.data,
        }));
        if (result.changed) {
          // Tell every other open editor to ask for the weathers again.
          editorsUpdated("weather", currentPlayer);
        }
        break;
      }

      case "CLASS_EDITOR_LIST":
      case "CLASS_EDITOR_SAVE":
      case "CLASS_EDITOR_DELETE":
      case "CLASS_EDITOR_SAVE_SUBCLASS":
      case "CLASS_EDITOR_DELETE_SUBCLASS": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these; its answer carries the classes as they stand.
        const result = await classEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.classEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: classEditor.DENIED }));
        sendPacket(wt, packetManager.classEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, notes: result.notes, action: type, data: result.data,
        }));
        if (result.changed) {
          // Tell every other open editor to ask for the classes again.
          editorsUpdated("class", currentPlayer);
          await subclassesChangedHere();
        }
        break;
      }

      case "DUNGEON_EDITOR_LIST":
      case "DUNGEON_EDITOR_SAVE":
      case "DUNGEON_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // Permission is checked first, on every one of these; the answer carries the dungeons as they stand.
        const result = await dungeonEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.dungeonEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: dungeonEditor.DENIED }));
        sendPacket(wt, packetManager.dungeonEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, id: result.id, notes: result.notes, action: type, data: result.data,
        }));
        if (result.changed) {
          editorsUpdated("dungeon", currentPlayer);
          dungeonPortalsChangedHere();
          void tellPeers("dungeon-portals", {});
        }
        break;
      }

      case "BATTLEGROUND_EDITOR_LIST":
      case "BATTLEGROUND_EDITOR_SAVE":
      case "BATTLEGROUND_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // Permission is checked first, on every one of these; the answer carries the battlegrounds as they stand.
        const { kind, denied, data: shown, ...result } = await handleBattlegroundEditorPacket(currentPlayer, type, data);
        if (denied) sendPacket(wt, packetManager.notify({ message: dungeonEditor.DENIED }));
        sendPacket(wt, kind === "data" ? packetManager.battlegroundEditorData(shown) : packetManager.battlegroundEditorResult({ ...result, action: type, data: shown }));
        break;
      }

      case "PORTAL_EDITOR_LIST":
      case "PORTAL_EDITOR_SAVE":
      case "PORTAL_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // Permission is checked first, on every one of these; the answer carries the map's portals as they stand.
        const result = await portalEditor.handlePortalEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.portalEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: dungeonEditor.DENIED }));
        sendPacket(wt, packetManager.portalEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, notes: result.notes, action: type, data: result.data,
        }));
        if (result.ok) {
          dungeonPortalsChangedHere();
          void tellPeers("dungeon-portals", {});
        }
        break;
      }

      case "SUMMON_STONE_EDITOR_LIST":
      case "SUMMON_STONE_EDITOR_SAVE":
      case "SUMMON_STONE_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // Permission is checked first, on every one of these; the answer carries the map's stones as they stand.
        const result = await stoneEditor.handleStoneEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.stoneEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: dungeonEditor.DENIED }));
        sendPacket(wt, packetManager.stoneEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, action: type, data: result.data,
        }));
        break;
      }

      case "LOOT_EDITOR_CREATE_TABLE":
      case "LOOT_EDITOR_DELETE_TABLE":
      case "LOOT_EDITOR_ADD_ITEM":
      case "LOOT_EDITOR_REMOVE_ITEM":
      case "LOOT_EDITOR_UPDATE_ITEM":
      case "LOOT_EDITOR_SET_GEAR": {
        if (!currentPlayer) return;
        const result = await lootEditor.handleEditorPacket(currentPlayer, type, data);
        sendPacket(wt, packetManager.lootEditorResult({ ...result, action: type }));
        break;
      }

      case "PLAYER_EDITOR_LOAD":
      case "PLAYER_EDITOR_SEARCH":
      case "PLAYER_EDITOR_ACTION": {
        if (!currentPlayer) return;
        // The handler checks permission first, against the database, on every one of these.
        const result = await playerEditor.handleEditorPacket(currentPlayer, type, data);
        if (result.kind === "data") {
          sendPacket(wt, packetManager.playerEditorData(result.data));
          break;
        }
        if (result.kind === "search") {
          sendPacket(wt, packetManager.playerEditorResults(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: playerEditor.DENIED }));
        sendPacket(wt, packetManager.playerEditorResult({ ok: result.ok, errors: result.errors, action: result.action, snapshot: result.snapshot }));
        break;
      }

      case "CONTROL_PANEL_LOAD":
      case "CONTROL_PANEL_QUERY":
      case "CONTROL_PANEL_ACTION": {
        if (!currentPlayer) return;
        const result = await controlPanel.handlePanelPacket(currentPlayer, type, data, (run, options) => runForControlPanel(wt, run, options));
        if (result.kind === "data") {
          sendPacket(wt, packetManager.controlPanelData(result.data));
          break;
        }
        if (result.kind === "results") {
          sendPacket(wt, packetManager.controlPanelResults(result.data));
          break;
        }
        sendPacket(wt, packetManager.controlPanelResult(result.data));
        break;
      }

      case "CREATURE_DEBUG_SUBSCRIBE": {
        if (!currentPlayer) return;
        if (!creatures.canUseEditor(currentPlayer)) return;
        creatures.setDebugSubscription(currentPlayer.id, !!(data as any)?.on);
        break;
      }

      case "TOGGLE_QUEST_EDITOR":
      case "QUEST_EDITOR_DATA":
      case "QUEST_EDITOR_SEARCH":
      case "QUEST_EDITOR_SAVE":
      case "QUEST_EDITOR_DELETE": {
        if (!currentPlayer) return;
        if (!questEditor.canUseEditor(currentPlayer)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to use the quest editor." }));
          break;
        }
        const outcome = await questEditor.handleEditorPacket(type, data);
        if (outcome.kind === "data") {
          sendPacket(wt, packetManager.questEditorData(outcome.data));
        } else if (outcome.kind === "search") {
          sendPacket(wt, packetManager.questEditorResults(outcome.data));
        } else {
          sendPacket(wt, packetManager.questEditorResult({ ok: outcome.ok, errors: outcome.errors, id: outcome.id }));
          if (outcome.ok && (type === "QUEST_EDITOR_SAVE" || type === "QUEST_EDITOR_DELETE")) {
            editorsUpdated("quest", currentPlayer);
          }
        }
        break;
      }

      case "QUEST_EDITOR_CLOSE": {
        break;
      }

      case "CREATE_MAP": {
        if (!currentPlayer) return;
        const refuse = (message: string) => {
          sendPacket(wt, packetManager.notify({ message }));
          sendPacket(wt, packetManager.createMapFailed({ message }));
        };
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!mayCreateMaps(perms)) {
          refuse("You do not have permission to create maps.");
          return;
        }
        const read = readCreateMap(data);
        if ("error" in read) {
          refuse(read.error);
          return;
        }
        const request = read.request;
        if ((maps as any[]).some((m: MapData) => m.name === `${request.name}.json`)) {
          refuse(`A map named ${request.name} already exists.`);
          return;
        }
        try {
          const made = await requestCreateMap(request);
          await addCreatedMap(request.name, made.kind, made.data);
          // Cluster mode: the other nodes take it in too, and it is split between the region's nodes like any map.
          void tellPeers("map-created", { name: request.name, kind: made.kind });
          await mapJoinsCluster(request.name);
          log.info(`Map ${request.name} created by ${currentPlayer.username} (${request.kind}, ${request.width} x ${request.height} tiles${request.infinite ? ", infinite" : ""})`);
        } catch (error: any) {
          log.error(`Error creating map ${request.name}: ${error.message}`);
          refuse(`Error creating the map: ${error.message}`);
          return;
        }
        const props = mapPropertiesCache.find((m: any) => m.name === `${request.name}.json`);
        const arrival = {
          x: props?.spawn ? props.spawn.x : props ? (props.width * props.tileWidth) / 2 : 0,
          y: props?.spawn ? props.spawn.y : props ? (props.height * props.tileHeight) / 2 : 0,
          direction: currentPlayer.location.position?.direction || "down",
        };
        // The admin is taken to the map they made. A duel of theirs is called off first (duels.ts cancelDuel).
        cancelDuel(currentPlayer.id);
        const moved = await player.setLocation(currentPlayer.id, request.name, arrival);
        if (moved && typeof moved === "object" && "affectedRows" in moved && ((moved as { affectedRows: number | null; count?: number }).affectedRows ?? (moved as { count?: number }).count) != 0) {
          await transitionPlayerToMap(currentPlayer, request.name, arrival, wt, spawnBatchQueue, despawnBatchQueue);
          sendPacket(wt, packetManager.notify({ message: `Map ${request.name} created.` }));
        } else {
          refuse(`Map ${request.name} was created, but you could not be moved there. Use /warp ${request.name}.`);
        }
        break;
      }

      case "SAVE_TILE_SOUNDS": {
        // The map editor's Sounds tab (systems/tilesounds.ts): kept on the asset server, then sent to everyone online
        if (!currentPlayer) return;
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!mayEditTileSounds(perms)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to change tile sounds." }));
          return;
        }
        const read = readTileSoundChanges(data);
        if ("error" in read) {
          sendPacket(wt, packetManager.notify({ message: read.error }));
          return;
        }
        try {
          const tilesets = await saveTileSounds(read.changes);
          log.info(`Tile sounds saved by ${currentPlayer.username}: ${read.changes.reduce((n, c) => n + c.ids.length, 0)} tiles`);
          await tileDataChanged({ kind: "sounds", tilesets });
        } catch (error: any) {
          log.error(`Error saving tile sounds: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving tile sounds: ${error.message}` }));
        }
        break;
      }

      case "SAVE_TILE_FOOTPRINTS": {
        // The map editor's Footprints tab (systems/footprints.ts): kept in tile_footprints, then sent to everyone online
        if (!currentPlayer) return;
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!footprints.mayEditFootprints(perms)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to change tile footprints." }));
          return;
        }
        const read = footprints.readFootprintChanges(data);
        if ("error" in read) {
          sendPacket(wt, packetManager.notify({ message: read.error }));
          return;
        }
        try {
          const tilesets = await footprints.saveFootprints(read.changes);
          log.info(`Tile footprints saved by ${currentPlayer.username}: ${read.changes.reduce((n, c) => n + c.ids.length, 0)} tiles`);
          await tileDataChanged({ kind: "footprints", tilesets });
        } catch (error: any) {
          log.error(`Error saving tile footprints: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving tile footprints: ${error.message}` }));
        }
        break;
      }

      case "SAVE_TILE_WAVES": {
        // The map editor's Wave tab (systems/tilewaves.ts): kept in tile_waves, then sent to everyone online
        if (!currentPlayer) return;
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!tileWaves.mayEditTileWaves(perms)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to change waving tiles." }));
          return;
        }
        const read = tileWaves.readWaveChanges(data);
        if ("error" in read) {
          sendPacket(wt, packetManager.notify({ message: read.error }));
          return;
        }
        try {
          const tilesets = await tileWaves.saveTileWaves(read.changes);
          log.info(`Waving tiles saved by ${currentPlayer.username}: ${read.changes.reduce((n, c) => n + c.ids.length, 0)} tiles`);
          await tileDataChanged({ kind: "waves", tilesets });
        } catch (error: any) {
          log.error(`Error saving waving tiles: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving waving tiles: ${error.message}` }));
        }
        break;
      }

      case "SAVE_TILE_SNOW": {
        // The map editor's Snow tab (systems/tilesnow.ts): kept in tile_snow, then sent to everyone online
        if (!currentPlayer) return;
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!tileSnow.mayEditTileSnow(perms)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to change where snow settles." }));
          return;
        }
        const read = tileSnow.readSnowChanges(data);
        if ("error" in read) {
          sendPacket(wt, packetManager.notify({ message: read.error }));
          return;
        }
        try {
          // (the tiles, the footstep sound on snow, or both)
          const tilesets = read.changes.length ? await tileSnow.saveTileSnow(read.changes) : await tileSnow.getTileSnow();
          const footstep = read.footstep !== undefined ? await tileSnow.saveSnowFootstep(read.footstep) : await tileSnow.getSnowFootstep();
          if (read.changes.length) log.info(`Snow tiles saved by ${currentPlayer.username}: ${read.changes.reduce((n, c) => n + c.ids.length, 0)} tiles`);
          if (read.footstep !== undefined) log.info(`Snow footstep sound set by ${currentPlayer.username}: ${footstep || "(none)"}`);
          await tileDataChanged({ kind: "snow", tilesets, footstep });
        } catch (error: any) {
          log.error(`Error saving snow tiles: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving snow tiles: ${error.message}` }));
        }
        break;
      }

      case "SAVE_TILE_REFLECT": {
        // The map editor's Reflect tab (systems/tilereflect.ts): kept in tile_reflect, then sent to everyone online
        if (!currentPlayer) return;
        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!tileReflect.mayEditTileReflect(perms)) {
          sendPacket(wt, packetManager.notify({ message: "You do not have permission to change which tiles reflect." }));
          return;
        }
        const read = tileReflect.readReflectChanges(data);
        if ("error" in read) {
          sendPacket(wt, packetManager.notify({ message: read.error }));
          return;
        }
        try {
          const tilesets = await tileReflect.saveTileReflect(read.changes);
          log.info(`Reflective tiles saved by ${currentPlayer.username}: ${read.changes.reduce((n, c) => n + c.ids.length, 0)} tiles`);
          await tileDataChanged({ kind: "reflect", tilesets });
        } catch (error: any) {
          log.error(`Error saving reflective tiles: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving reflective tiles: ${error.message}` }));
        }
        break;
      }

      case "SAVE_MAP": {
        if (!currentPlayer) return;

        const saveData = data as unknown as { saveId?: unknown, mapName: string, chunks: any[], graveyards?: any, warps?: any, zones?: unknown, chests?: unknown, dungeonPortals?: unknown };
        // The editor keeps its unsaved marks until this answer says the save worked; saveId is the editor's own.
        // It is sent once: an error after the save was told as done does not undo the save.
        let answered = false;
        const answer = (ok: boolean) => {
          if (answered) return;
          answered = true;
          sendPacket(wt, packetManager.mapSaveResult({ saveId: saveData?.saveId, mapName: saveData?.mapName, ok }));
        };
        // A check before the save that throws is a failed save
        const failed = (error: any) => {
          log.error(`Error saving map ${saveData?.mapName}: ${error?.message ?? error}`);
          sendPacket(wt, packetManager.notify({ message: `Error saving map changes: ${error?.message ?? error}` }));
          answer(false);
        };

        let allowed = false;
        try {
          allowed = await canSaveMaps(currentPlayer.username);
        } catch (error) {
          failed(error);
          return;
        }
        if (!allowed) {
          sendPacket(wt, packetManager.notify({
            message: 'You do not have permission to save map changes.'
          }));
          answer(false);
          return;
        }

        const objectSave = cleanMapObjects(saveData ?? {});
        if ("error" in objectSave) {
          sendPacket(wt, packetManager.notify({ message: objectSave.error }));
          answer(false);
          break;
        }
        let { chests, dungeonPortals } = objectSave;

        if (typeof saveData?.mapName === "string" && getWorldMap(saveData.mapName)) {
          const worldName = saveData.mapName.replace(".json", "");
          // The asset server tells every node of the save too (/map-events): it is not taken in a second time
          let saving: Awaited<ReturnType<typeof startSaveHere>>;
          try {
            saving = await startSaveHere(worldName);
          } catch (error) {
            failed(error);
            break;
          }
          let saved = false;
          try {
            // As for any map, a list of graveyards or warps is saved only when it holds something
            const hasChunks = Array.isArray(saveData.chunks) && saveData.chunks.length > 0;
            const graveyards = Array.isArray(saveData.graveyards) && saveData.graveyards.length > 0 ? saveData.graveyards : undefined;
            const warps = Array.isArray(saveData.warps) && saveData.warps.length > 0 ? saveData.warps : undefined;
            // The zones are saved whenever the save carries a list, an empty one too (it removes every zone)
            const world = getWorldMap(saveData.mapName)!;
            const zoneSave = zonesForSave(saveData.zones, world.width, world.height);
            if ("error" in zoneSave) {
              sendPacket(wt, packetManager.notify({ message: `Cannot save zones: ${zoneSave.error}` }));
              answer(false);
              break;
            }
            const zones = zoneSave.zones;
            // An empty list removes every chest or portal; for a world that has none it changes nothing
            const removesNothing = (list: unknown[] | undefined, held: unknown) => list?.length === 0 && !(Array.isArray(held) && held.length > 0);
            if (removesNothing(chests, world.properties?.chests)) chests = undefined;
            if (removesNothing(dungeonPortals, world.properties?.dungeonPortals)) dungeonPortals = undefined;
            if (!hasChunks && !graveyards && !warps && !zones && !chests && !dungeonPortals) {
              sendPacket(wt, packetManager.notify({ message: 'Nothing to save.' }));
              // What the editor sent is what the world has already
              answer(true);
              break;
            }
            log.info(`World save requested by ${currentPlayer.username} for ${worldName}, ${hasChunks ? saveData.chunks.length : 0} chunks modified`);
            const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8081";
            const post = async (route: string, body: Record<string, unknown>) => {
              const response = await serverFetch(`${assetServerUrl}${route}`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...body, mapName: worldName, serverId: process.env.SERVER_ID || "game-server", authKey: process.env.ASSET_SERVER_AUTH_KEY || process.env.GATEWAY_AUTH_KEY })
              });
              const result = await response.json().catch(() => ({ error: response.statusText })) as any;
              if (!response.ok || !result?.success) throw new Error(result?.error || `the asset server answered ${response.status}`);
              return result;
            };
            let changed: { chunkX: number; chunkY: number }[] = [];
            if (hasChunks) {
              const result = await post("/save-map-chunks", { chunks: saveData.chunks });
              changed = Array.isArray(result.changed) ? result.changed : [];
            }
            if (graveyards || warps || zones || chests || dungeonPortals) {
              await post("/save-map-properties", { graveyards, warps, zones, chests, dungeonPortals });
              // held for any map in the shared map properties; each node's world, and its movement cache, take them below
              const propsList = await assetCache.get("mapProperties");
              const props = propsList?.find((m: any) => m.name === `${worldName}.json`);
              if (props) {
                if (graveyards) props.graveyards = graveyards;
                if (warps) props.warps = warps;
                if (chests) props.chests = chests;
                if (dungeonPortals) props.dungeonPortals = dungeonPortals;
              }
              if (propsList) await assetCache.add("mapProperties", propsList);
            }
            // Every node of the region takes the save (cluster mode), and this one; the saver already shows its edits
            const save: WorldSave = { world: worldName, mapName: saveData.mapName, changed, graveyards, warps, zones, chests, dungeonPortals };
            saving.tell("world-saved", save);
            await worldSavedHere(save, wt.data.id);
            saved = true;

            sendPacket(wt, packetManager.notify({
              message: `Map saved successfully! ${changed.length} chunks updated.`
            }));
            answer(true);
          } catch (error: any) {
            log.error(`Error saving world ${worldName}: ${error.message}`);
            sendPacket(wt, packetManager.notify({
              message: `Error saving map changes: ${error.message}`
            }));
            answer(false);
          } finally {
            saving.end(saved);
          }
          editorEditHistory.delete(saveData.mapName);
          break;
        }

        // The asset server tells every node of the save too (/map-events): it is not taken in a second time
        let saving: Awaited<ReturnType<typeof startSaveHere>> | null = null;
        try {
          if (typeof saveData?.mapName === "string") saving = await startSaveHere(saveData.mapName);
        } catch (error) {
          failed(error);
          break;
        }
        let saved = false;
        // How far the save moved the map's contents when it grew left or up
        let portalShift = { x: 0, y: 0 };
        try {
          const planned = ((await assetCache.get("maps")) as MapData[] | null)?.find((m: any) => m.name === saveData.mapName)?.data;
          const plannedSize = sizeAfterSave(planned ?? {}, (saveData as any).bounds);
          const zoneSave = zonesForSave(saveData.zones, plannedSize.width, plannedSize.height);
          if ("error" in zoneSave) {
            sendPacket(wt, packetManager.notify({ message: `Cannot save zones: ${zoneSave.error}` }));
            answer(false);
            break;
          }
          const zones = zoneSave.zones;
          log.info(`Map save requested by ${currentPlayer.username} for map: ${saveData.mapName}, ${saveData.chunks.length} chunks modified`);

          // Forward chunks to asset server via HTTP
          const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8081";
          const authKey = process.env.ASSET_SERVER_AUTH_KEY || process.env.GATEWAY_AUTH_KEY;

          const response = await serverFetch(`${assetServerUrl}/save-map-chunks`, {
            method: "POST",
            headers: {
              "Content-Type": "application/json"
            },
            body: JSON.stringify({
              mapName: saveData.mapName,
              chunks: saveData.chunks,
              bounds: (saveData as any).bounds,
              authKey: authKey
            })
          });

          if (!response.ok) {
            const errorData = await response.json().catch(() => ({ error: response.statusText }));
            throw new Error(errorData.error || `Failed to save chunks to asset server: ${response.status}`);
          }

          log.info(`Map chunks saved to asset server: ${saveData.mapName}`);

          // Also sync graveyards and warps to asset server if present
          if (saveData.graveyards || saveData.warps || zones || chests || dungeonPortals) {
            try {
              const syncResponse = await serverFetch(`${assetServerUrl}/save-map-properties`, {
                method: "POST",
                headers: {
                  "Content-Type": "application/json"
                },
                body: JSON.stringify({
                  mapName: saveData.mapName,
                  graveyards: saveData.graveyards,
                  warps: saveData.warps,
                  zones,
                  chests,
                  dungeonPortals,
                  authKey: authKey
                })
              });

              if (!syncResponse.ok) {
                const syncErrorData = await syncResponse.json().catch(() => ({ error: syncResponse.statusText }));
                log.warn(`Failed to sync graveyards/warps to asset server: ${syncErrorData.error || syncResponse.status}`);
              } else {
                log.info(`Map graveyards/warps synced to asset server: ${saveData.mapName}`);
              }
            } catch (syncError) {
              log.warn(`Error syncing graveyards/warps to asset server: ${syncError}`);
            }
          }

          // Save graveyards and warps to mapProperties
          if (saveData.graveyards !== undefined || saveData.warps !== undefined || chests || dungeonPortals) {
            const mapPropertiesCache = await assetCache.get("mapProperties");
            const mapPropsIndex = mapPropertiesCache.findIndex((m: any) => m.name === `${saveData.mapName.replace('.json', '')}.json`);

            if (mapPropsIndex !== -1) {
              if (saveData.graveyards !== undefined) {
                mapPropertiesCache[mapPropsIndex].graveyards = saveData.graveyards;
              }
              if (saveData.warps !== undefined) {
                mapPropertiesCache[mapPropsIndex].warps = saveData.warps;
              }
              if (chests) mapPropertiesCache[mapPropsIndex].chests = chests;
              if (dungeonPortals) mapPropertiesCache[mapPropsIndex].dungeonPortals = dungeonPortals;

              try {
                await assetCache.add("mapProperties", mapPropertiesCache);
              } catch (propError) {
                log.warn(`Failed to update mapProperties for ${saveData.mapName}: ${propError}`);
              }
            }
          }

          // Update local cache with the changes AND save to disk
          const cachedMaps = (await assetCache.get("maps")) as MapData[];
          const mapIndex = cachedMaps.findIndex((m: any) => m.name === saveData.mapName);
          let rebaseResult: { shiftX: number; shiftY: number; width: number; height: number } | null = null;

          if (mapIndex !== -1) {
            const mapData = cachedMaps[mapIndex].data;
            rebaseResult = applyChunksWithRebase(mapData, saveData.chunks, (saveData as any).bounds);

            // Update graveyards and warps in the map data
            if (saveData.graveyards !== undefined) {
              cachedMaps[mapIndex].data.graveyards = saveData.graveyards;
            }
            if (saveData.warps !== undefined) {
              cachedMaps[mapIndex].data.warps = saveData.warps;
            }
            if (chests) cachedMaps[mapIndex].data.chests = chests;
            if (dungeonPortals) cachedMaps[mapIndex].data.dungeonPortals = dungeonPortals;

            assetCache.add("maps", cachedMaps).catch((error) => log.error(`The edited map could not be written to the cache: ${error}`));

            // Save graveyards and warps properties and reload the map
            if (saveData.graveyards !== undefined || saveData.warps !== undefined || zones || chests || dungeonPortals) {
              try {
                log.debug(`[SAVE_MAP] Graveyards: ${saveData.graveyards ? `${saveData.graveyards.length} items` : 'undefined'}`);
                log.debug(`[SAVE_MAP] Warps: ${saveData.warps ? `${saveData.warps.length} items` : 'undefined'}`);

                // Only call saveMapProperties if there's actual data to save
                const hasPoints = (saveData.graveyards && saveData.graveyards.length > 0) || (saveData.warps && saveData.warps.length > 0);
                if (hasPoints || zones || chests || dungeonPortals) {
                  await saveMapProperties(saveData.mapName, hasPoints ? saveData.graveyards : undefined, hasPoints ? saveData.warps : undefined, zones, chests, dungeonPortals);

                  // Reload the map to refresh mapProperties cache
                  const { reloadMap: reloadMapFunc } = await import("../../modules/assetloader");
                  const reloadedMap = await reloadMapFunc(saveData.mapName);
                  if (chests) respawnMapChests(saveData.mapName, chests);

                  // Update the cached maps with the reloaded map
                  const updatedMaps = cachedMaps;
                  const mapIdx = updatedMaps.findIndex((m: any) => m.name === saveData.mapName);
                  if (mapIdx !== -1) {
                    updatedMaps[mapIdx] = reloadedMap;
                    assetCache.add("maps", updatedMaps).catch((error) => log.error(`The reloaded map could not be written to the cache: ${error}`));
                  }
                } else {
                  log.debug(`[SAVE_MAP] No graveyards or warps to save`);
                }
              } catch (propError) {
                log.warn(`Failed to save/reload map properties: ${propError}`);
              }
            }

          }

          // Save chunks to disk locally so reloadMap reads fresh file
          try {
            await saveMapChunks(saveData.mapName, saveData.chunks, (saveData as any).bounds);
          } catch (diskError) {
            log.warn(`Failed to save chunks to disk locally: ${diskError}`);
          }

          try {
            await syncMapFromAssetServer(saveData.mapName);
          } catch (syncError) {
            log.warn(`Failed to bring ${saveData.mapName} up to date from the asset server: ${syncError}`);
          }

          // Refresh collision cache since collision layer may have been updated
          try {
            const { reloadMap } = await import("../../modules/assetloader");
            await reloadMap(saveData.mapName);
            log.info(`Collision cache refreshed for ${saveData.mapName}`);
            clearMapCache(saveData.mapName);
          } catch (reloadError) {
            log.warn(`Failed to reload map collision cache: ${reloadError}`);
          }

          sendPacket(wt, packetManager.notify({
            message: `Map saved successfully! ${saveData.chunks.length} chunks updated.`
          }));
          answer(true);

          const updatedMapData = cachedMaps[mapIndex]?.data;
          const tw = updatedMapData?.tilewidth || 32;
          const th = updatedMapData?.tileheight || 32;
          const view: MapSaveView = {
            shiftX: (rebaseResult?.shiftX ?? 0) * tw,
            shiftY: (rebaseResult?.shiftY ?? 0) * th,
            width: updatedMapData?.width ?? rebaseResult?.width,
            height: updatedMapData?.height ?? rebaseResult?.height,
            chunks: saveData.chunks.map((chunk: any) => ({ chunkX: chunk.chunkX, chunkY: chunk.chunkY })),
          };
          portalShift = { x: view.shiftX, y: view.shiftY };
          showMapSaveHere(saveData.mapName, view, wt.data.id);
          if (zones) await zonesSavedHere(saveData.mapName, zones);
          saving?.tell("map-saved", { mapName: saveData.mapName, view, zones });
          saved = true;
        } catch (error: any) {
          log.error(`Error saving map: ${error.message}`);
          sendPacket(wt, packetManager.notify({
            message: 'Error saving map changes.'
          }));
          answer(false);
        } finally {
          saving?.end(saved);
        }

        // The map's portals move with it: read and written in turn with the portal editor's changes, so none is undone
        if (saved && (portalShift.x || portalShift.y)) {
          try {
            await portalEditor.shiftMapPortals(saveData.mapName, portalShift.x, portalShift.y, currentPlayer.username);
          } catch (error: any) {
            log.error(`The portals of ${saveData.mapName} could not be moved with the map: ${error?.message ?? error}`);
            sendPacket(wt, packetManager.notify({ message: "The map was saved, but its portals could not be moved with it." }));
          }
        }

        // Its summoning stones move with it, the same way
        if (saved && (portalShift.x || portalShift.y)) {
          try {
            await stoneEditor.shiftMapStones(saveData.mapName, portalShift.x, portalShift.y, currentPlayer.username);
          } catch (error: any) {
            log.error(`The summoning stones of ${saveData.mapName} could not be moved with the map: ${error?.message ?? error}`);
            sendPacket(wt, packetManager.notify({ message: "The map was saved, but its summoning stones could not be moved with it." }));
          }
        }

        // Clear edit history for this map now that it's saved
        if (saveData.mapName) {
          editorEditHistory.delete(saveData.mapName);
        }

        break;
      }

      case "SAVE_PARTICLE": {
        if (!currentPlayer) return;

        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        const hasPermission = perms.includes('server.admin') || perms.includes('server.*');

        if (!hasPermission) {
          sendPacket(wt, packetManager.notify({
            message: 'You do not have permission to save particles.'
          }));
          return;
        }

        try {
          const particleData = data as unknown as Particle;

          // Check if particle already exists
          const existingParticles = await particles.list();
          const particleExists = existingParticles.some(p => p.name === particleData.name);

          if (particleExists) {
            await particles.update(particleData);
            log.info(`Particle updated by ${currentPlayer.username}: ${particleData.name}`);
          } else {
            await particles.add(particleData);
            log.info(`Particle added by ${currentPlayer.username}: ${particleData.name}`);
          }

          // Reload particles cache from database to ensure consistency
          const updatedParticles = await particles.list();
          const updatedParticleData = updatedParticles.find(p => p.name === particleData.name);

          // Broadcast particle update to all connected players, on every node of the region
          if (updatedParticleData) {
            particleSavedHere(updatedParticleData);
            await looksChangedHere();
            void tellPeers("particle", { saved: updatedParticleData });
          }

          sendPacket(wt, packetManager.notify({
            message: 'Particle saved successfully'
          }));
        } catch (error: any) {
          log.error(`Error saving particle: ${error.message}`);
          sendPacket(wt, packetManager.notify({
            message: 'Error saving particle.'
          }));
        }
        break;
      }

      case "DELETE_PARTICLE": {
        if (!currentPlayer) return;

        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        const hasPermission = perms.includes('server.admin') || perms.includes('server.*');

        if (!hasPermission) {
          sendPacket(wt, packetManager.notify({
            message: 'You do not have permission to delete particles.'
          }));
          return;
        }

        try {
          const { name } = data as unknown as { name: string };
          await particles.remove({ name } as any);
          log.info(`Particle deleted by ${currentPlayer.username}: ${name}`);
          await looksChangedHere();

          sendPacket(wt, packetManager.notify({
            message: 'Particle deleted successfully'
          }));
        } catch (error: any) {
          log.error(`Error deleting particle: ${error.message}`);
          sendPacket(wt, packetManager.notify({
            message: 'Error deleting particle.'
          }));
        }
        break;
      }

      case "RENAME_PARTICLE": {
        if (!currentPlayer) return;

        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        if (!perms.includes('server.admin') && !perms.includes('server.*')) {
          sendPacket(wt, packetManager.notify({ message: 'You do not have permission to rename particles.' }));
          return;
        }

        try {
          const { from, to } = data as unknown as { from: string; to: string };
          const oldName = String(from ?? "").trim(), newName = String(to ?? "").trim();
          if (!oldName || !newName || newName.length > 255 || newName.includes(",")) {
            sendPacket(wt, packetManager.notify({ message: 'Invalid particle name.' }));
            return;
          }
          if (oldName === newName) return;
          const existing = await particles.list();
          if (!existing.some((p) => p.name === oldName)) {
            sendPacket(wt, packetManager.notify({ message: `Particle ${oldName} not found.` }));
            return;
          }
          if (existing.some((p) => p.name === newName)) {
            sendPacket(wt, packetManager.notify({ message: `A particle named ${newName} already exists.` }));
            return;
          }

          const counts = await particles.rename(oldName, newName);
          const mapRefs = particleRenamedHere(oldName, newName);
          const looks = await renameInLooks(oldName, newName);
          await looksChangedHere();
          await assetCache.set("npcs", await npcSystem.list());
          for (const key of ["spells", "mounts"]) {
            const list = (await assetCache.get(key)) as any[] | null;
            if (!Array.isArray(list)) continue;
            for (const row of list) if (typeof row?.particles === "string") row.particles = renameInList(row.particles, oldName, newName);
            await assetCache.set(key, list);
          }
          void tellPeers("particle", { renamed: { from: oldName, to: newName } });
          log.info(`Particle renamed by ${currentPlayer.username}: ${oldName} -> ${newName} (npcs ${counts.npcs}, spells ${counts.spells}, mounts ${counts.mounts}, looks ${looks}, map objects ${mapRefs})`);

          const parts = [`Renamed ${oldName} to ${newName}`];
          const refs = counts.npcs + counts.spells + counts.mounts;
          if (refs) parts.push(`updated ${refs} NPC/spell/mount reference(s)`);
          if (looks) parts.push(`updated the look of ${looks} class(es) or subclass(es)`);
          if (mapRefs) parts.push(`${mapRefs} map object(s) still say ${oldName} in their map file: rename it there too`);
          sendPacket(wt, packetManager.notify({ message: parts.join("; ") }));
        } catch (error: any) {
          log.error(`Error renaming particle: ${error.message}`);
          sendPacket(wt, packetManager.notify({ message: 'Error renaming particle.' }));
        }
        break;
      }

      case "LIST_PARTICLES": {
        if (!currentPlayer) return;
        // Only the particle editor and the NPC editor ask for this, and /pe and /ne open them for those they let through.
        if (!currentPlayer.permissions?.some((p: string) => p === "tools.particle_editor" || p === "tools.npc_editor" || p === "tools.*")) return;

        try {
          const particleList = await particles.list();
          sendPacket(wt, packetManager.custom({
            type: "PARTICLE_LIST",
            data: particleList
          }));
        } catch (error: any) {
          log.error(`Error listing particles: ${error.message}`);
          sendPacket(wt, packetManager.notify({
            message: 'Error loading particles.'
          }));
        }
        break;
      }

      case "TEST_PARTICLE": {
        if (!currentPlayer) return;

        const userPermissions = await permissions.get(currentPlayer.username) as string;
        const perms = userPermissions.includes(",") ? userPermissions.split(",") : userPermissions.length ? [userPermissions] : [];
        const hasPermission = perms.includes('server.admin') || perms.includes('server.*');

        if (!hasPermission) {
          return;
        }

        try {
          const { testType, data: testData } = data as { testType: string; data: any };
          log.info(`Particle test by ${currentPlayer.username}: type=${testType}`);

          // Broadcast test particle event to all players in the map, on every node of the region
          const event = {
            testType,
            particle: testData.particle,
            position: testData.position || currentPlayer.location,
            npcId: testData.npcId
          };
          testParticleHere(currentPlayer.location.map, event);
          void tellPeers("test-particle", { map: currentPlayer.location.map, event });
        } catch (error: any) {
          log.error(`Error testing particle: ${error.message}`);
        }
        break;
      }

      case "TILE_ACTIVITY_LIST":
      case "TILE_ACTIVITY_SAVE": {
        // The map editor's Activities tab: what it shows, and its saves (as for tile sounds: server.admin or server.*)
        if (!currentPlayer) return;
        const held = String((await permissions.get(currentPlayer.username)) ?? "").split(",").filter(Boolean);
        if (!tiles.mayMark(held)) {
          if (type === "TILE_ACTIVITY_SAVE") sendPacket(wt, packetManager.notify({ message: "You do not have permission to mark tiles for activities." }));
          return;
        }
        if (type === "TILE_ACTIVITY_SAVE") {
          const saved = await saveTileMarks(data);
          if (!saved.ok) {
            sendPacket(wt, packetManager.notify({ message: saved.message }));
            return;
          }
          log.info(`[Activities] ${currentPlayer.username} marked ${saved.tiles} tile(s).`);
          // every player is told which tiles can be used now
          await tileDataChanged({ kind: "activities" });
        }
        sendPacket(wt, packetManager.tileActivityData(await tileEditorData()));
        break;
      }

      case "MAILBOX_EDITOR_LIST":
      case "MAILBOX_EDITOR_SAVE":
      case "MAILBOX_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these; its answer carries the maps as they stand.
        const result = await mailboxEditor.handleEditorPacket(currentPlayer, type, data, mailboxEditorWorld(currentPlayer));
        if (result.kind === "data") {
          sendPacket(wt, packetManager.mailboxEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: mailboxEditor.DENIED }));
        sendPacket(wt, packetManager.mailboxEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, notes: result.notes, action: type, data: result.data,
        }));
        if (result.changed) {
          // Everyone on the map sees the mailboxes where they now stand, on every node, and every other open editor asks for the maps again.
          await mailboxesChangedHere(result.changed, currentPlayer.username, currentPlayer.id);
          void tellPeers("mailboxes", { map: result.changed, by: currentPlayer.username });
        }
        break;
      }

      case "WORLD_MAP_EDITOR_LIST":
      case "WORLD_MAP_EDITOR_SAVE": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these; its answer carries the maps as they stand.
        const result = await worldMapEditor.handleEditorPacket(currentPlayer, type, data, worldMapEditorWorld(currentPlayer));
        if (result.kind === "data") {
          sendPacket(wt, packetManager.worldMapEditorData(result.data));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: worldMapEditor.DENIED }));
        sendPacket(wt, packetManager.worldMapEditorResult({
          ok: result.ok, errors: result.errors, fields: result.fields, name: result.name, notes: result.notes, action: type, data: result.data,
        }));
        if (result.changed) {
          await worldMapChangedHere(result.changed, currentPlayer.username, currentPlayer.id);
          void tellPeers("world-map", { map: result.changed, by: currentPlayer.username });
        }
        break;
      }

      case "PROFESSION_EDITOR_LIST":
      case "PROFESSION_EDITOR_SAVE_RECIPE":
      case "PROFESSION_EDITOR_DELETE_RECIPE":
      case "PROFESSION_EDITOR_SAVE_STATIONS":
      case "PROFESSION_EDITOR_SAVE_PROFESSION":
      case "PROFESSION_EDITOR_DELETE_PROFESSION":
      case "PROFESSION_EDITOR_SAVE_STATION_KIND":
      case "PROFESSION_EDITOR_DELETE_STATION_KIND":
      case "PROFESSION_EDITOR_SAVE_ACTIVITY":
      case "PROFESSION_EDITOR_RESET_ACTIVITY":
      case "PROFESSION_EDITOR_DELETE_ACTIVITY":
      case "PROFESSION_EDITOR_ADD_ACTIVITY":
      case "PROFESSION_EDITOR_REMOVE_ACTIVITY":
      case "PROFESSION_EDITOR_SPLIT_ACTIVITY":
      case "PROFESSION_EDITOR_SAVE_RULE":
      case "PROFESSION_EDITOR_DELETE_RULE":
      case "PROFESSION_EDITOR_SAVE_AREA":
      case "PROFESSION_EDITOR_DELETE_AREA":
      case "PROFESSION_EDITOR_PREVIEW_AREA": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these; its answer carries the recipes and stations as they stand.
        const result = await professionEditor.handleEditorPacket(currentPlayer, type, data, professionEditorWorld(currentPlayer));
        if (result.kind === "data") {
          sendPacket(wt, packetManager.professionEditorData(result.data));
          break;
        }
        if (result.kind === "preview") {
          sendPacket(wt, packetManager.professionEditorSpots({ spots: result.spots, wanted: result.wanted, note: result.note }));
          break;
        }
        if (result.denied) sendPacket(wt, packetManager.notify({ message: professionEditor.DENIED }));
        sendPacket(wt, packetManager.professionEditorResult({ ok: result.ok, errors: result.errors, fields: result.fields, id: result.id, notes: result.notes, action: type, data: result.data }));
        // What stands in the world first: the editors that ask again are shown it.
        if (result.played) {
          await gathering.areasChanged(currentPlayer.username);
          await tileDataChanged({ kind: "activities" });
        }
        const maps = result.changedMaps ?? [];
        if (maps.length > 0 || result.recipesChanged) {
          // Everyone on the map sees the stations where they now stand, on every node, and every other open editor asks again.
          await craftStationsChangedHere(maps, currentPlayer.username, currentPlayer.id);
          void tellPeers("crafting", { maps, skillsGone: result.skillsGone === true, by: currentPlayer.username });
        }
        break;
      }

      case "ACHIEVEMENT_EDITOR_LIST":
      case "ACHIEVEMENT_EDITOR_SAVE":
      case "ACHIEVEMENT_EDITOR_DELETE": {
        if (!currentPlayer) return;
        // The handler checks permission first, on every one of these, and sends its own answers.
        await achievements.handleEditorPacket(currentPlayer, type, data);
        break;
      }

      case "MAP_OBJECT_OPTIONS": {
        if (!currentPlayer) return;
        sendPacket(wt, packetManager.mapObjectOptions(await mapObjectOptionsFor(await canSaveMaps(currentPlayer.username), async () => {
          const [dungeons, lootTables] = await Promise.all([dungeonDefs.all(), lootTable.list()]);
          return { dungeons, lootTables };
        })));
        break;
      }

      case "LIST_LOOT_TABLES": {
        if (!currentPlayer) return;
        // Only the loot editor window asks for this, and /le opens it for those it lets through.
        if (!lootEditor.canUseEditor(currentPlayer)) return;
        const tables = await lootTable.list();
        sendPacket(wt, packetManager.lootTableList(tables, await lootEditor.itemCatalogue()));
        break;
      }
  }
}
