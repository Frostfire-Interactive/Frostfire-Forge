const PROCESS_STARTED_AT = Date.now() - performance.now();
let lastSessionValidationTime = 0;
const MAX_BUFFER_SIZE = 1024 * 1024 * 1024;
const packetQueue = new Map<string, (() => void)[]>();
import { forgetNpcStream, warmStreamDataWithin } from "../systems/npcStreaming";
import { ensureAreaColumns } from "../systems/creatures/repository";
import { ensureDungeonModes } from "../systems/dungeons/progress";
import { ensureDungeonChoice } from "../systems/dungeons/choice";
import { ensureGearColumn } from "../systems/lootTable";
import { ensureNpcTitleColumn, ensureNpcWalkColumn } from "../systems/npcs";
import { ensureObjectiveAreaColumn } from "../systems/quests/definitions";
import "../utility/validate_config.ts";
import crypto from "crypto";
import { packetManager, regenStatsFrames } from "./packet_manager.ts";
import { packetTypes } from "./types.ts";
import packetReceiver, { watchEventLoop, despawnBatchQueue, clearBatchQueuesForPlayer, clearPlayerTarget, sendAnimationTo, spriteDataCacheReady, teleportPlayerWrapper, removePlayerFromCleanupMaps, removeFromAuthenticationQueues, releaseDraggedBy, startArea, forceStopPlayerMovement, handoffRecheck, sendPacket, loginPrefetch, sendMailNoticeTo } from "./receiver.ts";
import eventEmitter from "node:events";
import { listener } from "../modules/event_bus.ts";
import { Events, setPlayerCombat } from "../systems/events";
import { duelRecordOf, onPlayerDisconnect as leaveDuel, type DuelRecord } from "../systems/duels";
import { pvpFlagExpired, regenTo, manaRegenPercent } from "../systems/regen";
import { setting } from "../systems/gamesettings/store";
const event = new eventEmitter();
import log from "../modules/logger.ts";
import { heldIdFor, shouldHold } from "../systems/logout";
import { saveEveryPlayer } from "./shutdownsave";
import { nearInn } from "./logout_runtime";
import player, { ensureAmbienceColumn, ensureLoginColumns, SESSION_HEARTBEAT_MS } from "../systems/player.ts";
import { ensureCloudsColumn } from "../systems/weather.ts";
import { ensureClassSchema } from "../systems/classes.ts";
import { ensureSubclassSchema } from "../systems/subclasses";
import { loadLooks } from "../systems/classlooks";
import { ensureHealingColumns, ensureResilienceColumn } from "../systems/healingstat";
import { ensureMailSchema } from "../systems/mail.ts";
import auctions, { ensureAuctionPermission, ensureAuctionSchema } from "../systems/auctions.ts";
import { ensureMailboxSchema } from "../systems/mailboxeditor.ts";
import { ensureWorldMapSchema } from "../systems/worldmapeditor.ts";
import { ensureGatheringSchema } from "../systems/gathering/areas.ts";
import { initTiles } from "../systems/activities/tiles";
import { forgetLine } from "./linecast";
import { forgetBar } from "./timingcast";
import { ensureFootprintsSchema } from "../systems/footprints";
import { ensureTileWavesSchema } from "../systems/tilewaves";
import { ensureTileSnowSchema } from "../systems/tilesnow";
import { ensureTileReflectSchema } from "../systems/tilereflect";
import { changedOf, clearChanged, ensureAchievementSchema, forgetRows, markChanged } from "../systems/achievements/store.ts";
import { ensureBuyPriceColumn, ensureHomeItemIcon, ensureItemOptionColumns, ensureSoulboundColumn, ensureSpriteSheetColumn } from "../systems/items.ts";
import { ensureMountEditorPermission } from "../systems/mounteditor.ts";
import { ensureGameSettingsPermission } from "../systems/gamesettingseditor.ts";
import { ensureCutsceneEditorPermission, ensureCutsceneSchema } from "../systems/cutscenes.ts";
import * as cutscenePlayer from "../systems/cutsceneplayer.ts";
import worlds from "../systems/worlds.ts";
import playerCache from "../services/playermanager.ts";
import { hiddenCount } from "./stealthoffline.ts";
import { loadTables, forgetPlayer } from "../services/datacache.ts";
import { ensureInventoryBoundColumn, splitEquipmentStacks } from "../systems/inventory.ts";
import { ensureCraftingSchema } from "../systems/crafting.ts";
import { ensureItemEffectsSchema } from "../systems/itemeffects.ts";
import { ensureActivitySchema } from "../systems/activities/store.ts";
import mapIndex from "../services/mapindex";
import spatialGrid from "../services/spatialgrid.ts";
import layerManager from "../services/layermanager.ts";
import { layerNumberOf } from "../cluster/layerkey.ts";
import { loginFinished, setLoginReporter } from "./loginqueue.ts";
import { onClusterReady } from "../cluster/clusterready";
import gameLoop from "../services/gameloop";
import language from "../systems/language";
import packet from "../modules/packet.ts";
import fs from "node:fs";
import query from "../controllers/sqldatabase";
import { generateKeyPair } from "../modules/cipher.ts";
import { despawnPlayerFromAllAOI, releasePlayerAOI, startAutoPartyLayerSync, startAutoLayerCondensation, findPlayersWithTargetInAOI, relayToMirrorViewers } from "./aoi.ts";
import { loadPlugins, registerAllPlugins, mergePluginSpellsIntoCache } from "../modules/plugin_loader.ts";
import { pluginHandlers, warpInterceptors, packetInterceptors } from "./receiver.ts";
import { startWebTransportServer, TransportConnection, frameLimitFor } from "./transport.ts";
import { checkTicket, nodeTicket, type TicketFields } from "./ticket.ts";
import { clusterEnabled, nodeId, nodeLinkBindHost, nodeLinkBindWarning, nodeLinkHost, nodeLinkPort, regionId } from "../cluster/config.ts";
import { broadcastWorld, deliverToPlayer, isOnline } from "../cluster/deliver.ts";
import { partyMembersOutOfView } from "./partystate.ts";
import { poolsMoved, poolsToConfirm } from "./settledstats.ts";
import { clusterBlocks, clusterNodes, clusterStore, forgetServerOrders, onPlayersLost, peersOnline, startCluster, stopCluster } from "../cluster/index.ts";
import { SettledCount } from "../cluster/census.ts";
import { contactsLost, tellContactsOffline } from "./contacts.ts";
import { dotCredit } from "../cluster/dotcredit.ts";
import { forwardTable } from "../cluster/forwarding.ts";
import { ghosts } from "../cluster/ghosts.ts";
import { walkIdleMsOf, walkOf } from "./arrival.ts";
import { sendHandoffBegin, sendHandoffPrepare, sendHandoffStay } from "./handoffprepare.ts";
import { HandoffGiveUp, playerHandoff, snapshotIdentity, type NodeAddress as HandoffNode } from "../cluster/handoff.ts";
import { SHUTDOWN_DEADLINE_MS, arrivalId, boundedStep, guardedTeleport, spendsTicket } from "../cluster/handoffguards.ts";
import { readyIn as consumableReadyIn, setReadyIn as setConsumableReadyIn } from "../systems/consumables.ts";
import { setWarpReadyIn, warpReadyIn } from "../systems/warpcooldown.ts";
import { packetsInFlight, waitIdle } from "../cluster/inflight.ts";
import { playerGhostRecord } from "../cluster/kinds/players.ts";
import { onLinksAttached } from "../cluster/linkhooks.ts";
import { clearShared } from "../cluster/clearguard.ts";
import { fencedSaves } from "../cluster/ownerepoch.ts";
import { spendTicket } from "../cluster/ticketspend.ts";
import { WebTransportLinks } from "../cluster/wtlinks.ts";
import { createHttpFilter, blockedSegmentsFrom, windowFromSettings } from "../modules/httpfilter.ts";
import { topicBus } from "./topics.ts";
import { WebTransport } from "@lillious-networks/webtransport-bun";
import { ensureLocalCertificate, computeCertificateHash, certificateSupportsPinning, getCertificateStatus, certificateSanHostnames } from "../utility/local_cert.ts";
import { startHttpsServers, getInternalServerOptions } from "../modules/https_servers.ts";

const httpRouteHandlers = new Map<string, (req: Request) => Promise<Response>>();

import * as settings from "../config/settings.json";
import assetCache from "../services/assetCache.ts";
import dots, { setRemoteDotCaster } from "../systems/dots.ts";
import { getModifiersForPlayer } from "../systems/modifiers";
import spellEffects, { getStunsForPlayer, getSlowsForPlayer } from "../systems/spelleffects.ts";
import { forgetSickness, sicknessGivenOf } from "../systems/resurrection.ts";
import { saveLeavingEffects, saveLeavingState } from "./leavesave.ts";
import effectManager from "../services/effectmanager";
import { GatewayClient, resolveUseSSL } from "../modules/gateway-client.ts";
import { isWhitelistEnabled, loadRealmWhitelist, onWhitelistSwitch, whitelistRealm } from "../services/whitelist.ts";
import { countsAsSubscribed, ensureSubscriptionSchema, refreshSubscriptions, subscriptionEndLogsOut, subscriptionsReady, refusal as subscriptionRefusal } from "../systems/subscriptions.ts";
import loot from "../systems/loot";
import creatures from "../systems/creatures";
import gathering from "../systems/gathering";
import { startPlacedChests } from "../systems/placedchestsglue";
import achievements from "../systems/achievements";
import cooldownManager from "../services/cooldownmanager";
import { installUnhandledRejectionHandler } from "../services/unhandled";
import { startDungeonTick } from "./dungeons";
import { startFinder } from "./finder";
import { startBattlegrounds } from "./battlegrounds";
import { startBattleWatch } from "./battlewatch";
import { ensureBattlegrounds } from "../systems/battlegrounds/definitions";
import { backedUpQueues } from "./streamqueue";
installUnhandledRejectionHandler();

// The translation model loads in the background while the server starts, so the first chat line does not wait for it.
language.start();

const _cert = process.env.TLS_CERT_PATH;
const _key = process.env.TLS_KEY_PATH;
const _ca = process.env.TLS_CA_PATH;

const certHostnames = ["localhost", "127.0.0.1", "::1"];
for (const host of [process.env.PUBLIC_HOST, process.env.SERVER_HOST]) {
  const trimmed = host?.trim();
  if (trimmed && !certHostnames.includes(trimmed)) {
    certHostnames.push(trimmed);
  }
}

if (_cert && _key) {
  await ensureLocalCertificate({
    certPath: _cert,
    keyPath: _key,
    caPath: _ca,
    hostnames: certHostnames,
  });
}

let webTransportTls: { certPem: string; keyPem: string } | null = null;

if (_cert && _key && fs.existsSync(_cert) && fs.existsSync(_key)) {
  try {
    const cert = fs.readFileSync(_cert, 'utf-8').replace(/^\uFEFF/, '').trim();
    const key = fs.readFileSync(_key, 'utf-8').replace(/^\uFEFF/, '').trim();
    const ca = _ca && fs.existsSync(_ca) ? fs.readFileSync(_ca, 'utf-8').replace(/^\uFEFF/, '').trim() : '';
    const fullChain = ca ? cert + "\n" + ca : cert;

    webTransportTls = {
      certPem: fullChain,
      keyPem: key,
    };
  } catch (e) {
    log.error(e as string);
  }
}

if (!webTransportTls) {
  log.error(`Attempted to locate certificate and key but failed`);
  log.error(`Certificate: ${_cert || "(TLS_CERT_PATH not set)"}`);
  log.error(`Key: ${_key || "(TLS_KEY_PATH not set)"}`);
  throw new Error("WebTransport requires a TLS certificate and key. Set TLS_CERT_PATH and TLS_KEY_PATH to your certificate files, or run `bun generate-local-cert` to create a local certificate");
}

const localCertHash = computeCertificateHash(webTransportTls.certPem);

const certStatus = getCertificateStatus(webTransportTls.certPem);
if (!certStatus.parseable || certStatus.expired) {
  log.error(`WebTransport TLS certificate is expired or unreadable (valid: ${certStatus.validFrom} -> ${certStatus.validTo}).`);
  log.error(`Clients fail with CERTIFICATE_VERIFY_FAILED until it is renewed. Reissue the certificate (CA-signed setups: renew via your CA or run \`bun renew-lan-cert\`), then restart the server.`);
  throw new Error(`WebTransport TLS certificate expired on ${certStatus.validTo}. Renew the certificate and restart.`);
}
log.info(`WebTransport TLS certificate valid until ${certStatus.validTo} (${certStatus.daysRemaining} days remaining)`);
if ((certStatus.daysRemaining ?? 0) < 3) {
  log.warn(`WebTransport TLS certificate expires in ${certStatus.daysRemaining} days (${certStatus.validTo}). Renew it soon to avoid client handshake failures.`);
}

const certSanHostnames = certificateSanHostnames(webTransportTls.certPem);
const uncoveredHostnames = certHostnames.filter((host) => !certSanHostnames.includes(host));
if (uncoveredHostnames.length > 0) {
  log.warn(`WebTransport TLS certificate does not cover ${uncoveredHostnames.join(", ")} (covers: ${certSanHostnames.join(", ")}). Clients connecting to those addresses will fail. Reissue it with them included (local mkcert setups: \`bun renew-lan-cert ${uncoveredHostnames.map((host) => `--host ${host}`).join(" ")}\`), then restart the server.`);
}
const RateLimitOptions: RateLimitOptions = {

  maxRequests: settings?.packetRatelimit?.maxRequests || 2000,

  time: settings?.packetRatelimit?.time || 2000,

  maxWindowTime: settings?.packetRatelimit?.maxWindowTime || 1000,
};

if (settings?.packetRatelimit?.enabled) {
  log.success(`Rate limiting enabled for connections`);
} else {
  log.warn(`Rate limiting is disabled for connections`);
}

const connections = new Set<Identity>();

const ClientRateLimit = new Map<string, ClientRateLimit>();

const keyPair = await generateKeyPair(process.env.RSA_PASSPHRASE);

await ensureSubscriptionSchema();
await ensureAmbienceColumn();
// The weather table's clouds column (the Weather Editor's Clouds field), the same way.
await ensureCloudsColumn();
// The accounts columns every login reads (token_expires, twofa_pending, email_verified), the same way.
await ensureLoginColumns();
// Other realms on this database refuse a login of an account this realm holds while this keeps vouching for it.
setInterval(() => {
  player.markSessionsHeld().catch((error) => log.warn(`Sessions could not be marked as held: ${error}`));
}, SESSION_HEARTBEAT_MS).unref();
// The classes table and accounts.class_id (characters), the same way.
await ensureClassSchema();
// The subclass tables and characters.subclass_id, the same way.
await ensureSubclassSchema();
await loadLooks();
// The Healing stat of items, stats and classes, the same way: before anyone can log in.
await ensureHealingColumns();
await ensureResilienceColumn();
// The mail table, the same way.
await ensureMailSchema();
// The auctions table and npcs.auctioneer, the same way.
if (!(await ensureAuctionSchema())) log.error("[Auctions] The auction tables are not in place: the auction house will not work until they are.");
// The admin.auction permission, so staff can be granted it.
await ensureAuctionPermission();
// A seller online, on this server or another, is told the item of a listing that ran out came back by mail.
listener.on(Events.AUCTION_EXPIRED, ({ auction }) => {
  sendMailNoticeTo(auction?.seller, true).catch((error) => log.error(`[Auctions] The seller of auction ${auction?.id} could not be told: ${error}`));
});
// Listings past their time are settled every minute, on every server: the guarded change settles each one once.
// A sweep still running is not started again (auctions.sweep).
setInterval(() => {
  auctions.sweep().catch((error) => log.error(`[Auctions] The auction sweep failed: ${error}`));
}, 60_000).unref();
// The mailboxes placed by hand (/mailbox), the same way.
await ensureMailboxSchema();
// The places named on world maps (/worldmap), the same way.
await ensureWorldMapSchema();
// npcs.subname (an NPC's title), the same way.
await ensureNpcTitleColumn();
await ensureAreaColumns();
// The dungeon modes (dungeons, creature_templates and creature_abilities) and what characters did in them, the same way.
await ensureDungeonModes();
// The difficulty and raid size that characters and parties go in with, the same way.
await ensureDungeonChoice();
await ensureBattlegrounds();
await ensureGearColumn();
await ensureNpcWalkColumn();
// quest_objectives.target_map (a kill or collect objective's area), the same way.
await ensureObjectiveAreaColumn();
// The gathering areas (/professions), the same way.
await ensureGatheringSchema();
// The footprints set on tiles (the map editor's Footprints tab), the same way.
await ensureFootprintsSchema();
// The tiles set to wave in the wind (the map editor's Wave tab), the same way.
await ensureTileWavesSchema();
// The tiles snow settles on (the map editor's Snow tab), the same way.
await ensureTileSnowSchema();
// The tiles that reflect (the map editor's Reflect tab), the same way.
await ensureTileReflectSchema();
// The achievements (/achievements) and each player's progress, the same way: before the table caches are read.
await ensureAchievementSchema();
// items.soulbound, the same way: before the items are read.
await ensureSoulboundColumn();
// items.binding, sellable and teaches_recipe (crafting), effect_seconds and effect_group, the same way.
await ensureItemOptionColumns();
// The effects of items each character has.
await ensureItemEffectsSchema();
// items.buy_price, the same way.
await ensureBuyPriceColumn();
// inventory.bound (a copy bound to its owner), the same way: before any inventory is read.
await ensureInventoryBoundColumn();
// The crafting recipes, what each character has learned, and where the stations stand.
await ensureCraftingSchema();
// The activities professions are practiced by and their rule sets: after the gathering areas and recipes they are first made from.
await ensureActivitySchema();
// items.sprite_sheet, the same way.
await ensureSpriteSheetColumn();
// The mount editor's permission, so it can be granted from the list of permissions.
await ensureMountEditorPermission();
await ensureGameSettingsPermission();
await ensureCutsceneSchema();
await ensureCutsceneEditorPermission();
// The home item's icon, when it has none: before the items are read.
await ensureHomeItemIcon();
await loadTables();
// Worn equipment no longer stacks: a stack made before is split into a row per copy (none on later starts).
await splitEquipmentStacks();
await refreshSubscriptions();

const realmId = whitelistRealm();

// Turned on later (/whitelist on, the control panel), the usernames are loaded then.
if (isWhitelistEnabled()) {
  loadRealmWhitelist()
    .then((size) => {
      if (size > 0) {
        log.success(`Loaded ${size} whitelisted usernames for realm ${realmId} from database`);
      } else {
        log.warn(`Whitelist enabled but no usernames found for realm ${realmId}`);
      }
    })
    .catch((error: any) => {
      log.error(`Failed to load whitelist from database: ${error}`);
    });
}

await spriteDataCacheReady;

// Parse allowed CORS origins from environment variable
const ALLOWED_ORIGINS = (process.env.CORS_ALLOWED_ORIGINS || "").split(",").filter(o => o.trim());
const ALLOWED_METHODS = "GET,POST";
const ALLOWED_HEADERS = "Content-Type,Authorization";

// Warn if CORS origins are not configured
if (ALLOWED_ORIGINS.length === 0) {
  log.warn("CORS_ALLOWED_ORIGINS environment variable is not set - cross-origin requests will be blocked");
}

// Helper function to get CORS headers
function getCORSHeaders(requestOrigin: string | null): Record<string, string> {
  if (!requestOrigin) {
    return {};
  }

  // Check if the request origin is in the allowed list
  const isAllowed = ALLOWED_ORIGINS.some(origin => {
    const cleanOrigin = origin.trim();
    if (cleanOrigin === "*") return true;
    return cleanOrigin === requestOrigin;
  });

  if (!isAllowed) {
    return {};
  }

  return {
    "Access-Control-Allow-Origin": requestOrigin,
    "Access-Control-Allow-Methods": ALLOWED_METHODS,
    "Access-Control-Allow-Headers": ALLOWED_HEADERS,
    "Access-Control-Max-Age": "3600"
  };
}

const gamePort = parseInt(process.env.WEBSRV_PORTSSL || process.env.GAME_PORT || "3000");
// The port players reach WebTransport on, when a host port is mapped to the game port (the Docker test stack): advertised to the gateway and the cluster
const publicGamePort = parseInt(process.env.PUBLIC_GAME_PORT || "") || gamePort;
const httpInternalPort = parseInt(process.env.WEBSRV_INTERNAL_PORT || "3002");

Bun.serve({
  hostname: "127.0.0.1",
  port: httpInternalPort,
  reusePort: true,
  development: false,
  ...getInternalServerOptions(_cert!, _key!, _ca),
  fetch(req) {
    const url = new URL(req.url, `http://${req.headers.get("host")}`);
    const requestOrigin = req.headers.get("origin");

    // Return 200 OK
    if (url.pathname === "/status" && req.method === "GET") {
      return new Response(JSON.stringify({ status: "ok" }));
    }

    if (url.pathname === "/creature-stats" && req.method === "GET") {
      if (!holdsServerKey(req)) return new Response("Unauthorized", { status: 401 });
      const snapshot = creatures.stats();
      if (url.searchParams.get("reset") === "1") creatures.resetStats();
      return new Response(JSON.stringify(snapshot), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (req.method === "OPTIONS") {
      const corsHeaders = getCORSHeaders(requestOrigin);

      if (Object.keys(corsHeaders).length === 0) {
        // Origin not allowed
        return new Response(null, { status: 403 });
      }

      return new Response(null, {
        status: 204,
        headers: corsHeaders
      });
    }

    if (url.pathname === "/ping" && req.method === "GET") {
      const corsHeaders = getCORSHeaders(requestOrigin);

      return new Response(JSON.stringify({ pong: Date.now() }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          ...corsHeaders
        }
      });
    }

    if (url.pathname === "/wt-cert-hash" && req.method === "GET") {
      const corsHeaders = getCORSHeaders(requestOrigin);
      const headers = {
        "Content-Type": "application/json",
        ...corsHeaders
      };

      if (!certificateSupportsPinning(webTransportTls!.certPem)) {
        return new Response(JSON.stringify({ error: "Certificate is not suitable for pinning" }), {
          status: 404,
          headers
        });
      }

      return new Response(JSON.stringify({
        algorithm: "sha-256",
        value: localCertHash,
      }), {
        status: 200,
        headers
      });
    }

    // The start area the gateway's character page pans over: the default map and the spawn, no player or creature.
    if (url.pathname === "/start-area" && req.method === "GET") {
      const area = startArea();
      return new Response(JSON.stringify(area ?? { error: "The start map is not loaded" }), {
        status: area ? 200 : 404,
        headers: { "Content-Type": "application/json", "Cache-Control": "no-cache", ...getCORSHeaders(requestOrigin) },
      });
    }

    const routeKey = `${req.method}:${url.pathname}`;
    const httpHandler = httpRouteHandlers.get(routeKey);
    if (httpHandler) {
      return httpHandler(req);
    }

    return new Response("Not found", { status: 404 });
  },
});

const securityCfgPath = new URL("../config/security.cfg", import.meta.url);
let blockedSegments: string[] = [];
try {
  if (fs.existsSync(securityCfgPath)) blockedSegments = blockedSegmentsFrom(fs.readFileSync(securityCfgPath, "utf8"));
} catch (error) {
  log.warn(`security.cfg could not be read, so no path is blocked: ${error}`);
}
const httpFilter = createHttpFilter({
  enabled: (settings as any)?.webserverRatelimit?.enabled !== false,
  windowMs: windowFromSettings((settings as any)?.webserverRatelimit?.windowMs),
  max: Number((settings as any)?.webserverRatelimit?.max) || 500,
  blockedSegments,
});

/** Whether a request carries the server's GATEWAY_AUTH_KEY as a bearer token, compared in constant time. */
function holdsServerKey(req: Request): boolean {
  const key = process.env.GATEWAY_AUTH_KEY;
  const given = (req.headers.get("authorization") || "").match(/^Bearer\s+(.+)$/i)?.[1];
  if (!key || !given) return false;
  const a = crypto.createHash("sha256").update(given).digest();
  const b = crypto.createHash("sha256").update(key).digest();
  return crypto.timingSafeEqual(a, b);
}

const httpServers = startHttpsServers({
  name: "Game Server",
  sslEnabled: process.env.HTTP_USE_SSL === "true",
  httpPort: parseInt(process.env.WEBSRV_PORT || "") || gamePort,
  httpsPort: gamePort,
  internalPort: httpInternalPort,
  certPath: _cert,
  keyPath: _key,
  caPath: _ca,
  http3: false,
  log,
  filterRequest: (req, ip) => httpFilter(req, ip),
});

function validateConnectionToken(fields: TicketFields): { account: string; origin: string } | null {
  const sharedSecret = process.env.GATEWAY_GAME_SERVER_SECRET;
  if (!sharedSecret) {
    log.error("GATEWAY_GAME_SERVER_SECRET environment variable is not set");
    return null;
  }
  const cluster = clusterEnabled();
  const checked = checkTicket(fields, sharedSecret, ALLOWED_ORIGINS, Date.now(), cluster ? nodeId() : "", cluster);
  if (!checked.ok) {
    log.warn(`Connection attempt refused: ${checked.reason}`);
    return null;
  }
  return { account: checked.account, origin: checked.origin };
}

function onTransportOpen(connection: TransportConnection) {
  const id = connection.data.id;
  const store = clusterStore();
  const token = String(connection.data.ticketToken ?? "");
  connection.data.ticketSpent = spendsTicket(store, token)
    ? spendTicket(store, token, Number(connection.data.ticketExpiresAt) || 0)
    : null;

  connections.add({ id, useragent: connection.data.useragent, chatDecryptionKey: connection.data.chatDecryptionKey });
  packetQueue.set(id, []);
  listener.emit("onConnection", id);

  if (settings?.packetRatelimit?.enabled) {
    ClientRateLimit.set(id, {
      id,
      requests: 0,
      rateLimited: false,
      time: null,
      windowTime: 0,
    });
  }

  connection.subscribe("CONNECTION_COUNT");
  connection.subscribe("BROADCAST");
  connection.subscribe("DISCONNECT_PLAYER");

  const timeout = connection.data.useragent.includes("iPhone") || connection.data.useragent.includes("iPad") || connection.data.useragent.includes("Macintosh") ? 1000 : 0;

  setTimeout(() => {
    broadcastConnectionCount();
    if (clusterEnabled() && !connection.data.ticketSpent) sendPacket(connection, [connectionCountPacket(onlineCount())]);
  }, timeout);
}

let lastConnectionCountBroadcast = 0;
let connectionCountDirty = false;
const settledOnline = new SettledCount();

/** Everyone connected to the game: this node's connections and, in a cluster, the players on the region's other nodes. */
function onlineCount(): number {
  return connections.size + peersOnline();
}

function connectionCountPacket(count: number) {
  return packet.encode(JSON.stringify({
    type: "CONNECTION_COUNT",
    data: count,
  }));
}

function publishConnectionCount(count: number) {
  topicBus.publishBestEffort("CONNECTION_COUNT", connectionCountPacket(count));
}

function broadcastConnectionCount() {
  // A cluster's count goes out from the timer below, once it has settled.
  if (clusterEnabled()) return;

  const now = Date.now();
  if (now - lastConnectionCountBroadcast < 500) {
    connectionCountDirty = true;
    return;
  }

  lastConnectionCountBroadcast = now;
  connectionCountDirty = false;
  publishConnectionCount(onlineCount());
}

setInterval(() => {
  if (clusterEnabled()) {
    const count = settledOnline.next(onlineCount(), Date.now());
    if (count !== null) publishConnectionCount(count);
    return;
  }
  if (connectionCountDirty) broadcastConnectionCount();
}, 1000);

let lastStreamQueueLogAt = 0;
/** The queues over the line at the last look: one over it twice, and not draining, is backed up (streamqueue.ts). */
let queuesOverLine = new Map<string, number>();
setInterval(() => {
  const now: Array<{ id: string; bytes: number }> = [];
  for (const playerData of Object.values(playerCache.list())) {
    const wt = playerData.wt;
    if (!wt || wt.readyState !== 1) continue;
    now.push({ id: String(playerData.id), bytes: wt.bufferedAmount });
  }
  const { backedUp, over } = backedUpQueues(queuesOverLine, now);
  queuesOverLine = over;
  if (backedUp.length > 0) {
    const at = Date.now();
    if (at - lastStreamQueueLogAt > 60000) {
      lastStreamQueueLogAt = at;
      log.warn(
        `[StreamQueue] ${backedUp.length} connection(s) with backed-up stream queues (max ${Math.round(backedUp[0].bytes / 1024)}KB): ` +
        backedUp.slice(0, 5).map((p) => `${p.id}=${Math.round(p.bytes / 1024)}KB`).join(", ")
      );
    }
  }
}, 10000);

/**
 * A lost connection: the character stays in the world (held) until the disconnect hold and its combat are over, so a
 * closed tab is no way out of a fight. A close this node chose, or one inside an inn, leaves at once.
 */
async function holdOrLeave(connection: TransportConnection, id: string): Promise<void> {
  const p = playerCache.get(id);
  try {
    const hold = !!p && setting("disconnectHoldSeconds") > 0 && shouldHold({
      closedByServer: connection.endedByServer || !!p.handoff || !!connection.data?.handedOff,
      nearInn: await nearInn(p),
      finishedLogout: !!p.finishedLogout,
    });
    // Still the same session: a reconnect that took the character back meanwhile has a connection of its own.
    if (hold && playerCache.get(id) === p && p.wt === connection) {
      // The ticket account binding: a reconnect of the same account takes this character back (transport heldIdFor).
      p.held = { since: Date.now(), account: String(connection.data?.ticketAccount ?? "") };
      p.loggingOut = undefined;
      gameLoop.unregisterMovingPlayer(id);
      await forceStopPlayerMovement(p);
      log.info(`[Hold] ${p.username} lost the connection and is held in the world`);
      return;
    }
  } catch (error) {
    log.error(`The character of connection ${id} could not be held, so it leaves: ${error}`);
  }
  listener.emit("onDisconnect", { id, reason: "player_left" });
}

function onTransportClose(connection: TransportConnection) {
  // A login closed before it was sent into the world (refused, or the player left) is done for the login queue too.
  loginFinished(connection);
  const id = connection.data.id;
  if (!id) return;

  packetQueue.delete(id);

  let clientToDelete;
  for (const client of connections) {
    if (client.id === id) {
      clientToDelete = client;
      break;
    }
  }

  if (clientToDelete) {
    const deleted = connections.delete(clientToDelete);
    if (deleted) {
      void holdOrLeave(connection, id);

      broadcastConnectionCount();
      connection.unsubscribe("CONNECTION_COUNT");
      connection.unsubscribe("BROADCAST");
      connection.unsubscribe("DISCONNECT_PLAYER");

      ClientRateLimit.delete(id);
    }
  }
}

const PROCESS_IMMEDIATELY = new Set(["MOVEXY", "STATS", "SERVER_TIME", "ANIMATION", "HANDOFF_GAP"]);

const MSG_PROFILE = process.env.BENCHMARK_PROFILE === "1" || process.env.BENCHMARK_PROFILE === "true";
const msgProf: Record<string, { n: number; ms: number }> = {};
if (MSG_PROFILE) {
  setInterval(() => {
    const parts = Object.entries(msgProf)
      .sort((a, b) => b[1].ms - a[1].ms)
      .map(([t, v]) => `${t}=${v.n}/${v.ms.toFixed(0)}ms`)
      .join(" ");
    log.info(`[profile:inbound] ${parts || "(none)"}`);
    for (const k of Object.keys(msgProf)) delete msgProf[k];
  }, 5000).unref();
}

function onTransportMessage(connection: TransportConnection, message: string) {
  const _mp0 = MSG_PROFILE ? performance.now() : 0;
  let _mpType = "?";
  try {
    if (!connection.data?.id || !message) return;

    // Before the parse: a packet larger than this player may send is not read at all.
    if (message.length > frameLimitFor(playerCache.get(connection.data.id), MAX_FRAME_BYTES, !!(settings as any)?.webtransport?.benchmarkenabled)) {
      connection.close(1009, "Message too large");
      return;
    }

    const parsedMessage = JSON.parse(message);
    const packetType = parsedMessage?.type;
    _mpType = packetType || "?";

    if (settings?.packetRatelimit?.enabled) {
      const client = ClientRateLimit.get(connection.data.id);
      if (client) {
        if (client.rateLimited) return;

        client.requests++;
        if (client.requests >= RateLimitOptions.maxRequests) {
          client.rateLimited = true;
          client.time = Date.now();
          log.debug(`Client with id: ${connection.data.id} is rate limited`);
          connection.send(
            packet.encode(
              JSON.stringify({ type: "RATE_LIMITED", data: "Rate limited" })
            )
          );
          return;
        }
      }
    }

    const activePlayer = playerCache.get(connection.data.id);
    if (activePlayer) {
      activePlayer.lastUpdated = performance.now();
    }

    if (PROCESS_IMMEDIATELY.has(packetType)) {
      packetReceiver(null, connection, message, parsedMessage);
      return;
    }

    handleBackpressure(connection as any, () => packetReceiver(null, connection, message, parsedMessage));
  } catch (e) {
    log.error(e as string);
  } finally {
    if (MSG_PROFILE) {
      const rec = msgProf[_mpType] ?? (msgProf[_mpType] = { n: 0, ms: 0 });
      rec.n++;
      rec.ms += performance.now() - _mp0;
    }
  }
}

/** The largest frame the server takes from anyone (webtransport.maxPayloadMB): players get less, see frameLimitFor. */
const MAX_FRAME_BYTES = 1024 * 1024 * (((settings as any)?.webtransport?.maxPayloadMB) || 1);

const NO_RATE_LIMIT = Number.MAX_SAFE_INTEGER;

const handshakeLimitsDisabled = process.env.WT_HANDSHAKE_RATE_LIMIT_DISABLED === "true";

const webTransportRateLimits = {
  handshakesPerSec: handshakeLimitsDisabled
    ? NO_RATE_LIMIT
    : (settings as any)?.webtransport?.rateLimits?.handshakesPerSec ?? 1000,
  handshakesBurst: handshakeLimitsDisabled
    ? NO_RATE_LIMIT
    : (settings as any)?.webtransport?.rateLimits?.handshakesBurst ?? 2000,
  handshakesBurstPerPrefix: handshakeLimitsDisabled
    ? NO_RATE_LIMIT
    : (settings as any)?.webtransport?.rateLimits?.handshakesBurstPerPrefix ?? 500,
  streamsPerSec: (settings as any)?.webtransport?.rateLimits?.streamsPerSec ?? 2000,
  streamsBurst: (settings as any)?.webtransport?.rateLimits?.streamsBurst ?? 4000,
  datagramsPerSec: (settings as any)?.webtransport?.rateLimits?.datagramsPerSec ?? 500000,
  datagramsBurst: (settings as any)?.webtransport?.rateLimits?.datagramsBurst ?? 200000,
  datagramsPerSecPerConnection: (settings as any)?.webtransport?.rateLimits?.datagramsPerSecPerConnection ?? 240,
  datagramsBurstPerConnection: (settings as any)?.webtransport?.rateLimits?.datagramsBurstPerConnection ?? 480,
  maxConcurrentStreams: (settings as any)?.webtransport?.rateLimits?.maxConcurrentStreams ?? 16,
};

const serverHost = process.env.SERVER_HOST || "localhost";
const publicHost = process.env.PUBLIC_HOST || serverHost;

/** The live nodes' addresses, read every 2 s while the links are up: a handoff finds its target without a store read. */
const nodeAddresses = new Map<string, HandoffNode>();
/** Whether the link hook is running: a read that ends after it stopped leaves the addresses empty. */
let nodeAddressesLive = false;

let nodeAddressesRead: Promise<void> | null = null;

/** Reads the live nodes' addresses again; a read already running is shared. */
function refreshNodeAddresses(): Promise<void> {
  nodeAddressesRead ??= readNodeAddresses().finally(() => { nodeAddressesRead = null; });
  return nodeAddressesRead;
}

async function readNodeAddresses(): Promise<void> {
  try {
    const live = (await clusterNodes()?.live()) ?? [];
    if (!nodeAddressesLive) return;
    nodeAddresses.clear();
    for (const n of live) {
      nodeAddresses.set(n.nodeId, { nodeId: n.nodeId, publicHost: n.publicHost, port: n.port, wtPort: n.wtPort, useSSL: n.useSSL });
    }
  } catch (error) {
    log.warn(`Node addresses not refreshed (the last ones are kept): ${error}`);
  }
}

/** Whether a connection of this node has `id` open. */
function connectionOpen(id: string): boolean {
  for (const client of connections) if (String(client.id) === id) return true;
  return false;
}

export function handoffState(p: any): {
  dots: any[]; barriers: any[]; stuns: any[]; slows: any[]; modifiers: any[];
  cooldowns: Record<string, number>;
  lockoutMs: number;
  sickUntil: number;
  /** What the sickness was given with, so the new node does not apply the settings as they are now. */
  sickGiven?: { durationMs: number; healthMult: number; statMult: number };
  deadState: 0 | 1 | 2;
  corpse: any | null;
  combat: boolean;
  lastAttackAgoMs: number | null;
  mounted: boolean;
  mount_type: string | null;
  /** The size /zoom draws them at, or undefined for the usual one. */
  bodySize: number | undefined;
  /** The shared consumable cooldown left (ms, 0 when ready): the arrival sets it with consumables' setReadyIn. */
  consumableReadyIn: number;
  /** The warp cooldown left (ms, 0 when ready): the arrival sets it with warpcooldown's setWarpReadyIn. */
  warpReadyIn: number;
  /** The direction the player is walking (one of the eight), or null when they stand: the new node goes on walking. */
  walk: string | null;
  /** How long that walk has not stepped (ms): the drain stopped the mover, and the new node makes the time up. */
  walkIdleMs: number;
  /** The player's pose revision (socket/posedgram.ts): the new node counts on from it, so it never sends a lower one. */
  poseRev: number;
  /** The cutscene the player is watching, or null: the new node takes the session over. */
  cutscene: cutscenePlayer.CarriedScene | null;
  /** The chain of cutscenes moving the player to the new node, or null: its next scene begins there. */
  cutsceneChain: cutscenePlayer.CarriedChain | null;
  /** The duel the player is in, or null: the new node holds a copy of it from the moment they arrive. */
  duel: DuelRecord | null;
} {
  const id = String(p.id);
  const now = performance.now();
  const cooldowns: Record<string, number> = {};
  for (const [spellId, end] of Object.entries(cooldownManager.getActiveCooldowns(p.username))) {
    const left = Math.round(Number(end) - now);
    if (left > 0) cooldowns[spellId] = left;
  }
  const lockout = cooldownManager.getLockout(p.username);
  return {
    dots: dots.getPlayerDots(id) || [],
    barriers: Array.isArray(p.barriers) ? p.barriers : [],
    stuns: getStunsForPlayer(id) || [],
    slows: getSlowsForPlayer(id) || [],
    modifiers: getModifiersForPlayer(id) || [],
    cooldowns,
    lockoutMs: lockout > now ? Math.round(lockout - now) : 0,
    sickUntil: Number(p.resurrectionSickUntil) || 0,
    sickGiven: Number(p.resurrectionSickUntil) > Date.now() ? sicknessGivenOf(p) : undefined,
    deadState: p.isGhost ? 2 : p.isDead ? 1 : 0,
    corpse: p.corpse ?? null,
    combat: !!p.combat,
    lastAttackAgoMs: typeof p.last_attack === "number" ? Math.max(0, Math.round(now - p.last_attack)) : null,
    mounted: !!p.mounted,
    mount_type: p.mount_type ?? null,
    bodySize: p.bodySize,
    consumableReadyIn: consumableReadyIn(p.username),
    warpReadyIn: warpReadyIn(p.username),
    walk: walkOf(p),
    walkIdleMs: walkIdleMsOf(p, now),
    poseRev: Number.isSafeInteger(p.poseRev) && p.poseRev > 0 ? p.poseRev : 0,
    cutscene: cutscenePlayer.carriedScene(p),
    cutsceneChain: cutscenePlayer.carriedChain(p),
    duel: duelRecordOf(p.id),
  };
}

function releaseHandedOff(p: any): void {
  const id = String(p.id);
  const lower = String(p.username || "").toLowerCase();
  // First: from here on playerCache.set refuses the player, and presence holds its directory entry.
  p.handedOff = true;
  if (p.wt?.data) p.wt.data.handedOff = true;
  const steps: Array<[string, () => void]> = [
    ["clean up its state", () => {
      try {
        cleanupPlayerState(p, { despawn: false });
      } finally {
        const removals: Array<[string, () => void]> = [
          ["player cache", () => { if (playerCache.get(id) === p) playerCache.remove(id); }],
          ["map index", () => mapIndex.removePlayer(id)],
          ["spatial grid", () => spatialGrid.removePlayer(id)],
          ["layer", () => layerManager.removePlayerFromLayer(id)],
        ];
        for (const [where, remove] of removals) {
          try {
            remove();
          } catch (error) {
            log.error(`Handoff release of ${p.username}: not removed from the ${where}: ${error}`);
          }
        }
      }
    }],
    // The login path restores these by username: a later login here must not find stale copies.
    ["drop its cooldowns", () => cooldownManager.removePlayer(p.username)],
    ["drop its saved effects", () => {
      if (!lower) return;
      effectManager.saveDots(lower, []);
      effectManager.saveBarriers(lower, []);
      effectManager.saveStuns(lower, []);
      effectManager.saveSlows(lower, []);
      effectManager.saveModifiers(lower, []);
    }],
    ["forget its sickness", () => forgetSickness(p)],
    // It travels in the snapshot (consumableReadyIn): a hand-back here must not find the old one.
    ["drop its consumable cooldown", () => setConsumableReadyIn(p.username, 0)],
    ["drop its warp cooldown", () => setWarpReadyIn(p.username, 0)],
    // It travels in the snapshot too: this node's clock must not end the scene the next node goes on with.
    ["drop its cutscene", () => cutscenePlayer.clear(p)],
    ["close its creature editor", () => creatures.closeEditorFor(id)],
    ["forget its creatures", () => creatures.sync.forget(id)],
    ["forget its gathering nodes", () => gathering.sync.forget(id)],
    ["take in its line", () => forgetLine(id)],
    ["end its timing bar", () => forgetBar(id)],
    ["release whom it drags", () => releaseDraggedBy(p.id)],
    ["clear its login queues", () => {
      if (p.wt?.data?.connectionToken) removeFromAuthenticationQueues(String(p.wt.data.id || p.id), p.wt.data.connectionToken);
    }],
  ];
  for (const [what, step] of steps) {
    try {
      step();
    } catch (error) {
      log.error(`Handoff release of ${p.username}: could not ${what}: ${error}`);
    }
  }
}

async function saveHandedOff(p: any): Promise<void> {
  try {
    // A warp hands off with the location already set to the destination (Task 14): the count it leaves is the old map's.
    await worlds.adjustPlayerCount(p?.handoffFromMap || p?.location?.map || "", -1);
  } catch (error) {
    log.error(`[WorldsFetchError] Failed to update world player count: ${error}`);
  }
  if (!p.isGuest && fencedSaves(p)) {
    const taken = takeAchievementProgress(p.username);
    let owned: boolean | null = null;
    try {
      if (p.location) {
        const saved = await player.saveFenced(p, p.ownerEpoch, p.stats ?? null, p.location);
        if (saved === "fenced") log.info(`[Save] ${p.username} was not saved at handoff: another node owns the player now`);
        owned = saved === "saved";
      }
    } finally {
      await settleFencedLeave(p, owned, taken);
    }
    return;
  }
  try {
    // Achievement progress since the last save tick, as a disconnect's PLAYER_DISCONNECT would flush it.
    await achievements.onLeave({ player: p });
  } catch (error) {
    log.error(`Handoff of ${p?.username}: achievement progress not flushed: ${error}`);
  }
  if (!p.isGuest) {
    if (p.stats) await player.setStats(p, p.stats);
    if (p.id && p.location) await player.setLocation(p.id, p.location.map, p.location.position, p);
  }
}

export async function saveKickedPlayer(p: any): Promise<void> {
  if (!p || p.isGuest) return;
  p.leftByKick = true;
  // (their duel ends before they are saved, as at a disconnect below)
  leaveDuel(p.id);
  saveLeavingEffects(p);
  loot.scheduleCleanup(p.username);
  if (fencedSaves(p)) {
    const taken = takeAchievementProgress(p.username);
    let owned: boolean | null = null;
    try {
      if (p.location) {
        const saved = await player.saveFenced(p, p.ownerEpoch, p.stats ?? null, p.location);
        if (saved === "fenced") log.info(`[Save] ${p.username} was not saved at kick: another node owns the player now`);
        owned = saved === "saved";
      }
    } finally {
      await settleFencedLeave(p, owned, taken);
    }
    return;
  }
  try {
    // Achievement progress since the last save tick, as a disconnect's PLAYER_DISCONNECT flushes it.
    await achievements.onLeave({ player: p });
  } catch (error) {
    log.error(`Kick of ${p?.username}: achievement progress not flushed: ${error}`);
  }
  await saveLeavingState(p, false);
}

export function leaveKickedPlayer(p: any): void {
  if (!p || p.kickLeft) return;
  p.kickLeft = true;
  p.leftByKick = true;
  listener.emit(Events.PLAYER_DISCONNECT, { player: p });
}

function takeAchievementProgress(username: string): Map<number, number> {
  const taken = changedOf(username);
  for (const id of taken.keys()) clearChanged(username, id);
  return taken;
}

async function settleFencedLeave(p: any, owned: boolean | null, taken: Map<number, number>): Promise<void> {
  const username = String(p?.username ?? "");
  if (!username) return;
  const live = playerCache.getByUsername(username);
  const newerHere = !!live && String(live.id) !== String(p.id);
  if (owned !== false || newerHere) {
    const since = changedOf(username);
    for (const [id, progress] of taken) markChanged(username, id, Math.max(progress, since.get(id) ?? 0));
    try {
      await achievements.onLeave({ player: p });
    } catch (error) {
      log.error(`Leave of ${username}: achievement progress not flushed: ${error}`);
    }
    return;
  }
  // Anything counted since the take is dropped with it.
  takeAchievementProgress(username);
  const lower = username.toLowerCase();
  const drops: Array<[string, () => unknown]> = [
    ["achievement rows", () => forgetRows(username)],
    ["saved effects", () => {
      effectManager.saveDots(lower, []);
      effectManager.saveBarriers(lower, []);
      effectManager.saveStuns(lower, []);
      effectManager.saveSlows(lower, []);
      effectManager.saveModifiers(lower, []);
    }],
    ["sickness", () => forgetSickness(p)],
  ];
  for (const [what, drop] of drops) {
    try {
      await drop();
    } catch (error) {
      log.error(`Leave of ${username}: the ${what} kept here were not dropped: ${error}`);
    }
  }
  log.info(`[Save] ${username}'s achievement progress, effects and sickness were dropped here: another node owns the player now`);
}

const HANDOFF_IDLE_MS = 6_000;

const STOP_MS = 3_000;

const UNREGISTER_MS = 2_000;

// Registered at load, before startCluster below runs the hooks; it runs only when startCluster attaches the links.
onLinksAttached((ctx) => {
  const secret = process.env.GATEWAY_GAME_SERVER_SECRET || "";
  playerHandoff.start({
    calls: ctx.calls,
    ghosts,
    self: ctx.self,
    ownerAt: ctx.ownerAt,
    now: Date.now,
    player: (id) => playerCache.get(String(id)) ?? null,
    playerByUsername: (username) => playerCache.getByUsername(username) ?? null,
    // Called once the target has said yes (a warp: first), so the player has walked until now.
    drain: async (p, ms) => {
      gameLoop.unregisterMovingPlayer(p.id);
      // A packet still running would be copied half done: the handoff is given up (and tried again soon).
      if (!(await waitIdle(String(p.id), ms))) throw new HandoffGiveUp(`packets still running after ${ms} ms (${packetsInFlight(String(p.id))} in flight)`);
      // A move that was running when the drain began may have registered the mover again before it ended.
      gameLoop.unregisterMovingPlayer(p.id);
    },
    recheck: handoffRecheck,
    // The client is told where the next node is (or to drop the session it opened for it).
    prepare: (p, node) => sendHandoffPrepare(p.wt, node),
    // The client walks the player on from the drain (this node sends no more steps), and stops if the handoff is given up.
    begin: (p) => sendHandoffBegin(p.wt, p),
    stay: (p) => sendHandoffStay(p.wt, p),
    undrain: (p) => forceStopPlayerMovement(p),
    snapshot: (p) => ({
      // The character's name and id and its account's: node B logs in this character (never the active one again).
      ...snapshotIdentity(p),
      map: String(p.location?.map ?? "").replace(/\.json$/, ""),
      // The layer goes with them: the new node keeps them on it (a seat held at the arrival, receiver.ts).
      // A warp's, onto another map: the seat it took there (receiver.ts transitionPlayerToMap).
      layer: Number.isInteger(p.handoffLayer) ? p.handoffLayer : layerNumberOf(p.aoi?.layerId ?? layerManager.getPlayerLayer(String(p.id))),
      x: Number(p.location?.position?.x) || 0,
      y: Number(p.location?.position?.y) || 0,
      direction: p.location?.position?.direction || "down",
      creatureIds: [...creatures.sync.knownBy(String(p.id))],
      playerIds: [...(p.aoi?.playersInAOI ?? [])].map(String),
      state: handoffState(p),
    }),
    ghostRecord: playerGhostRecord,
    ticket: (p, target) => (secret
      ? nodeTicket(secret, String(p.wt?.data?.ticketOrigin ?? ""), String(p.wt?.data?.ticketAccount ?? ""), target)
      : null),
    node: (target) => {
      const address = nodeAddresses.get(target);
      // A node not known yet (it joined since the last read): read again, for the next try.
      if (!address) void refreshNodeAddresses();
      return address ?? null;
    },
    release: releaseHandedOff,
    save: saveHandedOff,
    sendSwitch: async (p, node, ticket, resume) => {
      const wt = p.wt;
      try {
        await wt.sendThenClose(packetManager.switchNode(node, ticket, { resume }), 1000, "switch");
      } finally {
        try {
          wt?.close?.(1000, "switch");
        } catch (error) {
          log.debug(`Handoff of ${p.username}: close after the SWITCH failed: ${error}`);
        }
      }
    },
    forward: (playerId, username, to) => forwardTable.addPlayer(playerId, username, to),
    saved: (token, who) => loginPrefetch.start(token, who),
  });
  const previousCaster = setRemoteDotCaster(dotCredit);
  nodeAddressesLive = true;
  void refreshNodeAddresses();
  const refresh = setInterval(() => void refreshNodeAddresses(), 2_000);
  (refresh as any).unref?.();
  return () => {
    clearInterval(refresh);
    nodeAddressesLive = false;
    setRemoteDotCaster(previousCaster);
    playerHandoff.stop();
    nodeAddresses.clear();
  };
});

const linkPort = clusterEnabled() ? nodeLinkPort(gamePort) : 0;
const linkBindHost = nodeLinkBindHost();
const linkTransport = linkPort > 0
  ? new WebTransportLinks({ hostname: linkBindHost, port: linkPort, certPem: webTransportTls!.certPem, keyPem: webTransportTls!.keyPem })
  : null;
if (linkTransport) {
  // Bound to every interface, the link port is only safe behind a firewall: said once, at start.
  log.info(`Node links listen on ${linkBindHost} UDP port ${linkPort}`);
  const bindWarning = nodeLinkBindWarning(linkBindHost, linkPort);
  if (bindWarning) log.warn(bindWarning);
}
await warmStreamDataWithin();
onPlayersLost((peer, restarted) => void contactsLost(peer, restarted));
const cluster = await startCluster(
  undefined,
  {
    publicHost, port: gamePort, wtPort: publicGamePort, useSSL: resolveUseSSL(),
    linkHost: nodeLinkHost(), linkPort,
    certHash: certificateSupportsPinning(webTransportTls!.certPem) ? localCertHash : "",
  },
  {},
  { transport: linkTransport }
).catch((error) => {
  log.error(`The cluster node could not start${linkPort > 0 ? ` (link port ${linkPort})` : ""}: ${error}`);
  process.exit(1);
});
// The link hook's first read ran inside startCluster, before the node registry was there: read now.
if (cluster) void refreshNodeAddresses();

const webTransportServer = await startWebTransportServer({
  port: gamePort,
  // A reconnect gets the id of its account's held character back, so the client keeps its world (systems/logout.ts).
  heldIdFor: (account: string) => heldIdFor(account, Object.values(playerCache.list())),
  allocateId: cluster
    ? (token: string) => {
        const kept = arrivalId(playerHandoff.claimArrivalId(token), connectionOpen);
        if (kept !== null) return kept;
        const id = cluster.ids.tryNext();
        return id === null ? null : String(id);
      }
    : undefined,
  certPem: webTransportTls!.certPem,
  keyPem: webTransportTls!.keyPem,
  chatDecryptionKey: keyPair.publicKey,
  maxFrameSize: MAX_FRAME_BYTES,
  maxDatagramSize: (settings as any)?.webtransport?.maxDatagramSize || 1200,
  authTimeoutMs: (settings as any)?.webtransport?.authTimeoutMs || 10000,
  idleTimeoutMs: ((settings as any)?.webtransport?.idleTimeout || 120) * 1000,
  maxSessions: (settings as any)?.webtransport?.maxSessions || 2000,
  rateLimits: webTransportRateLimits,
  handlers: {
    validateConnectionToken,
    onOpen: onTransportOpen,
    onClose: onTransportClose,
    onMessage: onTransportMessage,
  },
});

log.info(
  `[WebTransport] maxSessions=${(settings as any)?.webtransport?.maxSessions || 2000} | ` +
  `handshakeLimitsDisabled=${handshakeLimitsDisabled} | handshakesPerSec=${webTransportRateLimits.handshakesPerSec} | handshakesBurst=${webTransportRateLimits.handshakesBurst} | handshakesBurstPerPrefix=${webTransportRateLimits.handshakesBurstPerPrefix}`
);

const webTransportPort = gamePort;

const probeHost = "127.0.0.1";

async function verifyWebTransportListener(port: number): Promise<void> {
  try {
    const probe = new WebTransport(`https://${probeHost}:${port}`, {
      serverCertificateHashes: [
        {
          algorithm: "sha-256",
          // computeCertificateHash returns base64; the option wants the bytes.
          value: new Uint8Array(
            Buffer.from(computeCertificateHash(webTransportTls!.certPem), "base64")
          ),
        },
      ],
    });
    await probe.ready;
    try {
      probe.close({ closeCode: 0, reason: "startup-probe" });
    } catch (error: any) {
      log.debug(`[WebTransport] Startup probe close failed: ${error?.message || error}`);
    }
  } catch (error: any) {
    throw new Error(`WebTransport server failed to accept connections on UDP port ${port}: ${error?.message || error}`);
  }
}

try {
  await verifyWebTransportListener(webTransportPort);
  log.success(`WebTransport listening on UDP port ${webTransportPort}`);
} catch (error: any) {
  log.error(error?.message || String(error));
  throw error;
}

listener.on(Events.AWAKE, async () => {
  // The handler modules import the receiver, so they load after it. Loading this one also starts following server orders.
  const { catchUpServerOrders } = await import("./handlers/commands.ts");
  await catchUpServerOrders();
});


event.emit("online");

let gatewayClient: GatewayClient | null = null;
const serverId = process.env.SERVER_ID || `server-${crypto.randomBytes(8).toString("hex")}`;

gatewayClient = new GatewayClient({
  // Cluster mode: each node of the realm registers under its own node id.
  ...(cluster ? { nodeId: nodeId(), regionId: regionId() } : {}),
  gatewayUrl: process.env.GATEWAY_INTERNAL_URL || process.env.GATEWAY_URL || "http://localhost:9999",
  serverId,
  description: process.env.SERVER_DESCRIPTION || "",
  host: serverHost,
  publicHost: publicHost,
  port: gamePort,
  wtPort: publicGamePort,
  wtEnabled: true,
  maxConnections: (settings as any)?.webtransport?.maxSessions || 2000,
  heartbeatInterval: settings?.gateway?.heartbeatInterval || 5000,
  assetServerUrl: process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8000",
});

// The gateway's login queue lets in the next players as logins here finish (socket/loginqueue.ts).
setLoginReporter(async (tokens) => { await gatewayClient?.reportLoginsDone(tokens); });
// The cluster came up: the Gateway's login queue lets the realm's logins in as soon as it hears (clusterready.ts).
onClusterReady(() => { void gatewayClient?.heartbeatNow(); });

const blockTable = cluster ? clusterBlocks() : null;
if (blockTable) gatewayClient.reportBlocksFrom(blockTable);

// A stealthed player is offline to players, so the realm list's count leaves them out (stealthoffline.ts).
gatewayClient.setHiddenCounter(() => hiddenCount(Object.values(playerCache.list() as Record<string, any>)));

await clearShared(async () => {
  await player.clear();
  await forgetServerOrders();
});

await gatewayClient.registerWithRetry();

// The realm list shows whether this realm is whitelisted: tell the gateway as soon as that is switched.
onWhitelistSwitch(() => {
  void gatewayClient?.heartbeatNow();
});

listener.emit(Events.AWAKE);
listener.emit(Events.START);

gameLoop.start();
await creatures.init();
await gathering.init();
await startPlacedChests();
await initTiles();
await achievements.init();
await cutscenePlayer.init();
startAutoPartyLayerSync(sendAnimationTo);
startAutoLayerCondensation(sendAnimationTo);

try {
  await loadPlugins(listener);
  await mergePluginSpellsIntoCache();

  const engineApi: EngineAPI = {
    addPacketTypes: (types: string[]) => {
      for (const t of types) {
        (packetTypes as any)[t] = t;
      }
      log.success(`Registered ${types.length} plugin packet types`);
    },
    addPacketBuilders: (builders: Record<string, (...args: unknown[]) => unknown>): void => {
      for (const [name, fn] of Object.entries(builders)) {
        (packetManager as any)[name] = fn;
      }
      log.success(`Registered ${Object.keys(builders).length} plugin packet builders`);
    },
    registerHandlers: (handlers: Record<string, PluginHandlerFn>) => {
      for (const [type, handler] of Object.entries(handlers)) {
        pluginHandlers.set(type, handler);
      }
      log.success(`Registered ${Object.keys(handlers).length} plugin packet handlers`);
    },
    onWarpCollision: (interceptor: (warp: any, wt: any, player: any, sendPacket: any) => Promise<boolean>) => {
      warpInterceptors.push(interceptor);
    },
    onPacket: (interceptor: (type: string, data: any, wt: any, player: any) => boolean) => {
      packetInterceptors.push(interceptor);
    },
    addHttpRoute: (method: string, route: string, handler: (req: Request) => Promise<Response>) => {
      httpRouteHandlers.set(`${method}:${route}`, handler);
      log.success(`Registered plugin HTTP route: ${method} ${route}`);
    },
    teleportPlayer: async (playerObj: any, mapName: string, x: number, y: number): Promise<boolean> => {
      return await guardedTeleport(clusterEnabled(), playerObj, () => teleportPlayerWrapper(playerObj, mapName, x, y));
    },
    playCutscene: (playerObj: any, name: string): Promise<boolean> => cutscenePlayer.play(playerObj, name),
    registerSpell: async (spell: SpellData) => {
      if (!spell || !spell.name) {
        log.warn("Plugin tried to register a spell without a name -- skipping");
        return;
      }
      if (!spell.effects || !Array.isArray(spell.effects)) {
        spell.effects = [];
      }
      if (typeof spell.damage !== "number") spell.damage = spell.damage ?? 0;
      if (typeof spell.mana !== "number") spell.mana = spell.mana ?? 0;
      if (typeof spell.range !== "number") spell.range = spell.range ?? 0;
      if (typeof spell.cast_time !== "number") spell.cast_time = spell.cast_time ?? 0;
      if (typeof spell.cooldown !== "number") spell.cooldown = spell.cooldown ?? 0;
      if (typeof spell.can_move !== "number") spell.can_move = spell.can_move ?? 0;
      if (!spell.type) spell.type = "spell";

      const existingSpells = await assetCache.get("spells") as SpellData[] || [];
      if (existingSpells.some((s: SpellData) => s.name === spell.name)) {
        log.warn(`Plugin tried to register duplicate spell "${spell.name}" -- skipping`);
        return;
      }

      existingSpells.unshift(spell);
      await assetCache.set("spells", existingSpells);
      log.success(`Plugin registered spell: ${spell.name}`);
    },
  };

  const registered = await registerAllPlugins(engineApi, listener);
  if (registered.length > 0) {
    log.success(`Auto-starting ${registered.length} plugin(s): ${registered.join(", ")}`);
  }
} catch (err) {
  log.warn(`Plugin loading skipped: ${err}`);
}

setInterval(() => {
  listener.emit(Events.FIXED_UPDATE);
}, 100);

setInterval(() => {
  listener.emit(Events.SAVE);
}, 60000);

setInterval(() => {
  listener.emit(Events.SERVER_TICK);
}, 1000);

startDungeonTick();
startFinder();
startBattlegrounds();
startBattleWatch();

if (settings?.packetRatelimit?.enabled) {
  setInterval(() => {
    for (const client of ClientRateLimit.values()) {
      if (client.rateLimited) {
        client.requests = 0;
        client.windowTime = 0;
        continue;
      }
      client.windowTime += 1000;
      if (client.windowTime > RateLimitOptions.maxWindowTime) {
        client.requests = 0;
        client.windowTime = 0;
      }
    }
  }, 1000);
}

listener.on(Events.FIXED_UPDATE, async () => {
  if (settings?.packetRatelimit?.enabled) {
    if (ClientRateLimit.size < 1) return;
    const timestamp = Date.now();
    for (const client of ClientRateLimit.values()) {
      if (client.rateLimited && client.time) {
        if (timestamp - client.time! > RateLimitOptions.time) {
          client.rateLimited = false;
          client.requests = 0;
          client.time = null;
          log.debug(`Client with id: ${client.id} is no longer rate limited`);
        }
      }
    }
  }
});

listener.on(Events.SERVER_TICK, async () => {
  const playersObj = playerCache.list() as any;
  const players = Object.values(playersObj) as any[];

  const inactiveSet = new Map<string, string>();
  const nowEpoch = Date.now();

  for (const p of players) {
    if (!p || !p.id) continue;

    if (typeof p.created === "number" && p.created > 0 && (nowEpoch - (PROCESS_STARTED_AT + p.created)) < 5000) continue;

    const wsClosed = !p.wt || p.wt.readyState !== 1;

    // A held character (lost connection, systems/logout.ts) still regenerates and its combat still runs out.
    if (wsClosed && !p.held) {
      inactiveSet.set(p.id, "inactive");
    }
  }

  if (nowEpoch - lastSessionValidationTime > 60000) {
    lastSessionValidationTime = nowEpoch;
    const userIds = players
      .filter((p: any) => p?.userid && !inactiveSet.has(p.id))
      .map((p: any) => Number(p.userid));

    if (userIds.length > 0) {
      try {
        const dbSessionMap = new Map<string, string>();

        const VALIDATION_CHUNK_SIZE = 200;
        for (let i = 0; i < userIds.length; i += VALIDATION_CHUNK_SIZE) {
          const chunk = userIds.slice(i, i + VALIDATION_CHUNK_SIZE);
          const dbResults = await query(
            "SELECT id, session_id FROM accounts WHERE id IN (?)",
            [chunk]
          ) as any[];

          for (const r of dbResults) {
            dbSessionMap.set(String(r.id ?? ""), String(r.session_id ?? ""));
          }
        }

        for (const p of players) {
          if (!p?.userid || inactiveSet.has(p.id)) continue;

          const createdEpoch = typeof p.created === "number" && p.created > 0 ? PROCESS_STARTED_AT + p.created : 0;
          if (createdEpoch > 0 && (nowEpoch - createdEpoch) < 10000) continue;

          const dbSid = dbSessionMap.get(String(p.userid)) || "";
          if (dbSid !== String(p.id)) {
            inactiveSet.set(p.id, "session_stolen");
          }
        }
      } catch (e) {
        log.error(`Validation query failed: ${e}`);
      }
    }
  }

  for (const playerData of players) {
    if (!playerData || inactiveSet.has(playerData.id) || !playerData.wt) continue;

    const rawLA = typeof playerData.last_attack === "number" ? playerData.last_attack : 0;
    const lastAttackEpoch =
      rawLA > 1e11 ? rawLA :
      rawLA > 0 ? (PROCESS_STARTED_AT + rawLA) :
      0;

    if (lastAttackEpoch && pvpFlagExpired(nowEpoch - lastAttackEpoch) && !playerData.isVanished) {
      setPlayerCombat(playerData, false);
    }

    const { stats } = playerData;
    if (!stats) continue;

    if (playerData.isDead || playerData.isGhost) {
      stats.health = 0;
      stats.mana = 0;
      continue;
    }

    let updated = false;

    const mana = regenTo(stats.mana, stats.total_max_mana, manaRegenPercent(!!playerData.combat));
    if (mana !== stats.mana) {
      stats.mana = mana;
      updated = true;
    }

    if (!playerData.combat) {
      const health = regenTo(stats.health, stats.total_max_health, setting("healthRegenPercent"));
      if (health !== stats.health) {
        stats.health = health;
        updated = true;
      }
    }

    // While they move, the next tick puts a lost frame right. The first tick at rest tells them once more, reliably.
    const settled = !updated;
    if (updated) poolsMoved(playerData);
    else if (!poolsToConfirm(playerData)) continue;
    const tell = (wt: any, frame: Uint8Array) => { if (settled) sendPacket(wt, [frame]); else wt.sendBestEffort(frame); };

    const frames = regenStatsFrames(playerData, stats);
    tell(playerData.wt, frames.full);

    const viewers = findPlayersWithTargetInAOI(playerData.id);
    for (const other of viewers) {
      if (
        !inactiveSet.has(other.id) &&
        other.wt &&
        other.wt.readyState === 1
      ) {
        tell(other.wt, frames.frameFor(other));
      }
    }
    // Party members out of view (another map, another node) still show the player's bars in their party frame.
    for (const member of partyMembersOutOfView(playerData, viewers)) {
      void deliverToPlayer(member, [frames.forParty()], { bestEffort: !settled });
    }
    if (clusterEnabled()) relayToMirrorViewers(playerData, [frames.frameFor({})], !settled);
  }

  if (inactiveSet.size > 0) {
    for (const [id, reason] of inactiveSet) {

      const stillInCache = playerCache.get(id);
      if (!stillInCache) continue;

      let stillConnected = false;
      for (const client of connections) {
        if (client.id == id) {
          stillConnected = true;
          break;
        }
      }
      if (!stillConnected) continue;

      if (reason === "session_stolen" && stillInCache.wt?.readyState === 1) {
        try {
          sendPacket(
            stillInCache.wt,
            packetManager.notify({
              message: "You have been logged in from another location.",
            })
          );
        } catch {
          console.error(`Failed to send session stolen notification to player ${id}`);
        }
        packetQueue.delete(id);
        ClientRateLimit.delete(id);
        try {
          // drain: the notice above may still wait in the outbox behind a write in flight; a plain close would drop it.
          stillInCache.wt.close(1000, "Logged in from another location", { drain: true });
        } catch {
          console.error(`Failed to close connection for player ${id}`);
        }
        continue;
      }

      listener.emit("onDisconnect", { id, reason });

      packetQueue.delete(id);
      ClientRateLimit.delete(id);
    }
  }

  if (gatewayClient) {
    gatewayClient.setActiveConnections(connections.size);
  }
});

listener.on("onConnection", (data) => {
  if (!data) return;
});

function cleanupPlayerState(playerData: any, { despawn = true }: { despawn?: boolean } = {}) {
    const id = playerData.id;
    const username = playerData.username?.toLowerCase();

    gameLoop.unregisterMovingPlayer(id);
    dots.clearDots(id);
    spellEffects.clearStuns(id);
    spellEffects.clearSlows(id);
    spellEffects.clearModifiers(id);
    spellEffects.clearVanishes(id);
    playerCache.remove(id);
    forgetNpcStream(id);
    mapIndex.removePlayer(id);
    clearBatchQueuesForPlayer(id);
    clearPlayerTarget(id);
    removePlayerFromCleanupMaps(id);
    if (username) cooldownManager.removePlayer(username);
    // A handoff (cells phase 6) despawns nothing: the player's mirror takes its place for the viewers.
    if (despawn) despawnPlayerFromAllAOI(playerData, "disconnect", despawnBatchQueue);
    else releasePlayerAOI(playerData);
}

listener.on("onDisconnect", async (data) => {
  if (!data) return;

  let left: string | null = null;
  // Cluster mode: the leave whose achievement progress is held back from PLAYER_DISCONNECT's flush (settleFencedLeave).
  let fencedLeave: { p: any; taken: Map<number, number> } | null = null;
  try {
    const playerData = playerCache.get(data.id);
    if (!playerData) return;
    // A newer login is kicking this session (saveKickedPlayer): the kick saves it and takes it out of the world.
    if (playerData.leftByKick) return;
    left = playerData.username || null;

    if (data.reason === "session_stolen" && playerData.wt?.readyState === 1) {
      try {
        sendPacket(
          playerData.wt,
          packetManager.notify({
            message: "You have been logged in from another location.",
          })
        );
      } catch (err) {
        console.error(`Failed to send session stolen notification to player ${data.id}`);
      }
      try {
        // drain: the notice above may still wait in the outbox behind a write in flight; a plain close would drop it.
        playerData.wt.close(1000, "Logged in from another location", { drain: true });
      } catch (err) {
        console.error(`Failed to close connection for player ${data.id}`);
      }
    }

    if (!playerData.isGuest) {
      // Their duel ends here, before what is on them is saved: what the opponent left on them goes with the duel.
      // Left to PLAYER_DISCONNECT below, the opponent's damage over time was saved first and came back at the next
      // login, when no duel holds it to 1 health any more.
      leaveDuel(playerData.id);
      saveLeavingEffects(playerData);
      loot.scheduleCleanup(playerData.username);
    }

    cleanupPlayerState(playerData);
    releaseDraggedBy(playerData.id);
    if (!playerData.isGuest && left && fencedSaves(playerData)) {
      fencedLeave = { p: playerData, taken: takeAchievementProgress(left) };
    }
    listener.emit(Events.PLAYER_DISCONNECT, { player: playerData });

    if (playerData.wt?.data?.connectionToken) {
        removeFromAuthenticationQueues(
            String(playerData.wt.data.id || playerData.id),
            playerData.wt.data.connectionToken
        );
    }

    let worldPlayerCount: number | null = null;
    try {
      worldPlayerCount = await worlds.adjustPlayerCount(playerData?.handoffFromMap || playerData?.location?.map || "", -1);
    } catch (err) {
      log.error(`[WorldsFetchError] Failed to update world player count: ${err}`);
    }

    if (worldPlayerCount !== null) {
    }

    if (!playerData.isGuest) {
      if (fencedSaves(playerData)) {
        let owned: boolean | null = null;
        try {
          if (playerData.location) {
            const saved = await player.saveFenced(playerData, playerData.ownerEpoch, playerData.stats ?? null, playerData.location);
            if (saved === "fenced") log.info(`[Save] ${playerData.username} was not saved at disconnect: another node owns the player now`);
            owned = saved === "saved";
          }
        } finally {
          const settling = fencedLeave;
          fencedLeave = null;
          if (settling) await settleFencedLeave(settling.p, owned, settling.taken);
        }
      } else {
        await saveLeavingState(playerData, true);
      }
    }

    // In a cluster, a newer login on another node displaced this session: the player is still online there.
    const onlineElsewhere = clusterEnabled() && !!left && (await isOnline(left));
    if (!onlineElsewhere) await tellContactsOffline(playerData);

    await player.clearSessionId(playerData.id);
  } catch (e) {
    log.error(e as string);
  } finally {
    // A throw before the fenced save answered: what was taken goes back, as an unfenced leave would flush it.
    if (fencedLeave) {
      const settling: { p: any; taken: Map<number, number> } = fencedLeave;
      fencedLeave = null;
      await settleFencedLeave(settling.p, null, settling.taken).catch((e) => log.error(e as string));
    }
    if (left && !playerCache.getByUsername(left)) {
      await forgetPlayer(left).catch((e) => log.error(e as string));
    }
  }
});

listener.on(Events.SAVE, async () => {
  const cache = playerCache.list();
  if (!cache) return;
  if (Object.keys(cache).length < 1) return;
  log.info("Saving player data...");
  const startTime = Date.now();

  const sessionInvalidSet = new Set<string>();
  const nonGuestPlayers = Object.entries(cache).filter(
    ([, row]: [string, any]) => row && !row.isGuest && row.userid
  );

  if (nonGuestPlayers.length > 0) {
    try {
      const userIds = nonGuestPlayers.map(([, row]: [string, any]) => Number(row.userid));
      // accounts.subscribed is only asked for once the start-time step has made sure it exists.
      const withSubscribed = subscriptionsReady();
      const dbResults = await query(
        withSubscribed
          ? "SELECT id, session_id, subscribed, subscription_ends, stripe_customer_id FROM accounts WHERE id IN (?)"
          : "SELECT id, session_id FROM accounts WHERE id IN (?)",
        [userIds]
      ) as any[];

      const dbSessionMap = new Map<string, string>();
      const dbSubscribedMap = new Map<string, boolean>();
      for (const r of dbResults) {
        dbSessionMap.set(String(r.id ?? ""), String(r.session_id ?? ""));
        // (a subscription granted from the control panel stops counting once its end date has passed)
        if (withSubscribed) dbSubscribedMap.set(String(r.id ?? ""), countsAsSubscribed(r));
      }

      for (const [playerId, row] of nonGuestPlayers) {
        const dbSid = dbSessionMap.get(String(row.userid)) || "";
        // A fenced player's owner epoch decides (the save below is fenced on it), not the session id.
        if (!fencedSaves(row) && dbSid !== String(playerId)) {
          sessionInvalidSet.add(playerId);
          log.info(
            `[Save] Skipping save for ${row.username} - session stolen (local: ${playerId}, db: ${dbSid || "cleared"})`
          );
          continue;
        }
        // A subscription paid for (or ended) while the player is online: the Gateway wrote the account, so take it from there.
        const subscribed = dbSubscribedMap.get(String(row.userid));
        // (an end the change list did not bring: it logs out here, as applyLiveSubscription does)
        const logsOut = subscribed !== undefined && subscriptionEndLogsOut(row.isSubscribed, subscribed);
        if (subscribed !== undefined) row.isSubscribed = subscribed;
        // Ended while online, or not subscribed while logging in is locked: the same as being refused at the login.
        if (subscribed === false && (logsOut || subscriptionRefusal(row, "login"))) {
          log.info(`[Subscriptions] Disconnecting ${row.username} - ${logsOut ? "their subscription ended" : "not subscribed, and logging in is locked"}`);
          try {
            if (row.wt?.readyState === 1) sendPacket(row.wt, packetManager.notify({ message: logsOut ? "Your subscription has ended." : subscriptionRefusal(row, "login") ?? "" }));
          } catch {
            // The connection is going anyway.
          }
          void player.kick(row.username, row.wt);
        }
      }
    } catch (e) {
      log.error(`[Save] Session validation failed: ${e}`);
    }
  }

  const savePromises = Object.entries(cache).map(async ([playerId, row]) => {
    if (!row) return { success: false, playerId, reason: "no_row" };
    if (row.isGuest) return { success: true, playerId, reason: "guest_skipped" };
    if (row.saveLocked) return { success: true, playerId, reason: "save_locked" };
    if (sessionInvalidSet.has(playerId)) {
      cleanupPlayerState(row);
      return { success: false, playerId, reason: "session_stolen" };
    }

    if (!row.stats || !row.location) {
      cleanupPlayerState(row);
      return { success: false, playerId, reason: "invalid_data" };
    }

    try {
      if (fencedSaves(row)) {
        const saved = await player.saveFenced(row, row.ownerEpoch, row.stats, row.location);
        if (saved === "fenced") {
          // Another node owns the player now: this session is the stale one.
          log.info(`[Save] Skipping save for ${row.username} - another node owns the player (epoch ${row.ownerEpoch})`);
          cleanupPlayerState(row);
          try {
            row.wt?.close?.(1000, "Logged in from another location", { drain: true });
          } catch {
            // The connection is going anyway.
          }
          return { success: false, playerId, reason: "owner_epoch" };
        }
        return { success: true, playerId };
      }
      await Promise.all([
        player.setStats(row, row.stats),
        player.setLocation(playerId, row.location.map, row.location.position, row)
      ]);
      return { success: true, playerId };
    } catch (e) {
      // The player stays: their connection is open, and the next save writes what this one could not.
      log.error(`Failed to save player ${playerId}: ${e as string}`);
      return { success: false, playerId, error: e };
    }
  });

  const results = await Promise.allSettled(savePromises);

  const successful = results.filter(r => r.status === "fulfilled" && r.value.success).length;
  const failed = results.filter(r => r.status === "rejected" || (r.status === "fulfilled" && !r.value.success)).length;

  const endTime = Date.now();
  log.info(`Player data saved in ${endTime - startTime}ms (${successful} successful, ${failed} failed/skipped)`);
});

export const events = {
  GetOnlineCount() {
    return onlineCount();
  },
  GetOnlineData() {
    return connections;
  },
  Broadcast(_packet: string) {
    log.debug(`Broadcasting packet: ${_packet}`);
    // Every logged-in player, on every node when clustered.
    void broadcastWorld([packet.encode(JSON.stringify(_packet))]).catch((error) => log.error(`Broadcast failed: ${error}`));
  },
  GetClientRequests() {
    return ClientRateLimit;
  },
  GetRateLimitedClients() {
    return Array.from(ClientRateLimit.values()).filter((client) => client.rateLimited);
  },
};

function handleBackpressure(wt: any, action: () => void, retryCount = 0) {
  if (retryCount > 20) {
    log.warn("Max retries reached. Action skipped to avoid infinite loop.");
    return;
  }

  if (!wt || wt.readyState !== 1) {
    log.warn("Connection is not open. Action cannot proceed.");
    return;
  }

  const queue = packetQueue.get(wt.data.id);
  if (!queue) {
    log.warn("No packet queue found for connection. Action cannot proceed.");
    return;
  }

  if (wt.bufferedAmount > MAX_BUFFER_SIZE) {
    const retryInterval = Math.min(50 + retryCount * 50, 500);
    log.debug(`Backpressure detected. Retrying in ${retryInterval}ms (Attempt ${retryCount + 1})`);

    queue.push(action);
    setTimeout(() => handleBackpressure(wt, action, retryCount + 1), retryInterval);
  } else {
    action();

    while (queue.length > 0 && wt.bufferedAmount <= MAX_BUFFER_SIZE) {
      const nextAction = queue.shift();
      if (nextAction) {
        nextAction();
      }
    }
  }
}

/** Every player on this node saved as they stand, with the same save as a leave (shutdownsave.ts). */
async function savePlayersForShutdown(): Promise<void> {
  const saved = await saveEveryPlayer(Object.values(playerCache.list()), saveKickedPlayer, (p, error) => {
    log.error(`Shutdown: ${p?.username} was not saved: ${error}`);
  });
  log.info(`Shutdown: saved ${saved} player(s)`);
}

async function gracefulShutdown(signal: string) {
  const deadline = Date.now() + SHUTDOWN_DEADLINE_MS;
  const stepsDeadline = cluster ? deadline - STOP_MS : deadline;
  log.info(`Received ${signal}, shutting down gracefully...`);

  gameLoop.stop();

  const ACHIEVEMENT_FLUSH_MS = 5_000;
  const achievementsFlushed = boundedStep("writing the achievement progress", () => achievements.onSave(), stepsDeadline, ACHIEVEMENT_FLUSH_MS);

  if (cluster) {
    playerHandoff.stop();
    await boundedStep("waiting for the running handoffs (their saves may be lost)", () => playerHandoff.idle(), stepsDeadline, HANDOFF_IDLE_MS);
  }

  // Every player is saved as they stand (the same save as a leave), so a restart brings them back where they were and
  // not where the last save tick left them. Before the connections close, which would hold or let them go.
  await boundedStep("saving the players", () => savePlayersForShutdown(), stepsDeadline);

  if (gatewayClient) {
    const client = gatewayClient;
    await boundedStep("unregistering from the gateway", () => client.unregister(), stepsDeadline, UNREGISTER_MS);
  }

  try {
    webTransportServer.stop();
  } catch (error) {
    log.debug(`Failed to close WebTransport server: ${error}`);
  }

  try {
    httpServers.proxy.stop();
    httpServers.redirect?.stop();
  } catch (error) {
    log.debug(`Failed to close HTTP servers: ${error}`);
  }

  await achievementsFlushed;
  await boundedStep("writing the achievement progress earned since", () => achievements.onSave(), stepsDeadline, ACHIEVEMENT_FLUSH_MS);

  if (cluster) {
    await boundedStep("leaving the cluster", () => stopCluster(), deadline, STOP_MS);
  }

  log.info("Shutdown complete");
  process.exit(0);
}

// Everything is up: from here on, a hold-up is one that players feel.
watchEventLoop();

process.on("SIGINT", () => gracefulShutdown("SIGINT"));
process.on("SIGTERM", () => gracefulShutdown("SIGTERM"));

export { gatewayClient, gracefulShutdown };

