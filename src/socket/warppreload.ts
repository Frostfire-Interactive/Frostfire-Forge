import log from "../modules/logger";
import { clientMapName, isCopyKey, templateOf } from "../systems/dungeons/copykey";
import { dungeonDefs } from "../systems/dungeons/definitions";
import type { PortalSpot } from "../systems/dungeons/types";
import { setting } from "../systems/gamesettings/store";
import { preloadNpcsAt } from "../systems/npcStreaming";
import { NEAR_LEAVES_AT, arrivalChunks, chunkSizeFor, waysNear, type NearWay } from "../systems/portalpreload";
import playerSystem from "../systems/player";
import { outsideSpot, portalsOn } from "./dungeons";
import { packetManager } from "./packet_manager";
import { mapPropertiesCache, maps, sendPacket } from "./receiver";

/** Where a way leads this player: for a dungeon, its map's entrance (the copy it opens is made from that map). */
async function farSide(way: NearWay, username: string): Promise<PortalSpot | null> {
  if (way.leads === "outside") return outsideSpot(username);
  if (!("dungeonId" in way.leads)) return way.leads;
  const def = await dungeonDefs.get(way.leads.dungeonId);
  return def?.enabled && def.map ? { map: def.map, x: def.entranceX, y: def.entranceY } : null;
}

/** Sends `spot`'s surroundings ahead: the map round it, its tile pictures, and the NPCs there. */
async function sendAhead(player: any, hereMap: string, spot: PortalSpot): Promise<void> {
  const map = spot.map.replace(/\.json$/i, "");
  const live = isCopyKey(map) ? templateOf(map) : map;
  const dest = (maps as MapData[]).find((m) => m.name === `${live}.json` || m.name === live);
  if (!dest?.data) return;
  const data = dest.data as any;
  const tilewidth = data.tilewidth || 32;
  const chunks = arrivalChunks(data, spot.x, spot.y);
  if (chunks.length) {
    sendPacket(player.wt, packetManager.preloadMapChunks({
      mapName: clientMapName(live), chunks, tilewidth, tileheight: data.tileheight || 32, chunkSize: chunkSizeFor(tilewidth),
      width: data.width || 0, height: data.height || 0, tilesets: data.tilesets || [],
      mapVersion: mapPropertiesCache.find((m: any) => m.name === `${live}.json`)?.version || "",
    }));
  }
  // (a dungeon's copy has its own, and those of this map are already on their way)
  if (map === hereMap || map !== live) return;
  await playerSystem.preloadMapCollision(live);
  const npcs = await preloadNpcsAt(player, map, spot.x, spot.y);
  if (npcs.length) sendPacket(player.wt, npcs);
}

/**
 * Sends ahead what lies past every way out near `player` (warps, teleport portals, dungeon portals and a dungeon's way
 * out), once each time they come near one: within the warpPreloadRange setting.
 */
export async function preloadNearWays(player: any): Promise<void> {
  const range = Number(setting("warpPreloadRange")) || 0;
  if (range <= 0 || !player?.wt || !player.location?.position) return;
  const here = String(player.location.map).replace(/\.json$/i, "");
  const warps = mapPropertiesCache.find((m: any) => m.name === `${here}.json`)?.warps;
  const wasNear: Set<string> = player._nearWays ?? new Set();
  const nowNear = new Set<string>();
  const come: NearWay[] = [];
  for (const way of waysNear(warps, portalsOn(here), here, player.location.position, range * NEAR_LEAVES_AT)) {
    const key = `${here}>${way.key}`;
    const known = wasNear.has(key);
    if (!known && way.distance > range) continue;
    nowNear.add(key);
    if (!known) come.push(way);
  }
  // (before anything is waited for: the next scan must not send them again)
  player._nearWays = nowNear;
  for (const way of come) {
    try {
      const spot = await farSide(way, player.username);
      if (spot) await sendAhead(player, here, spot);
    } catch (error) {
      log.warn(`The far side of ${way.key} on ${here} could not be sent ahead: ${error}`);
    }
  }
}
