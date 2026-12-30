import query, { GuardError, transaction } from "../controllers/sqldatabase";
import { byMap } from "../modules/lookup";
import { verify, randomBytes } from "../modules/hash";
import log from "../modules/logger";
import { clusterEnabled, regionId } from "../cluster/config";
import { bareMap } from "../cluster/mirrors";
import assetCache from "../services/assetCache";
import { getWorldMap, type WorldBits } from "../modules/worldmaps";
import { readHeldList } from "./npcStreaming";
import { pvpEnabled, targetedCastRefused } from "./pvpzone";
import { isHeld } from "./cutsceneheld";
import { areDueling, duelShields } from "./duels";
import * as settings from "../config/settings.json";
import playerCache from "../services/playermanager.ts";
import layerManager from "../services/layermanager.ts";
import { solidBetween } from "./solids.ts";
import { realmWhitelist, whitelistNameChanged, whitelistRealm } from "../services/whitelist";
import { rowCache, keyedTableCache, dropRows, dropAllRows, reloadTable, type RowCache } from "../services/datacache";
import type { Batch } from "../services/batch";
import { Events, listener } from "./events";
import { isSick, applySicknessToStats } from "./resurrection";
import itemEffects from "./itemeffects";
import { addModifiersTo, modifierFlag } from "./modifiers";
import { formula } from "./gamesettings/store";
import { levelLimit as xpLevelLimit, levelTarget } from "./xpshown";
import permissions from "./permissions";
import { characterIdOf, needCharacterId, siblingNamesOf } from "./characterids";
import { hasName, sameName } from "../modules/names";
import { readSubscribedFlag } from "./subscriptions";
const defaultMap = settings.default_map?.replace(".json", "") || "main";

interface AccountRow {
  id: number;
  username: string;
  role: number;
  banned: number;
  guest_mode: number;
  /** The character's id (characters.id); not there for an account with no character. */
  character_id?: number;
  /** The character's name (characters.name), as it is shown; not there for an account with no character. */
  character_name?: string;
  stealth: number;
  noclip: number;
  is_dead: number;
  corpse_map: string | null;
  corpse_x: number | null;
  corpse_y: number | null;
  map: string;
  position: string;
  direction: string;
  party_id: number | null;
  guild_id: number | null;
}

// One row per character name (lowercase): a login looks itself up and adds itself with one row each (keyedTableCache).
const allAccounts = keyedTableCache<{ id: number; username: string }>(
  "account_names",
  async () => ((await query("SELECT account_id AS id, name AS username FROM characters WHERE deleted_at IS NULL")) as { id: number; username: string }[]) || [],
  (account) => String(account.username).toLowerCase(),
);

const ACCOUNT_NAMES_REFRESH_MS = 5 * 60 * 1000;
let accountNamesReadAt = Date.now();

listener.on(Events.SERVER_TICK, async function refreshAccountNames() {
  const since = Date.now() - accountNamesReadAt;
  // Less than nothing: the clock was set back, and how long it has been is not known.
  if (since >= 0 && since < ACCOUNT_NAMES_REFRESH_MS) return;
  accountNamesReadAt = Date.now();
  try {
    await allAccounts.reload();
  } catch (error) {
    log.error(`Failed to read the account names again: ${error}`);
  }
});

/** A character just read from the database joins the names a search asks, unless it is listed already. */
async function listAccount(account: AccountRow): Promise<void> {
  // Not in a login worker: nothing is held there, and asking would read every account.
  if (!Bun.isMainThread) return;
  // An account with no character is no player to find.
  if (account.character_id === undefined || account.character_id === null) return;
  const shown = String(account.character_name ?? account.username);
  const name = shown.toLowerCase();
  try {
    const listed = await allAccounts.get(name);
    if (listed && Number(listed.id) === Number(account.id) && listed.username === shown) return;
    // In place of whoever held the name before, if it was given to a new character.
    await allAccounts.put({ id: account.id, username: shown });
  } catch (error) {
    // The account itself was read: only a search is the poorer for this.
    log.error(`Failed to list the account ${name} for searches: ${error}`);
  }
}

const accountRows = rowCache<AccountRow>("accounts", async (username) => {
  const rows = (await query(
    `SELECT a.id, a.username, a.role, a.banned, a.guest_mode, c.id AS character_id, c.stealth, c.noclip, c.is_dead, c.corpse_map, c.corpse_x, c.corpse_y, c.map, c.position, c.direction, c.party_id, c.guild_id, c.name AS character_name
     FROM characters c JOIN accounts a ON a.id = c.account_id WHERE c.name_key = ? AND c.deleted_at IS NULL`,
    [String(username).toLowerCase()]
  )) as AccountRow[];
  const row = rows?.[0] ?? ((await query(
    "SELECT id, username, role, banned, guest_mode, party_id, guild_id FROM accounts WHERE username = ?",
    [username]
  )) as AccountRow[])?.[0];
  if (row) await listAccount(row);
  return row;
}, { perPlayer: true });

const accountNames = rowCache<string>("account_ids", async (id) => {
  const rows = (await query("SELECT username FROM accounts WHERE id = ?", [Number(id)])) as { username: string }[];
  return rows?.[0]?.username;
});

const statRows = rowCache<StatsData>("stats", async (username) => {
  const characterId = await characterIdOf(String(username));
  if (characterId === null) return undefined;
  const rows = (await query("SELECT * FROM stats WHERE character_id = ?", [characterId])) as StatsData[];
  return rows?.[0];
}, { perPlayer: true });

// SQLite gives the two JSON columns back as text, MySQL as objects: the row is held as MySQL gives it.
function parseConfigJson(username: string, row: Record<string, any> | undefined): Record<string, any> | undefined {
  if (!row) return row;
  for (const column of ["hotbar_config", "inventory_config"]) {
    if (typeof row[column] !== "string") continue;
    try {
      row[column] = JSON.parse(row[column]);
    } catch {
      log.warn(`clientconfig.${column} of ${username} is not valid JSON, treating it as empty`);
      row[column] = null;
    }
  }
  return row;
}

const configRows = rowCache<Record<string, any>>("clientconfig", async (username) => {
  const characterId = await characterIdOf(String(username));
  if (characterId === null) return undefined;
  const rows = (await query("SELECT * FROM clientconfig WHERE character_id = ?", [characterId])) as Record<string, any>[];
  const row = parseConfigJson(username, rows?.[0]);
  if (!row || !settingsOnAccount) return row;
  const owner = (await query("SELECT account_id FROM characters WHERE id = ?", [characterId])) as { account_id: number }[];
  return Object.assign(row, await accountSettings(Number(owner?.[0]?.account_id)));
}, { perPlayer: true });

/** Whether accounts.client_settings is there (ensureLoginColumns): the settings are the account's, whichever character plays. */
let settingsOnAccount = false;
/** What the settings menu saves. The hotbar and the inventory's order beside them in clientconfig stay each character's own. */
const ACCOUNT_SETTINGS = ["fps", "music_volume", "effects_volume", "ambience_volume", "weather_volume", "auto_loot", "epilepsy_mode", "muted"] as const;

const settingsIn = (row: Record<string, any> | null | undefined): Record<string, number> => {
  const kept: Record<string, number> = {};
  for (const key of ACCOUNT_SETTINGS) if (row?.[key] !== undefined && row[key] !== null && Number.isFinite(Number(row[key]))) kept[key] = Number(row[key]);
  return kept;
};

/** The settings saved for an account: empty while it has none, and on a database without the column (a login's worker cannot tell). */
async function accountSettings(accountId: number): Promise<Record<string, number>> {
  try {
    const rows = (await query("SELECT client_settings FROM accounts WHERE id = ?", [accountId])) as { client_settings: string | null }[];
    return settingsIn(JSON.parse(String(rows?.[0]?.client_settings || "null")));
  } catch {
    return {};
  }
}

/** An account without settings of its own takes those of its oldest character, which it had before it could have several. */
async function firstSettings(accountId: number): Promise<Record<string, number>> {
  try {
    const rows = (await query(
      "SELECT k.* FROM clientconfig k JOIN characters c ON c.id = k.character_id WHERE c.account_id = ? AND c.deleted_at IS NULL ORDER BY c.id LIMIT 1",
      [accountId]
    )) as Record<string, any>[];
    const first = settingsIn(rows?.[0]);
    if (!first.fps) return {};
    await query("UPDATE accounts SET client_settings = ? WHERE id = ? AND client_settings IS NULL", [JSON.stringify(first), accountId]);
    return first;
  } catch {
    // A database without the column: the character's own settings are used, as before.
    return {};
  }
}

let ambienceColumn = false;
let weatherColumn = false;
/** The Auto loot setting (loot taken without the loot window), in clientconfig.auto_loot, added at start the same way. */
let autoLootColumn = false;
/** The Epilepsy mode setting (no lightning flashes or other flicker), in clientconfig.epilepsy_mode, added at start the same way. */
let epilepsyColumn = false;

export const DEFAULT_CONFIG = { fps: 60, music_volume: 50, effects_volume: 30, ambience_volume: 50, weather_volume: 60 } as const;

/** Adds a setting's column to clientconfig when it is missing. Whether it is there now; never throws. */
async function ensureVolumeColumn(column: "ambience_volume" | "weather_volume" | "auto_loot" | "epilepsy_mode", slider: string, fallback = 100): Promise<boolean> {
  const lite = (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
  const has = async () => {
    if (lite) {
      const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'clientconfig'`)) as any[];
      return new RegExp(`\\b${column}\\b`).test(String(rows?.[0]?.sql || ""));
    }
    const rows = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'clientconfig' AND COLUMN_NAME = '${column}'`
    )) as any[];
    return Number(rows?.[0]?.count) > 0;
  };
  try {
    if (!(await has())) {
      try {
        await query(`ALTER TABLE clientconfig ADD COLUMN ${column} ${lite ? "INTEGER" : "INT"} NOT NULL DEFAULT ${fallback}`);
      } catch (error) {
        // another realm starting at the same moment may have added it first
        if (!(await has())) throw error;
      }
    }
    return true;
  } catch (error) {
    log.warn(`[Config] The ${column} column could not be added to clientconfig, so the ${slider} setting is not saved: ${error}`);
    return false;
  }
}

/** The Ambience and Weather sliders' columns. Whether the Ambience one is there. */
export async function ensureAmbienceColumn(): Promise<boolean> {
  ambienceColumn = await ensureVolumeColumn("ambience_volume", "Ambience", DEFAULT_CONFIG.ambience_volume);
  weatherColumn = await ensureVolumeColumn("weather_volume", "Weather", DEFAULT_CONFIG.weather_volume);
  autoLootColumn = await ensureVolumeColumn("auto_loot", "Auto loot", 0);
  epilepsyColumn = await ensureVolumeColumn("epilepsy_mode", "Epilepsy mode", 0);
  return ambienceColumn;
}

/** When a failed read of accounts.subscribed was last said, so a database without it is warned of once a minute, not at every login. */
let subscribedWarnedAt = 0;

async function readSubscribed(username: string): Promise<boolean> {
  try {
    // (a subscription granted from the control panel ends on its date, and is not counted past it)
    return await readSubscribedFlag(username);
  } catch (error) {
    if (Date.now() - subscribedWarnedAt > 60_000) {
      subscribedWarnedAt = Date.now();
      log.warn(`accounts.subscribed could not be read, so logins count as subscribed: ${error}`);
    }
    return true;
  }
}

/** The account with this id. */
async function accountById(id: number): Promise<AccountRow | null> {
  const username = await accountNames.get(id);
  if (!username) return null;
  const account = await accountRows.get(username);
  if (account && Number(account.id) === Number(id)) return account;
  // The name is no longer that account's (it was deleted): look the id up again next time.
  await accountNames.drop(id);
  return null;
}

/** The account `WHERE username = ? OR session_id = ?` found: of the player online under that session id, or by name. */
async function accountByNameOrSession(identifier: string | null | undefined): Promise<AccountRow | null> {
  if (!identifier) return null;
  return accountRows.get(playerCache.get(identifier)?.username || identifier);
}

/** Whether the row is a character's (an account with no character has the account's columns only). */
const hasCharacter = (account: AccountRow): boolean => account.character_id !== undefined && account.character_id !== null;

/** The name a character's row is shown by. */
const shownName = (account: AccountRow): string => String(account.character_name ?? account.username);

/** The name of an account's first character (not deleted), or null. */
async function firstCharacterOf(accountId: number): Promise<string | null> {
  if (!isId(accountId)) return null;
  try {
    const rows = (await query("SELECT name FROM characters WHERE account_id = ? AND deleted_at IS NULL ORDER BY id LIMIT 1", [accountId])) as any[];
    return Array.isArray(rows) && rows[0]?.name ? String(rows[0].name) : null;
  } catch {
    return null;
  }
}

/** The characters of the account of the character named, itself among them; the name alone when that cannot be read. */
async function siblingsOf(username: string): Promise<string[]> {
  try {
    const names = (await siblingNamesOf(username)).map((name) => name.toLowerCase());
    return hasName(names, username) ? names : [username, ...names];
  } catch {
    return [username];
  }
}

async function setBanned(username: string, banned: 0 | 1): Promise<any> {
  const account = await accountRows.get(username);
  if (!account || !isId(account.id)) return;
  const response = await writing(accountRows, username, () => query("UPDATE accounts SET banned = ? WHERE id = ?", [banned, Number(account.id)]));
  await accountRows.patch(username, { banned });
  for (const name of await siblingsOf(username)) {
    if (!sameName(name, username)) await accountRows.drop(name);
  }
  return response;
}

/** The id of the session a username is online under. */
function sessionOf(username: string): string | undefined {
  const id = playerCache.getByUsername(username)?.id;
  return id === undefined || id === null ? undefined : String(id);
}

const whole = (...values: unknown[]) => values.every((value) => Number.isInteger(value));
const text = (...values: unknown[]) => values.every((value) => typeof value === "string");

function like(pattern: string): (value: unknown) => boolean {
  const source = [...pattern]
    .map((character) => (character === "%" ? ".*" : character === "_" ? "." : character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")))
    .join("");
  const expression = new RegExp(`^${source}$`, "isu");
  return (value) => expression.test(String(value));
}

async function writing<T>(rows: RowCache<any>, username: string | undefined, write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (username) await rows.drop(username);
    throw error;
  }
}

async function wrote<T>(rows: RowCache<T>, username: string, columns: Partial<T>, asGiven = true): Promise<void> {
  if (asGiven) await rows.patch(username, columns);
  else await rows.drop(username);
}


const usernameOfSession = (session_id: string): string | undefined => playerCache.get(session_id)?.username;

function noCharacterFor(what: string, session_id: string, username: string | undefined): { affectedRows: 0 } {
  log.error(`The ${what} of session ${session_id} (${username ?? "nobody"}) was not saved: it has no character`);
  return { affectedRows: 0 };
}

/** A character a save is for: an online player (who carries its ids), or one known only by name. */
export interface CharacterRef {
  username: string;
  characterId?: number;
  accountId?: number;
}

const isId = (id: unknown) => Number.isInteger(Number(id)) && Number(id) > 0;

/** The character's id and its account's: as the player carries them, else as the database has them. Throws for no such character. */
async function idsOf(who: CharacterRef): Promise<{ characterId: number; accountId: number }> {
  const characterId = isId(who.characterId) ? Number(who.characterId) : await needCharacterId(who.username);
  if (isId(who.accountId)) return { characterId, accountId: Number(who.accountId) };
  const [row] = ((await query("SELECT account_id FROM characters WHERE id = ?", [characterId])) as any[]) || [];
  return { characterId, accountId: Number(row?.account_id) || 0 };
}

const changedRows = (response: any) => !(response && typeof response === "object" && "affectedRows" in response && Number(response.affectedRows ?? response.count) === 0);

async function wroteLayout(username: string, column: "hotbar_config" | "inventory_config", json: string | undefined): Promise<void> {
  if (json === undefined) return configRows.patch(username, { [column]: null });
  const held = await configRows.get(username);
  const shown = [held?.hotbar_config, held?.inventory_config].find((value) => value !== null && value !== undefined);
  if (typeof shown === "string") await configRows.patch(username, { [column]: json });
  else if (typeof shown === "object") await configRows.patch(username, { [column]: JSON.parse(json) });
  else await configRows.drop(username);
}

// The caches of the per-player tables the guest clean-up deletes from.
const CLEANED = ["accounts", "account_ids", "inventory", "stats", "clientconfig", "quest_log", "currency", "collectables", "equipment", "learned_spells", "spell_usage", "permissions", "friends", "bags", "ignores", "character_professions", "crafting_known", "character_class", "subclass_hotbars"];
const GUEST_NAMED: readonly [string, string][] = [
  ...["inventory", "stats", "clientconfig", "quest_log", "quest_objective_progress", "friendslist", "ignores", "player_home", "currency", "guild_members", "cutscene_views", "collectables", "learned_spells", "equipment", "bags", "player_achievements"].map((table) => [table, "username"] as [string, string]),
  ["permissions", "username"],
  ["mutes", "username"],
  ["whitelist", "username"],
  ["ignores", "ignored"],
];
const GUEST_DELETE_BATCH = 10000;

const TOKEN_LIFETIME_MS = (Number(process.env.TOKEN_LIFETIME_HOURS) || 24 * 7) * 60 * 60 * 1000;

/** Whether an account row's token is still within its lifetime. */
export function tokenLive(row: { token_expires?: unknown } | undefined): boolean {
  const expires = Number(row?.token_expires);
  return Number.isFinite(expires) && expires > Date.now();
}

export const SESSION_SERVER = clusterEnabled() ? regionId() : String(process.env.SERVER_ID || "default");
/** A realm marks its sessions this often; one not marked for SESSION_STALE_MS is taken to be gone (the realm stopped). */
export const SESSION_HEARTBEAT_MS = 30_000;
const SESSION_STALE_MS = 3 * SESSION_HEARTBEAT_MS;

let lastSavedAt = 0;

/** Whether an account's session is held by another realm that has vouched for it lately. */
export function heldElsewhere(row: { session_server?: unknown; session_seen?: unknown } | undefined, now = Date.now()): boolean {
  const server = row?.session_server;
  if (typeof server !== "string" || !server || server === SESSION_SERVER) return false;
  const seen = Number(row?.session_seen);
  return Number.isFinite(seen) && now - seen < SESSION_STALE_MS;
}

export function loginStepMissing(row: { twofa_pending?: unknown; email_verified?: unknown; guest_mode?: unknown } | undefined): string | null {
  if (Number(row?.twofa_pending) === 1) return "two-factor authentication is pending";
  if (Number(row?.guest_mode) !== 1 && Number(row?.email_verified) !== 1) return "the e-mail address is not verified";
  return null;
}

async function hasAccountsColumn(name: string): Promise<boolean> {
  if (process.env.DATABASE_ENGINE === "sqlite") {
    const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'`)) as any[];
    return new RegExp(`\\b${name}\\b`).test(String(rows?.[0]?.sql || ""));
  }
  const rows = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'accounts' AND COLUMN_NAME = ?`,
    [name]
  )) as any[];
  return Number(rows?.[0]?.count) > 0;
}

/** The accounts columns every login reads. The Gateway's setup adds the last two; they are added here too if missing. */
const LOGIN_COLUMNS = [
  { name: "token_expires", type: "BIGINT DEFAULT NULL" },
  { name: "session_server", type: "VARCHAR(64) DEFAULT NULL" },
  { name: "session_seen", type: "BIGINT DEFAULT NULL" },
  { name: "twofa_pending", type: "TINYINT DEFAULT 0" },
  { name: "email_verified", type: "TINYINT DEFAULT 0" },
  // Cluster mode (cells phase 7): the directory epoch of the node that may save the player, and when it last did.
  { name: "owner_epoch", type: "BIGINT NOT NULL DEFAULT 0" },
  { name: "saved_at", type: "BIGINT NOT NULL DEFAULT 0" },
  { name: "client_settings", type: "TEXT DEFAULT NULL" },
];

export async function ensureLoginColumns(): Promise<boolean> {
  try {
    for (const column of LOGIN_COLUMNS) {
      if (await hasAccountsColumn(column.name)) continue;
      const type = process.env.DATABASE_ENGINE === "sqlite" ? column.type.replace("TINYINT", "INTEGER").replace("VARCHAR(64)", "TEXT") : column.type;
      try {
        await query(`ALTER TABLE accounts ADD COLUMN ${column.name} ${type}`);
      } catch (error) {
        // Another realm, or the Gateway, starting at the same moment may have added it first.
        if (!(await hasAccountsColumn(column.name))) throw error;
      }
    }
    settingsOnAccount = true;
    return true;
  } catch (error) {
    log.error(`The accounts login columns could not be added, so no login can succeed until they are: ${error}`);
    return false;
  }
}

type CachedMap = typeof mapCache extends Map<string, infer V> ? V : never;

const mapCache: Map<
  string,
  {
    warps: Record<string, WarpObject>;
    /** The warps flat, in the order for...in over `warps` yields: the collision hot path loops this, not the record. */
    warpList: WarpObject[];
    collisionRLE?: number[];
    /** A world's collision (modules/worldmaps.ts): one bit per tile, in place of the run lengths. */
    collisionBits?: WorldBits;
    grid?: Uint8Array;
    width: number;
    height: number;
    tileWidth: number;
    tileHeight: number;
  }
> = new Map();

function cacheWorldMap(mapKey: string): CachedMap | undefined {
  const world = getWorldMap(mapKey);
  if (!world) return undefined;

  const warps = world.properties?.warps;
  const entry: CachedMap = {
    ...warpsOf(warps),
    collisionBits: world.collision,
    width: world.width,
    height: world.height,
    tileWidth: world.tileWidth,
    tileHeight: world.tileHeight,
  };

  mapCache.set(mapKey, entry);
  return entry;
}

// Both shapes of a map's warps: the record (keyed by name, else index) and the flat list in for...in order.
function warpsOf(raw: unknown): { warps: Record<string, WarpObject>; warpList: WarpObject[] } {
  const warps = (Array.isArray(raw)
    ? Object.fromEntries((raw as WarpObject[]).map((warp, idx) => [warp.name ?? String(idx), warp]))
    : (raw || {})) as Record<string, WarpObject>;
  const warpList: WarpObject[] = [];
  for (const key in warps) warpList.push(warps[key]);
  return { warps, warpList };
}

function queryRLE(rleData: number[], targetIndex: number): number {
  if (!rleData || rleData.length < 2) return 0;

  let currentIndex = 0;

  for (let i = 2; i < rleData.length; i += 2) {
    const value = rleData[i];
    const count = rleData[i + 1];

    if (currentIndex + count > targetIndex) {
      return value;
    }

    currentIndex += count;
  }

  return 0;
}

export async function hasLineOfSight(
  startX: number,
  startY: number,
  endX: number,
  endY: number,
  map: string,
  maxDistance: number = 200
): Promise<boolean> {
  const mapKey = map.replace(".json", "");

  const distance = Math.sqrt(Math.pow(endX - startX, 2) + Math.pow(endY - startY, 2));
  if (distance > maxDistance) return false;

  let mapDataCached = mapCache.get(mapKey) ?? cacheWorldMap(mapKey);
  if (!mapDataCached) {
    const mapProperties = (await assetCache.get("mapProperties")) as MapProperties[];
    const mapData = byMap(mapProperties, mapKey);
    if (!mapData) return false;

    const collisionData = await assetCache.getNested(mapKey, "collision");
    if (!collisionData || !Array.isArray(collisionData)) return false;

    mapDataCached = {
      ...warpsOf(mapData.warps),
      collisionRLE: collisionData,
      width: collisionData[0],
      height: collisionData[1],
      tileWidth: mapData.tileWidth,
      tileHeight: mapData.tileHeight,
    };

    mapCache.set(mapKey, mapDataCached);
  }

  const { collisionRLE, collisionBits, width, height, tileWidth, tileHeight } = mapDataCached;

  if (!collisionRLE && !collisionBits) return false;

  const startTileX = Math.floor(startX / tileWidth);
  const startTileY = Math.floor(startY / tileHeight);
  const endTileX = Math.floor(endX / tileWidth);
  const endTileY = Math.floor(endY / tileHeight);

  if (startTileX < 0 || startTileY < 0 || startTileX >= width || startTileY >= height) return false;
  if (endTileX < 0 || endTileY < 0 || endTileX >= width || endTileY >= height) return false;

  const dx = Math.abs(endTileX - startTileX);
  const dy = Math.abs(endTileY - startTileY);
  const sx = startTileX < endTileX ? 1 : -1;
  const sy = startTileY < endTileY ? 1 : -1;
  let err = dx - dy;

  let currentX = startTileX;
  let currentY = startTileY;

  while (true) {

    if (currentX >= 0 && currentX < width && currentY >= 0 && currentY < height) {
      const tileIndex = currentY * width + currentX;
      const tileValue = collisionBits ? collisionBits.isSet(currentX, currentY) : queryRLE(collisionRLE!, tileIndex);

      if (tileValue !== 0) {
        return false;
      }
    }

    if (currentX === endTileX && currentY === endTileY) {
      break;
    }

    const e2 = 2 * err;
    if (e2 > -dy) {
      err -= dy;
      currentX += sx;
    }
    if (e2 < dx) {
      err += dx;
      currentY += sy;
    }
  }

  return true;
}

const player = {
  clear: async () => {
    try {
      // Reset all accounts
      await query(
        // Not twofa_pending: a login waiting on its second step stays waiting across a restart.
        "UPDATE accounts SET verification_code = NULL, party_id = NULL"
      );
      // Every party is deleted below, so no character is in one.
      await query("UPDATE characters SET party_id = NULL");

      const guestUsernames = "(SELECT username FROM accounts WHERE guest_mode = 1)";
      await query(`DELETE FROM permissions WHERE username IN ${guestUsernames}`);

      // Delete parties led by guests
      await query(`DELETE FROM parties WHERE leader IN ${guestUsernames}`);

      const guestGuilds = `(SELECT id FROM guilds WHERE leader IN ${guestUsernames})`;
      await query(`UPDATE characters SET guild_id = NULL WHERE guild_id IN ${guestGuilds}`);
      for (const table of ["guild_ranks", "guild_members"]) {
        await query(`DELETE FROM ${table} WHERE guild_id IN ${guestGuilds}`)
          .catch((error) => log.error(`The ${table} rows of guilds led by guests could not be deleted: ${error}`));
      }
      await query(`DELETE FROM guilds WHERE leader IN ${guestUsernames}`);

      // Clear all parties
      if (process.env.DATABASE_ENGINE === "sqlite") {
        await query("DELETE FROM parties");
      } else {
        await query("TRUNCATE TABLE parties");
      }

      for (const [table, column] of GUEST_NAMED) {
        const sql = `DELETE FROM ${table} WHERE ${column} LIKE 'guest!_%' ESCAPE '!'`;
        if (process.env.DATABASE_ENGINE === "sqlite") {
          await query(sql);
          continue;
        }
        while (true) {
          await query(`${sql} LIMIT ${GUEST_DELETE_BATCH}`);
          // The row count does not survive the worker's postMessage, so look for what is left.
          const left: any[] = await query(`SELECT 1 FROM ${table} WHERE ${column} LIKE 'guest!_%' ESCAPE '!' LIMIT 1`);
          if (!left || left.length === 0) break;
        }
      }

      // What guests learned to craft, the effects of items they used, their subclass hotbars and their talents: these tables have no foreign key to take their rows along with the character.
      for (const table of ["character_professions", "crafting_known", "item_effects", "subclass_hotbars", "character_talents"]) {
        await query(`DELETE FROM ${table} WHERE character_id IN (SELECT id FROM characters WHERE account_id IN (SELECT id FROM accounts WHERE guest_mode = 1))`)
          .catch((error) => log.error(`The ${table} rows of guests could not be deleted: ${error}`));
      }

      // Delete guest accounts, and with them their characters and the rows of those
      await query("DELETE FROM accounts WHERE guest_mode = 1");
    } finally {
      await Promise.all(CLEANED.map((name) => dropAllRows(name)));
      await Promise.all([reloadTable("parties"), reloadTable("guilds"), reloadTable("guild_ranks"), reloadTable("guild_members"), reloadTable("mutes"), allAccounts.reload()]);
    }
  },
  register: async (
    username: string,
    password_hash: string,
    email: string,
    req: any,
    guest: boolean
  ) => {
    if (!username || !password_hash || !email)
      return { error: "Missing fields" };
    username = username.toLowerCase();
    email = email.toLowerCase();

    if (!guest && username.startsWith("guest_"))
      return { error: "Username cannot start with 'guest_'" };

    const usernameExists = (await player.findByUsername(username)) as string[];
    if (usernameExists && usernameExists.length != 0)
      return { error: "Username already exists" };

    const emailExists = (await player.findByEmail(email)) as string[];
    if (emailExists && emailExists.length != 0)
      return { error: "Email already exists" };

    const response = await query(
      "INSERT INTO accounts (email, username, token, password_hash, ip_address, geo_location, map, position, guest_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      [
        email,
        username,
        null,
        password_hash,
        req.ip,
        req.headers["cf-ipcountry"],
        defaultMap,
        "0,0",
        guest ? 1 : 0,
      ]
    ).catch((err) => {
      log.error(err);
      return { error: "An unexpected error occurred" };
    });
    if (!response) return { error: "An unexpected error occurred" };

    try {
      // The account's character, under the same name, and its rows by the character's id.
      let accountId = Number((response as any)?.lastInsertRowid ?? (response as any)?.insertId);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        const [made] = ((await query("SELECT id FROM accounts WHERE username = ?", [username])) as any[]) || [];
        accountId = Number(made?.id);
      }
      if (!Number.isInteger(accountId) || accountId <= 0) throw new Error(`The account ${username} was not found after it was made`);
      await query(
        "INSERT INTO characters (account_id, name, name_key, map, position, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        [accountId, username, username, defaultMap, "0,0", Date.now()]
      );
      const characterId = await needCharacterId(username);
      await query("UPDATE accounts SET active_character_id = ? WHERE id = ?", [characterId, accountId]);

      await query(
        "INSERT INTO stats (character_id, health, max_health, mana, max_mana, xp, max_xp, level, stat_critical_damage, stat_critical_chance) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [characterId, 100, 100, 100, 100, 0, 100, 1, 10, 10]
      );

      const levels: [string, number][] = [
        ["fps", DEFAULT_CONFIG.fps],
        ["music_volume", DEFAULT_CONFIG.music_volume],
        ["effects_volume", DEFAULT_CONFIG.effects_volume],
        ...(ambienceColumn ? [["ambience_volume", DEFAULT_CONFIG.ambience_volume] as [string, number]] : []),
        ...(weatherColumn ? [["weather_volume", DEFAULT_CONFIG.weather_volume] as [string, number]] : []),
        ["muted", 0],
      ];
      await query(
        `INSERT INTO clientconfig (character_id, ${levels.map(([column]) => column).join(", ")}) VALUES (?, ${levels.map(() => "?").join(", ")})`,
        [characterId, ...levels.map(([, value]) => value)]
      );

      await query(
        "INSERT INTO currency (character_id, copper, silver, gold) VALUES (?, ?, ?, ?)",
        [characterId, 0, 0, 0]
      );

      await query(
        "INSERT INTO equipment (character_id) VALUES (?)",
        [characterId]
      );

      await query("INSERT INTO collectables (type, item, character_id) VALUES (?, ?, ?)", ["mount", "unicorn", characterId]);
      // No spell is given here: the character learns its class's spells for its level at its first login (classes.ts).
    } finally {
      // A cache that looked for this name before now holds that it has no rows: the new ones are read.
      await Promise.all([
        accountRows.drop(username),
        statRows.drop(username),
        configRows.drop(username),
        ...["currency", "equipment", "collectables", "learned_spells"].map((name) => dropRows(name, username)),
      ]);
    }

    return username;
  },
  verify: async (session_id: string) => {

    const response = (await query(
      "SELECT verified FROM accounts WHERE session_id = ?",
      [session_id]
    )) as any[];

    if (response[0]?.verified) return true;
    return false;
  },
  findByUsername: async (username: string): Promise<unknown[] | undefined> => {
    if (!username) return;
    username = username.toLowerCase();
    const account = await accountRows.get(username);
    // A character, by the name it goes by: never an account's own username, which no other player is told.
    return account && hasCharacter(account) ? [{ username: shownName(account) }] : [];
  },
  /** The accounts with this username or, for a player who is online, this session id. */
  findPlayerInDatabase: async (username?: string, id?: string) => {
    if (!username && !id) return;
    if (username) username = username.toLowerCase();
    const found: AccountRow[] = [];
    for (const name of [username, id ? playerCache.get(id)?.username : undefined]) {
      const account = name ? await accountRows.get(name) : null;
      if (account && !found.some((other) => other.id === account.id)) found.push(account);
    }
    return found.filter(hasCharacter).map((account) => ({ username: shownName(account), banned: account.banned }));
  },
  findAccount: async (username?: string, id?: number) => {
    if (!username && !id) return null;
    const account = id ? await accountById(id) : await accountRows.get(username as string);
    if (!account) return null;
    // By account id, the account's first character when the row found is the account's own.
    const name = hasCharacter(account) ? shownName(account) : id ? (await firstCharacterOf(Number(account.id))) ?? account.username : account.username;
    return {
      id: account.id,
      username: name,
      session_id: sessionOf(name) ?? null,
      banned: account.banned,
      is_dead: account.is_dead,
    };
  },
  searchAccounts: async (search: string, limit: number) => {
    if (!search) return [];
    const matches = like(`%${search.toLowerCase()}%`);
    const found = await allAccounts.filter((account) => matches(account.username));
    return found
      .sort((a, b) => String(a.username).localeCompare(String(b.username)))
      .slice(0, Math.max(1, Math.trunc(limit) || 1));
  },
  /** What the engine holds of an account: the columns it writes, as the database has them. Null when there is no such account. */
  getAccount: async (username: string) => {
    if (!username) return null;
    return accountRows.get(username);
  },
  findByEmail: async (email: string) => {
    if (!email) return;
    const response = await query("SELECT email FROM accounts WHERE email = ?", [
      email,
    ]);
    return response;
  },
  getLocation: async (player: Player) => {
    const username = player.username || player.id;
    const account = await accountByNameOrSession(username);
    const map = account?.map as string;
    const position: PositionData = {
      x: Math.round(Number(account?.position?.split(",")[0])),
      y: Math.round(Number(account?.position?.split(",")[1])),
      direction: account?.direction || "down",
    };

    if (
      !map ||
      (!position.x && position.x.toString() != "0") ||
      (!position.y && position.y.toString() != "0")
    ) {
      return null;
    }

    return { map, position };
  },
  setLocation: async (
    session_id: string,
    map: string,
    position: PositionData,
    who?: CharacterRef
  ) => {
    if (!session_id || !map || !position) return;
    const at = `${Math.round(position.x)},${Math.round(position.y)}`;
    const online = playerCache.get(session_id);
    const username = usernameOfSession(session_id) ?? (who?.username ? who.username.toLowerCase() : undefined);
    const carried = [online?.characterId, who?.characterId].find(isId);
    const characterId = carried !== undefined ? Number(carried) : await characterIdOf(username);
    if (characterId === null) return noCharacterFor("location", session_id, username);
    // The character's row, while the session is still its account's: a write for a session taken since changes none.
    const response = await writing(accountRows, username, () => query(
      "UPDATE characters SET map = ?, position = ?, direction = ? WHERE id = ? AND account_id IN (SELECT id FROM accounts WHERE session_id = ?)",
      [map, at, position.direction, characterId, session_id]
    ));
    if (username && changedRows(response)) {
      await wrote(accountRows, username, { map, position: at, direction: position.direction as string }, text(map, position.direction));
    }
    return response;
  },
  arriveAt: async (session_id: string, map: string, position: PositionData): Promise<boolean> => {
    if (!session_id || !map || !position) return false;
    const response = await player.setLocation(session_id, map, position);
    if (changedRows(response)) return true;
    const username = usernameOfSession(session_id);
    const held = username ? await accountByNameOrSession(username) : null;
    const mapName = (name: unknown) => String(name ?? "").replaceAll(".json", "");
    return !!held && mapName(held.map) === mapName(map) && held.position === `${Math.round(position.x)},${Math.round(position.y)}`;
  },
  /** setLocation for a player who is offline, and so has no session id to be found by. */
  setLocationByUsername: async (
    username: string,
    map: string,
    position: PositionData
  ) => {
    if (!username || !map || !position) return;
    const at = `${Math.round(position.x)},${Math.round(position.y)}`;
    const response = await writing(accountRows, username, () => needCharacterId(username).then((characterId) => query(
      "UPDATE characters SET map = ?, position = ?, direction = ? WHERE id = ?",
      [map, at, position.direction, characterId]
    )));
    await wrote(accountRows, username, { map, position: at, direction: position.direction as string }, text(map, position.direction));
    return response;
  },
  saveFenced: async (
    who: CharacterRef,
    epoch: number,
    stats: StatsData | null,
    location: { map: string; position: PositionData }
  ): Promise<"saved" | "fenced"> => {
    const name = String(who.username).toLowerCase();
    const at = `${Math.round(location.position.x)},${Math.round(location.position.y)}`;
    const direction = location.position.direction as string;
    const savedAt = lastSavedAt = Math.max(Date.now(), lastSavedAt + 1);
    const { characterId, accountId } = await idsOf(who);
    // The guard is the account's (owner epoch, session); the location is the character's, the stats its rows.
    const statements = [{
      sql: "UPDATE accounts SET saved_at = ? WHERE id = ? AND owner_epoch = ? AND (session_server = ? OR session_server IS NULL)",
      values: [savedAt, accountId, epoch, SESSION_SERVER] as unknown[],
      mustChange: true,
    }, {
      sql: "UPDATE characters SET map = ?, position = ?, direction = ? WHERE id = ?",
      values: [location.map, at, direction, characterId],
      mustChange: false,
    }];
    const savedStats = stats && stats.health && stats.max_health && stats.mana && stats.max_mana
      ? { health: stats.health, max_health: stats.max_health, mana: stats.mana, max_mana: stats.max_mana }
      : null;
    if (savedStats) {
      statements.push({
        sql: "UPDATE stats SET health = ?, max_health = ?, mana = ?, max_mana = ? WHERE character_id = ?",
        values: [savedStats.health, savedStats.max_health, savedStats.mana, savedStats.max_mana, characterId],
        mustChange: false,
      });
    }
    try {
      await writing(accountRows, name, () => transaction(statements));
    } catch (error) {
      if (error instanceof GuardError) return "fenced";
      if (savedStats) await statRows.drop(name);
      throw error;
    }
    await wrote(accountRows, name, { map: location.map, position: at, direction }, text(location.map, direction));
    if (savedStats) await wrote(statRows, name, savedStats, whole(...Object.values(savedStats)));
    return "saved";
  },
  /** The owner epoch and the last fenced save time of account `accountId` (cells phase 7). Null for no account. */
  saveStamp: async (accountId: number): Promise<{ ownerEpoch: number; savedAt: number } | null> => {
    if (!Number.isSafeInteger(Number(accountId)) || Number(accountId) <= 0) return null;
    const rows = (await query("SELECT owner_epoch, saved_at FROM accounts WHERE id = ?", [Number(accountId)])) as any[];
    if (!rows?.[0]) return null;
    return { ownerEpoch: Number(rows[0].owner_epoch) || 0, savedAt: Number(rows[0].saved_at) || 0 };
  },
  setDeadState: async (
    username: string,
    isDead: number,
    corpse: { map: string; x: number; y: number } | null
  ) => {
    if (!username) return;
    const state = {
      is_dead: isDead,
      corpse_map: corpse?.map || null,
      corpse_x: corpse ? Math.round(corpse.x) : null,
      corpse_y: corpse ? Math.round(corpse.y) : null,
    };
    const response = await writing(accountRows, username, () => needCharacterId(username).then((characterId) => query(
      "UPDATE characters SET is_dead = ?, corpse_map = ?, corpse_x = ?, corpse_y = ? WHERE id = ?",
      [state.is_dead, state.corpse_map, state.corpse_x, state.corpse_y, characterId]
    )));
    await wrote(accountRows, username, state, whole(isDead) && (!corpse || (text(corpse.map) && whole(state.corpse_x, state.corpse_y))));
    return response;
  },
  setSessionId: async (
    token: string,
    sessionId: string
  ): Promise<boolean | string> => {
    if (!token || !sessionId) return false;

    const sid = String(sessionId);
    const accountResult = await query(
      "SELECT username, banned, token_expires, twofa_pending, email_verified, guest_mode FROM accounts WHERE token = ?",
      [token]
    ) as any[];
    const username = accountResult[0]?.username as string;
    if (!username) return false;
    if (!tokenLive(accountResult[0])) {
      log.debug(`Token of ${username} has expired`);
      await query("UPDATE accounts SET token = NULL, token_expires = NULL WHERE token = ?", [token]);
      return false;
    }
    const refused = loginStepMissing(accountResult[0]);
    if (refused) {
      log.debug(`Login of ${username} refused: ${refused}`);
      return false;
    }

    if (accountResult[0]?.banned === 1) {
      log.debug(`User ${username} is banned`);
      await player.logout(sid);
      return false;
    }

    await query(
      `UPDATE accounts
       SET session_id = ?, online = 1, session_server = ?, session_seen = ?
       WHERE token = ?
         AND (online = 0 OR session_id IS NULL OR session_id = ?)`,
      [sid, SESSION_SERVER, Date.now(), token, sid]
    );

    // Verify the claim succeeded by reading back the session_id
    const verifyResult = await query(
      "SELECT session_id FROM accounts WHERE token = ?",
      [token]
    ) as any[];

    if (String(verifyResult[0]?.session_id ?? "") === sid) {
      return username;
    }

    // Claim failed - another session is active. Resolve it.
    const existingSessionResult = await query(
      "SELECT session_id, session_server, session_seen FROM accounts WHERE username = ?",
      [username]
    ) as any[];

    const existingSessionId = existingSessionResult[0]?.session_id;

    if (String(existingSessionId ?? "") === sid) {
      return false;
    }

    if (heldElsewhere(existingSessionResult[0])) {
      log.info(`Login of ${username} refused: online on realm ${existingSessionResult[0].session_server}`);
      return false;
    }

    if (existingSessionId) {
      log.info(`Clearing existing session for ${username} to allow new login`);
      await player.clearSessionId(existingSessionId);
    }

    // Retry the atomic claim now that the existing session is cleared
    await query(
      `UPDATE accounts
       SET session_id = ?, online = 1, session_server = ?, session_seen = ?
       WHERE token = ?
         AND (online = 0 OR session_id IS NULL OR session_id = ?)`,
      [sid, SESSION_SERVER, Date.now(), token, sid]
    );

    // Verify the retry claim succeeded
    const retryVerifyResult = await query(
      "SELECT session_id FROM accounts WHERE token = ?",
      [token]
    ) as any[];

    return String(retryVerifyResult[0]?.session_id ?? "") === sid ? username : false;
  },
  /** Vouches for the sessions this realm holds (see heldElsewhere): run every SESSION_HEARTBEAT_MS. */
  markSessionsHeld: async () => {
    await query("UPDATE accounts SET session_seen = ? WHERE session_server = ? AND online = 1", [Date.now(), SESSION_SERVER]);
  },
  getSessionId: async (token: string) => {
    if (!token) return;
    const response = await query(
      "SELECT session_id FROM accounts WHERE token = ? AND token_expires > ?",
      [token, Date.now()]
    );
    return response;
  },
  logout: async (session_id: string) => {
    if (!session_id) return;
    const response = await query(
      "UPDATE accounts SET token = NULL, online = ?, session_id = NULL, verification_code = NULL, verified = ? WHERE session_id = ?",
      [0, 0, session_id]
    );
    return response;
  },
  clearSessionId: async (session_id: string) => {
    if (!session_id) return;
    const response = await query(
      "UPDATE accounts SET session_id = NULL, online = ? WHERE session_id = ?",
      [0, session_id]
    );
    return response;
  },
  login: async (username: string, password: string) => {
    if (!username || !password) return;
    username = username.toLowerCase();

    const response = (await query(
      "SELECT username, banned, token, token_expires, password_hash FROM accounts WHERE username = ?",
      [username]
    )) as {
      username: string;
      banned: number;
      token: string;
      token_expires: number | null;
      password_hash: string;
    }[];
    if (response.length === 0 || response[0].banned === 1) {
      log.debug(`User ${username} failed to login`);
      return;
    }

    const isValid = await verify(password, response[0].password_hash);
    if (!isValid) {
      log.debug(`User ${username} failed to login`);
      return;
    }

    const existingToken = response[0].token && tokenLive(response[0]) ? response[0].token : null;
    const token = existingToken || (await player.setToken(username));

    log.debug(`User ${username} logged in`);

    await query(
      "UPDATE accounts SET last_login = CURRENT_TIMESTAMP WHERE username = ?",
      [username]
    );
    return token;
  },
  getUsernameBySession: async (session_id: string) => {
    if (!session_id) return;
    const online = playerCache.get(session_id);
    // username: the character's name; id: the account's (userid).
    return online?.username ? [{ username: online.username, id: online.userid }] : [];
  },
  /** The session a username is online under: nothing when they are not online. */
  getSessionIdByUsername: async (username: string): Promise<any> => {
    if (!username) return;
    return sessionOf(username);
  },
  getPartyIdByUsername: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return (await accountRows.get(username))?.party_id;
  },
  /** The account's username (not a character's) of a live token. The character a token plays is loginCharacterOf's. */
  getUsernameByToken: async (token: string) => {
    if (!token) return;
    const response = await query(
      "SELECT username FROM accounts WHERE token = ? AND token_expires > ?",
      [token, Date.now()]
    );
    return response;
  },
  getEmail: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const response = (await query(
      "SELECT email FROM accounts WHERE username = ?",
      [username]
    )) as any;
    return response[0]?.email;
  },
  returnHome: async (session_id: string) => {
    if (!session_id) return;
    const username = usernameOfSession(session_id);
    const online = playerCache.get(session_id);
    const characterId = Number(online?.characterId) > 0 ? Number(online.characterId) : await characterIdOf(username);
    if (characterId === null) return noCharacterFor("return home", session_id, username);
    const response = await writing(accountRows, username, () => query(
      "UPDATE characters SET map = ?, position = '0,0' WHERE id = ? AND account_id IN (SELECT id FROM accounts WHERE session_id = ?)",
      [defaultMap, characterId, session_id]
    ));
    if (username && changedRows(response)) await wrote(accountRows, username, { map: defaultMap, position: "0,0" });
    return response;
  },
  setToken: async (username: string) => {
    const token = randomBytes(32);
    if (!username || !token) return;

    const response = await query(
      "UPDATE accounts SET token = ?, token_expires = ? WHERE username = ?",
      [token, Date.now() + TOKEN_LIFETIME_MS, username]
    );
    if (!response) return;

    return token;
  },
  /** Whether a username is online on this server, as the rows `SELECT online` gave. */
  isOnline: async (username: string) => {
    if (!username) return;
    return [{ online: playerCache.getByUsername(username) ? 1 : 0 }];
  },
  isBanned: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const account = await accountRows.get(username);
    return account ? [{ banned: account.banned }] : [];
  },
  /** The players online on a map, with their position as it is stored. */
  getPlayers: async (map: string) => {
    if (!map) return;
    const on = map.replace(".json", "");
    return Object.values(playerCache.list())
      .filter((online: any) => online?.username && String(online.location?.map ?? "").replace(".json", "") === on)
      .map((online: any) => ({
        username: online.username,
        id: String(online.id),
        position: `${Math.round(online.location.position?.x)},${Math.round(online.location.position?.y)}`,
        map: online.location.map,
      }));
  },
  /** The map the player online under a session is on. */
  getMap: async (session_id: string) => {
    if (!session_id) return;
    return playerCache.get(session_id)?.location?.map as string;
  },
  isAdmin: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return (await accountRows.get(username))?.role === 1;
  },
  isGuest: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return (await accountRows.get(username))?.guest_mode === 1;
  },
  toggleAdmin: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const account = await accountRows.get(username);
    if (!account) return false;
    // The role is the account's: written by its id, whatever the character's name.
    const accountId = isId(account.id) ? Number(account.id) : (await idsOf({ username }).catch(() => ({ accountId: 0 }))).accountId;
    if (!isId(accountId)) {
      log.error(`The admin role of ${username} was not changed: its account was not found`);
      return false;
    }
    const role = account.role === 1 ? 0 : 1;
    const response = (await writing(accountRows, username, () => query(
      "UPDATE accounts SET role = ? WHERE id = ?",
      [role, accountId]
    ))) as any;
    if (!response) return;
    await accountRows.patch(username, { role });
    const admin = role === 1;

    if (!admin) {
      (await writing(accountRows, username, () => query(
        "UPDATE characters SET stealth = 0, noclip = 0 WHERE account_id = ?",
        [accountId]
      ))) as any;
      await accountRows.patch(username, { stealth: 0, noclip: 0 });
      await permissions.clear(username);
    }
    for (const name of await siblingsOf(username)) {
      if (!sameName(name, username)) await accountRows.drop(name);
    }
    log.debug(`${username} admin status has been updated to ${admin}`);
    return admin;
  },
  isStealth: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return (await accountRows.get(username))?.stealth === 1;
  },
  toggleStealth: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const account = await accountRows.get(username);
    if (!account) return false;
    // Only an admin's stealth changes.
    if (account.role !== 1) return account.stealth === 1;
    const stealth = account.stealth === 1 ? 0 : 1;
    (await writing(accountRows, username, async () => query(
      "UPDATE characters SET stealth = ? WHERE id = ?",
      [stealth, account.character_id ?? await needCharacterId(username)]
    ))) as any;
    await accountRows.patch(username, { stealth });
    return stealth === 1;
  },
  isNoclip: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return (await accountRows.get(username))?.noclip === 1;
  },
  toggleNoclip: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const account = await accountRows.get(username);
    if (!account) return false;
    const noclip = account.noclip === 1 ? 0 : 1;
    (await writing(accountRows, username, async () => query(
      "UPDATE characters SET noclip = ? WHERE id = ?",
      [noclip, account.character_id ?? await needCharacterId(username)]
    ))) as any;
    await accountRows.patch(username, { noclip });
    return noclip === 1;
  },
  /** The session a username is online under: nothing when they are not online. */
  getSession: async (username: string): Promise<any> => {
    if (!username) return;
    return sessionOf(username);
  },
  getStats: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const stats = await statRows.get(username);
    if (!stats) return [];
    return {
      health: stats.health,
      max_health: stats.max_health,
      total_max_health: stats.max_health,
      mana: stats.mana,
      max_mana: stats.max_mana,
      total_max_mana: stats.max_mana,
      level: stats.level,
      xp: stats.xp,
      max_xp: stats.max_xp,
      stat_critical_chance: stats.stat_critical_chance,
      stat_critical_damage: stats.stat_critical_damage,
      stat_armor: stats.stat_armor,
      stat_damage: stats.stat_damage,
      stat_healing: stats.stat_healing,
      stat_health: stats.stat_health,
      stat_mana: stats.stat_mana,
      stat_avoidance: stats.stat_avoidance,
    };
  },
  setStats: async (who: CharacterRef | string, stats: StatsData) => {
    const ref: CharacterRef = typeof who === "string" ? { username: who } : who;
    let username = ref?.username;
    if (!username) return;
    username = username.toLowerCase();
    if (
      !stats.health ||
      !stats.max_health ||
      !stats.mana ||
      !stats.max_mana
    )
      return;
    const saved = {
      health: stats.health,
      max_health: stats.max_health,
      mana: stats.mana,
      max_mana: stats.max_mana,
    };
    const characterId = isId(ref.characterId) ? Number(ref.characterId) : await needCharacterId(username);
    const response = await writing(statRows, username, () => query(
      "UPDATE stats SET health = ?, max_health = ?, mana = ?, max_mana = ? WHERE character_id = ?",
      [
        saved.health,
        saved.max_health,
        saved.mana,
        saved.max_mana,
        characterId,
      ]
    ));
    await wrote(statRows, username, saved, whole(...Object.values(saved)));
    if (!response) return [];
    return response;
  },
  /** Every column a player's stats row holds; setStats writes only the four that change in play. */
  setBaseStats: async (username: string, stats: StatsData) => {
    if (!username || !stats) return;
    username = username.toLowerCase();
    const saved = {
      health: stats.health,
      max_health: stats.max_health,
      mana: stats.mana,
      max_mana: stats.max_mana,
      xp: stats.xp,
      max_xp: stats.max_xp,
      level: stats.level,
      stat_critical_damage: stats.stat_critical_damage,
      stat_critical_chance: stats.stat_critical_chance,
      stat_armor: stats.stat_armor,
      stat_damage: stats.stat_damage,
      stat_healing: stats.stat_healing || 0,
      stat_avoidance: stats.stat_avoidance,
    };
    const response = await writing(statRows, username, async () => query(
      "UPDATE stats SET health = ?, max_health = ?, mana = ?, max_mana = ?, xp = ?, max_xp = ?, level = ?, stat_critical_damage = ?, stat_critical_chance = ?, stat_armor = ?, stat_damage = ?, stat_healing = ?, stat_avoidance = ? WHERE character_id = ?",
      [...Object.values(saved), await needCharacterId(username)]
    ));
    await wrote(statRows, username, saved, whole(...Object.values(saved)));
    return response;
  },
  increaseXp: async (username: string, xp: number, batch?: Batch) => {
    if (!username) return;
    username = username.toLowerCase();

    const pending = batch && await batch.pending(statRows, username, async () => {
      const start = { stats: (await player.getStats(username)) as StatsData, saved: {} as Partial<StatsData>, leveledUp: false };
      batch.kept(() => Object.keys(start.saved).length ? wrote(statRows, username, start.saved, whole(...Object.values(start.saved))) : undefined);
      batch.after(async () => { if (start.leveledUp) await player.synchronizeStats(username); });
      batch.undone(() => statRows.drop(username));
      return start;
    });
    // A player with no stats row has nothing to add to.
    if (pending && Array.isArray(pending.stats)) return [];

    const stats = pending ? pending.stats : (await player.getStats(username)) as StatsData;
    let leveledUp = false;

    // The level cap, or with none the last level whose XP target still fits max_xp. At it nothing is gained.
    const levelLimit = xpLevelLimit();
    if (levelLimit > 0 && stats.level >= levelLimit) return { xp: stats.xp, level: stats.level, max_xp: stats.max_xp };

    // A character stored at an older cap with a full bar (xp = max_xp, before the bar was filled only when sent) starts
    // the level afresh once the cap is raised, so they earn the curve's target rather than levelling on 1 XP.
    if (stats.xp >= stats.max_xp) stats.xp = 0;
    // This level's target as the curve has it now (a curve changed since it was stored). Lowered below the XP already
    // held, the gain below levels them with the rest carried over.
    stats.max_xp = levelTarget(stats.level, stats.max_xp);

    while (xp > 0) {
      const xpToLevel = stats.max_xp - stats.xp;
      if (xp >= xpToLevel) {
        stats.level++;
        xp -= xpToLevel;
        stats.xp = 0;
        leveledUp = true;

        stats.max_xp = player.getNewMaxXp(stats.level);

        stats.max_health = player.getMaxHealthForLevel(stats.level);
        stats.max_mana = player.getMaxManaForLevel(stats.level);

        stats.health = stats.max_health;
        stats.mana = stats.max_mana;
        // At the limit the XP left over is dropped and the stored XP stays below max_xp (0); the bar shows full only
        // in what is sent (xpshown.ts), so a raised cap asks for this level's target.
        if (levelLimit > 0 && stats.level >= levelLimit) break;
      } else {
        stats.xp += xp;
        xp = 0;
      }
    }

    const saved: Partial<StatsData> = leveledUp
      ? { xp: stats.xp, max_xp: stats.max_xp, level: stats.level, max_health: stats.max_health, health: stats.health, max_mana: stats.max_mana, mana: stats.mana }
      : { xp: stats.xp, max_xp: stats.max_xp, level: stats.level };
    const sql = leveledUp
      ? "UPDATE stats SET xp = ?, max_xp = ?, level = ?, max_health = ?, health = ?, max_mana = ?, mana = ? WHERE character_id = ?"
      : "UPDATE stats SET xp = ?, max_xp = ?, level = ? WHERE character_id = ?";
    if (batch && pending) {
      Object.assign(pending.saved, saved);
      pending.leveledUp ||= leveledUp;
      batch.add({ sql, values: [...Object.values(saved), await needCharacterId(username)] });
      return { xp: stats.xp, level: stats.level, max_xp: stats.max_xp };
    }
    const characterId = await needCharacterId(username);
    const response = await writing(statRows, username, () => query(sql, [...Object.values(saved), characterId]));
    await wrote(statRows, username, saved, whole(...Object.values(saved)));
    if (leveledUp) {
      await player.synchronizeStats(username);
    }
    if (!response) return [];
    return {
      xp: stats.xp,
      level: stats.level,
      max_xp: stats.max_xp,
    };
  },
  getNewMaxXp: (level: number) => {
    return formula("xpToNextLevel")(level);
  },
  getMaxHealthForLevel: (level: number) => {
    return formula("maxHealth")(level);
  },
  getMaxManaForLevel: (level: number) => {
    return formula("maxMana")(level);
  },
  increaseLevel: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const response = await writing(statRows, username, async () => query(
      "UPDATE stats SET level = level + 1 WHERE character_id = ?",
      [await needCharacterId(username)]
    ));
    // One more than whatever the database held: read it rather than work it out.
    await statRows.drop(username);
    return response;
  },
  getConfig: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    const config = await configRows.get(username);
    return config ? [config] : [];
  },
  setConfig: async (session_id: string, data: any) => {
    if (!session_id) return;
    if (
      !data.fps ||
      typeof data.music_volume != "number" ||
      typeof data.effects_volume != "number" ||
      typeof data.muted != "boolean"
    )
      return [];
    const username = playerCache.get(session_id)?.username;
    if (!username) return [];
    // (the Ambience and Weather levels: only from a client that sends them, and only to a database that has the column)
    const ambience = ambienceColumn && typeof data.ambience_volume == "number";
    const weather = weatherColumn && typeof data.weather_volume == "number";
    // (Auto loot the same way; a yes or no, stored as 1 or 0)
    const autoLoot = autoLootColumn && typeof data.auto_loot == "boolean";
    const epilepsy = epilepsyColumn && typeof data.epilepsy_mode == "boolean";
    const saved: Record<string, number> = {
      fps: data.fps,
      music_volume: data.music_volume || 0,
      effects_volume: data.effects_volume || 0,
      ...(ambience ? { ambience_volume: data.ambience_volume || 0 } : {}),
      ...(weather ? { weather_volume: data.weather_volume || 0 } : {}),
      ...(autoLoot ? { auto_loot: data.auto_loot ? 1 : 0 } : {}),
      ...(epilepsy ? { epilepsy_mode: data.epilepsy_mode ? 1 : 0 } : {}),
    };
    const columns = Object.keys(saved);
    const characterId = await needCharacterId(username);
    if (settingsOnAccount) {
      const { accountId } = await idsOf({ username, characterId });
      // (what this client does not send stays as it was)
      const all = { ...settingsIn(await configRows.get(username)), ...settingsIn({ ...saved, muted: data.muted ? 1 : 0 }) };
      const written = await writing(configRows, username, () => query("UPDATE accounts SET client_settings = ? WHERE id = ?", [JSON.stringify(all), accountId]));
      await wrote(configRows, username, all);
      return written || [];
    }
    const response = await writing(configRows, username, () => query(
      `UPDATE clientconfig SET ${columns.map((column) => `${column} = ?`).join(", ")}, muted = ? WHERE character_id = ?`,
      [...columns.map((column) => saved[column]), data.muted, characterId]
    ));
    // A yes or no is stored, and read back, as 1 or 0.
    await wrote(configRows, username, { ...saved, muted: data.muted ? 1 : 0 }, whole(...Object.values(saved)));
    if (!response) return [];
    return response;
  },
  isInPvPZone: async (
    map: string,
    position: PositionData,
    playerProperties: PlayerProperties
  ) => {
    const playerWidth = playerProperties.width || 32;
    const playerHeight = playerProperties.height || 32;

    const mapKey = map.replace(".json", "");

    // A world's no-pvp zones are a bitset (modules/worldmaps.ts), a Tiled map's are run lengths
    const worldNoPvp = getWorldMap(mapKey)?.nopvp;
    const pvpData = worldNoPvp ? null : await assetCache.getNested(mapKey, "nopvp");

    if (!worldNoPvp && (!pvpData || !Array.isArray(pvpData) || pvpData.length < 3)) return true;

    // the held list (npcStreaming): only read here, never changed
    const mapPropertiesRaw = await readHeldList<MapProperties>("mapProperties");
    if (!mapPropertiesRaw) return true;

    const mapData = mapPropertiesRaw.find(m => m.name.replace(".json", "") === mapKey);
    if (!mapData) return true;
    const tileWidth = mapData.tileWidth;
    const tileHeight = mapData.tileHeight;

    const margin = 0.1;

    const left = Math.floor((position.x - playerWidth / 2 + margin) / tileWidth);
    const right = Math.floor((position.x + playerWidth / 2 - margin) / tileWidth);

    const top = Math.floor((position.y - playerHeight / 2 + playerHeight / 2 + margin) / tileHeight);
    const bottom = Math.floor((position.y + playerHeight / 2 - margin) / tileHeight);

    for (let tileY = top; tileY <= bottom; tileY++) {
      for (let tileX = left; tileX <= right; tileX++) {

        if (tileX < 0 || tileY < 0 || tileX >= mapData.width || tileY >= mapData.height) continue;

        const targetIndex = tileY * mapData.width + tileX;

        const tileValue = worldNoPvp ? worldNoPvp.isSet(tileX, tileY) : queryRLE(pvpData, targetIndex);

        if (tileValue !== 0) {
          return false;
        }
      }
    }

    return true;
  },
  checkCollisionSync: function (
    map: string,
    position: PositionData,
    playerProperties: PlayerProperties
  ) {
    const mapKey = map.replace(".json", "");
    const mapDataCached = mapCache.get(mapKey) ?? cacheWorldMap(mapKey);
    if (!mapDataCached) return { value: true, reason: "no_map_data" as const };

    const playerWidth = playerProperties.width || 32;
    const playerHeight = playerProperties.height || 32;
    const { warpList, collisionRLE, collisionBits, width, height, tileWidth, tileHeight } = mapDataCached;

    for (let i = 0; i < warpList.length; i++) {
      const warp = warpList[i];
      if (
        position.x + playerWidth / 2 > warp.position.x &&
        position.x - playerWidth / 2 < warp.position.x + warp.size.width &&
        position.y + playerHeight > warp.position.y &&
        position.y < warp.position.y + warp.size.height
      ) {
        return {
          value: true,
          reason: "warp_collision" as const,
          warp: { map: warp.map, x: warp.x, y: warp.y },
        };
      }
    }

    const margin = 0.1;

    const left = Math.floor((position.x - playerWidth / 2 + margin) / tileWidth);
    const right = Math.floor((position.x + playerWidth / 2 - margin) / tileWidth);

    const top = Math.floor((position.y - playerHeight / 2 + playerHeight / 2 + margin) / tileHeight);
    const bottom = Math.floor((position.y + playerHeight / 2 - margin) / tileHeight);

    for (let tileY = top; tileY <= bottom; tileY++) {
      for (let tileX = left; tileX <= right; tileX++) {

        if (tileX < 0 || tileY < 0 || tileX >= width || tileY >= height) continue;

        const tileIndex = tileY * width + tileX;
        const tileValue = collisionBits ? collisionBits.isSet(tileX, tileY) : collisionRLE ? queryRLE(collisionRLE, tileIndex) : 0;

        if (tileValue !== 0) return { value: true, reason: "tile_collision" as const, tile: { x: tileX, y: tileY } };
      }
    }

    return { value: false, reason: "no_collision" as const };
  },

  preloadMapCollision: async function (mapName: string): Promise<void> {
    const mapKey = mapName.replace(".json", "");
    if (mapCache.has(mapKey) || cacheWorldMap(mapKey)) return;

    const mapProperties = await assetCache.get("mapProperties") as MapProperties[];
    const mapData = byMap(mapProperties, mapKey);
    if (!mapData) {
      log.warn(`[preloadMapCollision] no mapProperties entry for "${mapKey}" - movement will be blocked (no_map_data)`);
      return;
    }

    let collisionData: any;
    try {
      const fetched = await assetCache.getNested(mapKey, "collision");
      collisionData = fetched !== undefined ? fetched : (await assetCache.get(mapKey))?.collision;
      if (!collisionData || !Array.isArray(collisionData)) {
        log.warn(`[preloadMapCollision] collision data for "${mapKey}" missing/not-array (${typeof collisionData}) - movement will be blocked`);
        return;
      }
    } catch (e) {
      log.warn(`[preloadMapCollision] fetch failed for "${mapKey}": ${e} - movement will be blocked`);
      return;
    }

    mapCache.set(mapKey, {
      ...warpsOf(mapData.warps),
      collisionRLE: collisionData,
      width: collisionData[0],
      height: collisionData[1],
      tileWidth: mapData.tileWidth,
      tileHeight: mapData.tileHeight,
    });
  },

  checkIfWouldCollide: async function (
    map: string,
    position: PositionData,
    playerProperties: PlayerProperties,
    mapPropertiesCache?: any
  ) {
    const playerWidth = playerProperties.width || 32;
    const playerHeight = playerProperties.height || 32;
    const mapKey = map.replace(".json", "");

    let mapDataCached = mapCache.get(mapKey) ?? cacheWorldMap(mapKey);
    if (!mapDataCached) {

      const mapProperties = mapPropertiesCache || (await assetCache.get("mapProperties")) as MapProperties[];
      const mapData = byMap(mapProperties, mapKey);
      if (!mapData) return { value: true, reason: "no_map_data" };

      let collisionData: any;
      try {
        const fetched = await assetCache.getNested(mapKey, "collision");
        collisionData = fetched !== undefined ? fetched : (await assetCache.get(mapKey))?.collision;
        if (!collisionData || !Array.isArray(collisionData)) return { value: true, reason: "no_collision_data" };
      } catch (err: any) {
        return { value: true, reason: "redis_error" };
      }

      mapDataCached = {
        ...warpsOf(mapData.warps),
        collisionRLE: collisionData,
        width: collisionData[0],
        height: collisionData[1],
        tileWidth: mapData.tileWidth,
        tileHeight: mapData.tileHeight,
      };

      mapCache.set(mapKey, mapDataCached);
    }

    const { warpList, collisionRLE, collisionBits, width, height, tileWidth, tileHeight } = mapDataCached;

    for (let i = 0; i < warpList.length; i++) {
      const warp = warpList[i];
      if (
        position.x + playerWidth / 2 > warp.position.x &&
        position.x - playerWidth / 2 < warp.position.x + warp.size.width &&
        position.y + playerHeight > warp.position.y &&
        position.y < warp.position.y + warp.size.height
      ) {
        return {
          value: true,
          reason: "warp_collision",
          warp: { map: warp.map, x: warp.x, y: warp.y },
        };
      }
    }

    const margin = 0.1;

    const left = Math.floor((position.x - playerWidth / 2 + margin) / tileWidth);
    const right = Math.floor((position.x + playerWidth / 2 - margin) / tileWidth);

    const top = Math.floor((position.y - playerHeight / 2 + playerHeight / 2 + margin) / tileHeight);
    const bottom = Math.floor((position.y + playerHeight / 2 - margin) / tileHeight);

    for (let tileY = top; tileY <= bottom; tileY++) {
      for (let tileX = left; tileX <= right; tileX++) {

        if (tileX < 0 || tileY < 0 || tileX >= width || tileY >= height) continue;

        const tileIndex = tileY * width + tileX;
        const tileValue = collisionBits ? collisionBits.isSet(tileX, tileY) : collisionRLE ? queryRLE(collisionRLE, tileIndex) : 0;

        if (tileValue !== 0) return { value: true, reason: "tile_collision", tile: { x: tileX, y: tileY } };
      }
    }

    return { value: false, reason: "no_collision" };
  },
  kick: async (username: string, wt: any) => {
    const session_id = sessionOf(username);
    if (session_id) {
      player.logout(session_id);
    }
    if (wt) wt.close();
  },
  ban: async (username: string, wt: any) => {
    if (!username) return;
    username = username.toLowerCase();
    const response = await setBanned(username, 1);
    for (const name of await siblingsOf(username)) {
      const session_id = await player.getSession(name);
      if (session_id) player.logout(session_id);
    }
    if (wt) wt.close();
    return response;
  },
  /** Lifts the ban of the account of the character named. */
  unban: async (username: string) => {
    if (!username) return;
    username = username.toLowerCase();
    return setBanned(username, 0);
  },
  /** The names of the characters (not deleted) of the account of the character named, itself among them. */
  charactersOf: async (username: string) => siblingsOf(String(username ?? "").toLowerCase()),
  /** The characters of an account, with their class and level, the first made first. For the admin tools. */
  accountCharacters: async (accountId: number): Promise<Array<{ name: string; classId: number | null; level: number }>> => {
    if (!isId(accountId)) return [];
    try {
      const rows = (await query(
        "SELECT c.name, c.class_id, s.level FROM characters c LEFT JOIN stats s ON s.character_id = c.id WHERE c.account_id = ? AND c.deleted_at IS NULL ORDER BY c.id",
        [Number(accountId)]
      )) as any[];
      return (Array.isArray(rows) ? rows : []).map((row) => ({
        name: String(row.name),
        classId: row.class_id === null || row.class_id === undefined ? null : Number(row.class_id),
        level: Number(row.level) || 1,
      }));
    } catch (error) {
      log.error(`The characters of account ${accountId} could not be read: ${error}`);
      return [];
    }
  },
  canAttack: async (
    self: Player,
    target: Player,
    playerProperties: PlayerProperties,
    maxPathfindingDistance: number = 300,
    harmful: boolean = true
  ): Promise<{ value: boolean; reason?: string }> => {

    const isSelf = self.id === target.id || sameName(self.username, target.username);

    if (!self || !target) return { value: false, reason: "invalid" };

    if (target.isStealth || self.isStealth) return { value: false, reason: "path_blocked" };

    // A player held in a cutscene, or one nobody can attack, is out of harm's way: a harmful cast at them fails as it does at someone unseen (cutsceneheld.ts).
    if (harmful && !isSelf && (isHeld(target) || modifierFlag(target, "no_target"))) return { value: false, reason: "path_blocked" };

    if (!self.stats || self.stats.health <= 0)
      return { value: false, reason: "dead" };

    if (
      !self.location ||
      !target.location ||
      bareMap(target.location.map) !== bareMap(self.location.map)
    )
      return { value: false, reason: "different_map" };

    if (self.isStealth || target.isStealth)
      return { value: false, reason: "stealth" };

    const targetPosition = target.location.position as unknown as PositionData;
    const selfPosition = self.location.position as unknown as PositionData;
    const direction = selfPosition.direction;

    if (!direction) {
      return { value: false, reason: "invalid_direction" };
    }

    const dx = targetPosition.x - selfPosition.x;
    const dy = targetPosition.y - selfPosition.y;
    const angle = Math.atan2(dy, dx) * (180 / Math.PI);

    const isFacingTarget = (targetAngle: number, tolerance: number = 45): boolean => {
      const minAngle = targetAngle - tolerance;
      const maxAngle = targetAngle + tolerance;

      if (minAngle < -180) {
        return angle >= (minAngle + 360) || angle <= maxAngle;
      } else if (maxAngle > 180) {
        return angle >= minAngle || angle <= (maxAngle - 360);
      }

      return angle >= minAngle && angle <= maxAngle;
    };

    const directionAngles: { [key: string]: number } = {
      right: 0,
      downright: 45,
      down: 90,
      downleft: 135,
      left: 180,
      upleft: -135,
      up: -90,
      upright: -45,
    };

    // (whoever stands on the very same spot, as a group does on arrival, is in no direction)
    if (!isSelf && (dx !== 0 || dy !== 0)) {
      const targetAngle = directionAngles[direction];
      if (targetAngle === undefined || !isFacingTarget(targetAngle)) {
        return { value: false, reason: "direction" };
      }
    }

    // A duel keeps out what has no part in it, and nothing harmful passes between its two before it has begun (duels.ts).
    if (!isSelf && duelShields(self.id, target.id, harmful)) return { value: false, reason: "nopvp" };
    // Dueling players bypass PvP zone restrictions: their duel overrides no-PvP zones.
    const inDuel = harmful && !isSelf && areDueling(String(self.id), String(target.id));
    if (!inDuel) {
      // Only a harmful spell answers to PVP=false and the no-PvP zones: a heal or a buff is cast anywhere.
      if (harmful && !isSelf && !pvpEnabled(self.username)) return { value: false, reason: "nopvp" };
      const map = self.location.map;
      const pvpAllowed = (position: { x: number; y: number }) => player.isInPvPZone(map, position as PositionData, playerProperties);
      if (await targetedCastRefused(harmful, selfPosition, targetPosition, pvpAllowed)) return { value: false, reason: "nopvp" };
    }

    const hasPath = await hasLineOfSight(
      selfPosition.x,
      selfPosition.y,
      targetPosition.x,
      targetPosition.y,
      self.location.map,
      maxPathfindingDistance
    );

    if (!isSelf) {
      if (!hasPath) {
        // Distinguish "out of range" from "line of sight blocked"
        const dist = Math.sqrt(dx * dx + dy * dy);
        if (dist > maxPathfindingDistance) {
          return { value: false, reason: "range" };
        }
        return { value: false, reason: "path_blocked" };
      }
      if (solidBetween(self.location.map, layerManager.getPlayerLayer(String(self.id)), selfPosition, targetPosition)) return { value: false, reason: "path_blocked" };
    }

    return { value: true, reason: "pvp" };
  },
  findClosestPlayer: (
    self: Player,
    players: Player[],
    range: number
  ): NullablePlayer => {
    if (!players) return null;
    if (!self.location?.position) return null;

    let closestPlayer = null;
    let closestDistance = range;
    const selfPosition = self.location.position as unknown as PositionData;
    for (const player of players) {
      if (player.location) {
        const position = player.location.position as unknown as PositionData;
        const distance = Math.sqrt(
          Math.pow(selfPosition.x - position.x, 2) +
            Math.pow(selfPosition.y - position.y, 2)
        );
        if (player.isStealth) continue;
        if (distance < closestDistance) {
          closestDistance = distance;
          closestPlayer = player;
        }
      }
    }
    return closestPlayer;
  },

  canMount: (player: Player): boolean => {

    if (!player || !player.stats) return false;

    return true;
  },
  saveHotBarConfig: async (username: string, hotbar: any) => {
    if (!username) return;
    username = username.toLowerCase();
    const hotbarString = JSON.stringify(hotbar);
    const response = await writing(configRows, username, async () => query(
      "UPDATE clientconfig SET hotbar_config = ? WHERE character_id = ?",
      [hotbarString, await needCharacterId(username)]
    ));
    await wroteLayout(username, "hotbar_config", hotbarString);
    return response;
  },
  saveInventoryConfig: async (username: string, inventoryConfig: any) => {
    if (!username) return;
    username = username.toLowerCase();

    const inventoryString = JSON.stringify(inventoryConfig);

    const response = await writing(configRows, username, async () => query(
      "UPDATE clientconfig SET inventory_config = ? WHERE character_id = ?",
      [inventoryString, await needCharacterId(username)]
    ));
    await wroteLayout(username, "inventory_config", inventoryString);
    return response;
  },

  synchronizeStats: async (username: string) => {
    const id = await player.getSessionIdByUsername(username);
    const pcache = playerCache.get(id);
    if (!pcache) return;
    const baseStats = await player.getStats(username) as StatsData;
    // Copied only now: a hit or a heal may have landed while the row was read.
    const currentStats = { ...pcache.stats };

    currentStats.total_max_health = currentStats.max_health;
    currentStats.total_max_mana = currentStats.max_mana;

    if (baseStats) {
      currentStats.stat_critical_chance = baseStats.stat_critical_chance || 0;
      currentStats.stat_critical_damage = baseStats.stat_critical_damage || 0;
      currentStats.stat_armor = baseStats.stat_armor || 0;
      currentStats.stat_damage = baseStats.stat_damage || 0;
      currentStats.stat_healing = baseStats.stat_healing || 0;
      currentStats.stat_avoidance = baseStats.stat_avoidance || 0;
    }
    currentStats.stat_resilience = 0;

    const equippedItems = Object.values(pcache.equipment).filter((eqItem: any) => eqItem !== null);
    const items = [];
    for (const equippedItemName of equippedItems) {
      const itemDetails = pcache.inventory.find((invItem: any) =>
        invItem.name.toLowerCase() === (equippedItemName as string).toLowerCase()
      );
      if (itemDetails) {
        items.push(itemDetails);
      }
    }

    if (pcache.equipment) {
      for (const slot in pcache.equipment) {
        const item = pcache.equipment[slot];
        if (!item) continue;
        const itemData = items.find((it: any) => it.name.toLowerCase() === item.toLowerCase()) as StatsData;
        currentStats.total_max_health += itemData?.stat_health || 0;
        currentStats.total_max_mana += itemData?.stat_mana || 0;
        currentStats.stat_critical_chance += itemData?.stat_critical_chance || 0;
        currentStats.stat_critical_damage += itemData?.stat_critical_damage || 0;
        currentStats.stat_armor += itemData?.stat_armor || 0;
        currentStats.stat_damage += itemData?.stat_damage || 0;
        currentStats.stat_healing += itemData?.stat_healing || 0;
        currentStats.stat_avoidance += itemData?.stat_avoidance || 0;
        currentStats.stat_resilience += itemData?.stat_resilience || 0;
      }
    }

    itemEffects.addTo(currentStats, pcache.username);
    addModifiersTo(currentStats, pcache);

    if (isSick(pcache)) {
      applySicknessToStats(currentStats, pcache);
    }

    return currentStats;
  },
  whitelistAdd: async (username: string): Promise<{ success: boolean; message: string }> => {
    if (!username) return { success: false, message: "Username is required" };
    username = username.toLowerCase().trim();

    // Add to in-memory set
    if (realmWhitelist.has(username)) {
      return { success: false, message: `${username} is already whitelisted` };
    }

    realmWhitelist.add(username);

    try {
      await query("INSERT INTO whitelist (realm, username) VALUES (?, ?)", [whitelistRealm(), username]);
      whitelistNameChanged({ add: username });
      return { success: true, message: `Added ${username} to whitelist` };
    } catch (error: any) {
      realmWhitelist.delete(username);
      if (error?.code === 'ER_DUP_ENTRY' || error?.message?.includes('UNIQUE constraint')) {
        return { success: false, message: `${username} is already whitelisted` };
      }
      log.error(`Failed to add whitelist entry: ${error}`);
      return { success: false, message: "Failed to save whitelist to database" };
    }
  },
  whitelistRemove: async (username: string): Promise<{ success: boolean; message: string }> => {
    if (!username) return { success: false, message: "Username is required" };
    username = username.toLowerCase().trim();

    // Remove from in-memory set
    if (!realmWhitelist.has(username)) {
      return { success: false, message: `${username} is not whitelisted` };
    }

    realmWhitelist.delete(username);

    try {
      await query("DELETE FROM whitelist WHERE realm = ? AND username = ?", [whitelistRealm(), username]);
      whitelistNameChanged({ remove: username });
      return { success: true, message: `Removed ${username} from whitelist` };
    } catch (error) {
      realmWhitelist.add(username);
      log.error(`Failed to remove whitelist entry: ${error}`);
      return { success: false, message: "Failed to remove whitelist from database" };
    }
  },
  GetPlayerLoginData: async (accountId: number, characterId: number) => {
    if (!Number.isFinite(Number(accountId)) || !Number.isFinite(Number(characterId))) return null;
    accountId = Number(accountId);
    characterId = Number(characterId);

    const [accountResult, characterResult] = await Promise.all([
      query("SELECT a.id, a.username, a.role, a.guest_mode FROM accounts a WHERE a.id = ?", [accountId]) as Promise<any[]>,
      query(
        `SELECT c.id, c.account_id, c.name, c.class_id, c.map, c.position, c.direction, c.stealth, c.noclip,
                c.party_id, c.guild_id, c.is_dead, c.corpse_map, c.corpse_x, c.corpse_y, c.deleted_at
         FROM characters c WHERE c.id = ?`,
        [characterId]
      ) as Promise<any[]>,
    ]);
    const account = accountResult?.[0];
    const character = characterResult?.[0];
    if (!account || !character) return null;
    if (Number(character.account_id) !== accountId) return null;
    if (character.deleted_at !== null && character.deleted_at !== undefined) return null;

    const accountUsername = String(account.username).toLowerCase();
    const username = String(character.name);
    const data = { ...character, role: account.role, guest_mode: account.guest_mode };

    const [
      statsResult,
      permsResult,
      currencyResult,
      friendsResult,
      configResult,
      questResult,
      questProgressResult,
      equipResult,
      guildResult,
      isSubscribed,
      settings,
    ] = await Promise.all([
      query("SELECT max_health, health, max_mana, mana, xp, max_xp, level, stat_critical_damage, stat_critical_chance, stat_armor, stat_damage, stat_healing, stat_health, stat_mana, stat_avoidance FROM stats WHERE character_id = ?", [characterId]) as Promise<any[]>,
      // Permissions are the account's.
      query("SELECT permissions FROM permissions WHERE username = ?", [accountUsername]) as Promise<any[]>,
      query("SELECT copper, silver, gold FROM currency WHERE character_id = ?", [characterId]) as Promise<any[]>,
      query("SELECT friends FROM friendslist WHERE character_id = ?", [characterId]) as Promise<any[]>,
      query("SELECT * FROM clientconfig WHERE character_id = ?", [characterId]) as Promise<any[]>,
      query("SELECT quest_id, state, accepted_at, completed_at, times_completed FROM quest_log WHERE character_id = ?", [characterId]) as Promise<any[]>,
      query("SELECT quest_id, objective_id, count FROM quest_objective_progress WHERE character_id = ?", [characterId]) as Promise<any[]>,
      query("SELECT head, body, helmet, necklace, shoulderguards, cape, chestplate, wristguards, gloves, belt, pants, boots, ring_1, ring_2, trinket_1, trinket_2, weapon, off_hand_weapon FROM equipment WHERE character_id = ?", [characterId]) as Promise<any[]>,
      data.guild_id ? query("SELECT name AS guild_name FROM guilds WHERE id = ?", [data.guild_id]) as Promise<any[]> : Promise.resolve([]),
      readSubscribed(accountUsername),
      accountSettings(accountId),
    ]);

    const stats = statsResult?.[0] || {};
    const perms = permsResult?.[0]?.permissions || [];
    const currency = currencyResult?.[0] || {};
    const friends = friendsResult?.[0]?.friends || "";
    const config = parseConfigJson(username, configResult?.[0]) || {};
    Object.assign(config, Object.keys(settings).length ? settings : await firstSettings(accountId));
    const questRows = questResult || [];
    const questProgressRows = questProgressResult || [];
    const equip = equipResult?.[0] || {};
    const guild = guildResult?.[0] || {};

    const questProgressByQuest = new Map<number, Record<number, number>>();
    for (const r of questProgressRows) {
      const qid = Number(r.quest_id);
      const bucket = questProgressByQuest.get(qid) || {};
      bucket[Number(r.objective_id)] = Number(r.count) || 0;
      questProgressByQuest.set(qid, bucket);
    }
    const questActive: QuestLogEntry[] = [];
    const questCompleted: number[] = [];
    for (const r of questRows) {
      const qid = Number(r.quest_id);
      if (r.state === "completed") {
        if (!questCompleted.includes(qid)) questCompleted.push(qid);
      } else {
        questActive.push({
          quest_id: qid,
          state: r.state === "ready" ? "ready" : "active",
          accepted_at: Number(r.accepted_at) || 0,
          completed_at: Number(r.completed_at) || 0,
          times_completed: Number(r.times_completed) || 0,
          progress: questProgressByQuest.get(qid) || {},
        });
      }
    }

    return {
      // The account's id, as before (the player cache's userid).
      id: accountId,
      username,
      accountId,
      accountUsername,
      characterId,
      location: {
        map: data.map,
        position: {
          x: Number(data.position?.split(",")[0] || 0),
          y: Number(data.position?.split(",")[1] || 0),
          direction: data.direction || "down"
        }
      },
      permissions: perms,
      stats: {
        max_health: stats.max_health,
        total_max_health: stats.max_health,
        health: stats.health,
        max_mana: stats.max_mana,
        total_max_mana: stats.max_mana,
        mana: stats.mana,
        xp: stats.xp,
        // the curve's target for this level, not the one stored when it began (the curve may have changed since)
        max_xp: levelTarget(stats.level, stats.max_xp),
        level: stats.level,
        stat_critical_chance: stats.stat_critical_chance || 0,
        stat_critical_damage: stats.stat_critical_damage || 0,
        stat_armor: stats.stat_armor || 0,
        stat_damage: stats.stat_damage || 0,
        stat_healing: stats.stat_healing || 0,
        stat_health: stats.stat_health || 0,
        stat_mana: stats.stat_mana || 0,
        stat_avoidance: stats.stat_avoidance || 0,
        absorbtion: 0
      },
      currency: {
        copper: currency.copper || 0,
        silver: currency.silver || 0,
        gold: currency.gold || 0
      },
      friends: friends ? friends.split(",").map((f: string) => f.trim()).filter((f: string) => f !== "") : [],
      party_id: data.party_id,
      guild_id: data.guild_id,
      guild_name: guild.guild_name || null,
      config: config.fps ? [{
        fps: config.fps,
        music_volume: config.music_volume,
        effects_volume: config.effects_volume,
        ambience_volume: config.ambience_volume ?? DEFAULT_CONFIG.ambience_volume,
        weather_volume: config.weather_volume ?? DEFAULT_CONFIG.weather_volume,
        auto_loot: Number(config.auto_loot) === 1,
        epilepsy_mode: Number(config.epilepsy_mode) === 1,
        muted: config.muted,
        hotbar_config: config.hotbar_config || null,
        inventory_config: config.inventory_config || null
      }] : [],
      questlog: {
        active: questActive,
        completed: questCompleted,
      },
      isAdmin: data.role === 1,
      isGuest: data.guest_mode === 1,
      isSubscribed,
      isStealth: data.stealth === 1,
      isNoclip: data.noclip === 1,
      isDead: Number(data.is_dead) || 0,
      corpse: data.corpse_map ? {
        map: data.corpse_map,
        x: Number(data.corpse_x) || 0,
        y: Number(data.corpse_y) || 0,
      } : null,
      // The character's class (systems/classes.ts): null while the character has none (made before classes).
      characterClass: data.class_id === null || data.class_id === undefined ? null : Number(data.class_id),
      equipment: {
        head: equip.head,
        body: equip.body,
        helmet: equip.helmet,
        necklace: equip.necklace,
        shoulderguards: equip.shoulderguards,
        cape: equip.cape,
        chestplate: equip.chestplate,
        wristguards: equip.wristguards,
        gloves: equip.gloves,
        belt: equip.belt,
        pants: equip.pants,
        boots: equip.boots,
        ring_1: equip.ring_1,
        ring_2: equip.ring_2,
        trinket_1: equip.trinket_1,
        trinket_2: equip.trinket_2,
        weapon: equip.weapon,
        off_hand_weapon: equip.off_hand_weapon
      }
    };
  },
};

export function clearMapCache(mapName?: string) {
  if (mapName) {
    const mapKey = mapName.replace(".json", "");
    mapCache.delete(mapKey);
    log.info(`Cleared map cache for: ${mapKey}`);
  } else {
    mapCache.clear();
    log.info("Cleared all map caches");
  }
}

export default player;
