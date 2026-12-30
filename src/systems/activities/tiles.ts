// The tiles activities are done on, as the map editor's Activities tab marks them: which activity a tile is for, the rule
// set it goes by, and whether a zone around it decides instead. Found here under a point of a map, for whoever clicks it.
import query, { transaction } from "../../controllers/sqldatabase";
import { byMap } from "../../modules/lookup";
import { serverFetch } from "../../modules/https_servers";
import log from "../../modules/logger";
import { getWorldMap, type WorldMap } from "../../modules/worldmaps";
import { zonesAt, type MapZone } from "../../modules/zones";
import assetCache from "../../services/assetCache";
import { tableCache } from "../../services/datacache";
import { Events, listener } from "../events";
import { works } from "./attempt";
import type { Activity } from "./model";
import type { RuleSet } from "./rulesets";
import { activities, activityById, groundRules, ruleSetById } from "./store";

/** A tile marked for an activity. With no rule set it works only in a zone that has one. */
export interface TileMark {
  activity: number;
  rule: number | null;
  /** The smallest zone around it with a rule set of the activity decides, and its own only outside of those. */
  zones: boolean;
}
/** Tileset key -> tile id (as text) -> its marks, one for each activity at most. */
export type Marks = Record<string, Record<string, TileMark[]>>;
/** One activity a tile can be used for, and what it goes by there. Null: marked, with nothing to do there yet. */
export interface Offer { activity: Activity; rule: RuleSet | null }
/** A save: these tiles of one tileset are marked for an activity so, or (null) not for it any longer. */
export interface MarkChange { tileset: string; ids: number[]; activity: number; mark: { rule: number | null; zones: boolean } | null }

/** Only guards against nonsense: changes in one save, tiles in one change, a tile's id, a tileset's name. */
export const MARK_LIMITS = { changes: 64, ids: 65_536, tileId: 1_000_000, key: 64 };

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
const mapKey = (map: unknown) => String(map ?? "").replaceAll(".json", "");

// ------------------------------------------------------------- under a point

const GID_MASK = 0x1fffffff;

export function tilesetKey(tileset: any): string {
  const image = String(tileset?.image ?? "").split(/[\\/]/).pop() ?? "";
  return (image.replace(/\.[^.]+$/, "") || String(tileset?.name ?? "")).trim().toLowerCase();
}

/** Which tileset a gid is drawn from: the one with the highest firstgid not above it. */
function tilesetOf(tilesets: any[], gid: number): any | null {
  let best: any = null;
  for (const ts of tilesets) {
    const first = Number(ts?.firstgid);
    if (Number.isFinite(first) && first <= gid && (!best || first > Number(best.firstgid))) best = ts;
  }
  return best;
}

function marksOfGid(tilesets: any[], raw: unknown, marks: Marks): TileMark[] {
  const gid = Number(raw) & GID_MASK, ts = gid ? tilesetOf(tilesets, gid) : null;
  return ts ? marks[tilesetKey(ts)]?.[String(gid - Number(ts.firstgid))] ?? [] : [];
}

const skipped = (layer: any) => /collision|nopvp/i.test(String(layer?.name ?? ""));

/** Every tile layer of a Tiled map, groups opened, bottom first (the order they are drawn in). */
function tileLayers(layers: any[] | undefined, out: any[] = []): any[] {
  for (const layer of layers ?? []) {
    if (layer?.type === "group") tileLayers(layer.layers, out);
    else if (layer?.type === "tilelayer" && Array.isArray(layer.data) && !skipped(layer)) out.push(layer);
  }
  return out;
}

/** The marks at a point (px) of a Tiled map: for each activity, those of the topmost tile marked for it. */
export function marksInMap(map: any, x: number, y: number, marks: Marks): TileMark[] {
  const tx = Math.floor(x / (Number(map?.tilewidth) || 16)), ty = Math.floor(y / (Number(map?.tileheight) || 16));
  if (!(tx >= 0 && ty >= 0)) return [];
  const found = new Map<number, TileMark>();
  for (const layer of tileLayers(map?.layers)) {
    const w = Number(layer.width) || Number(map?.width) || 0, h = Number(layer.height) || Number(map?.height) || 0;
    if (tx >= w || ty >= h) continue;
    for (const mark of marksOfGid(map?.tilesets ?? [], layer.data[ty * w + tx], marks)) found.set(mark.activity, mark);
  }
  return [...found.values()];
}

/** As marksInMap, at a tile of a world's chunk, whose layers are drawn by their zIndex. */
export function marksInChunk(chunk: any, lx: number, ly: number, tilesets: any[], marks: Marks): TileMark[] {
  const w = Number(chunk?.width) || 0, h = Number(chunk?.height) || 0;
  if (!(lx >= 0 && ly >= 0 && lx < w && ly < h)) return [];
  const found = new Map<number, TileMark>();
  const layers = ((chunk?.layers ?? []) as any[]).filter((layer) => Array.isArray(layer?.data) && !skipped(layer)).sort((a, b) => (Number(a.zIndex) || 0) - (Number(b.zIndex) || 0));
  for (const layer of layers) for (const mark of marksOfGid(tilesets, layer.data[ly * w + lx], marks)) found.set(mark.activity, mark);
  return [...found.values()];
}

/** A world's chunks, as the asset server sends them, kept a while: a world's tiles are not held on this server. */
const CHUNK_TTL_MS = 5 * 60_000, CHUNKS_KEPT = 128;
const chunks = new Map<string, { at: number; chunk: Promise<any | null> }>();

function worldChunk(world: WorldMap, cx: number, cy: number): Promise<any | null> {
  const key = `${world.id}:${cx}:${cy}`;
  const now = Date.now();
  const held = chunks.get(key);
  if (held && now - held.at < CHUNK_TTL_MS) {
    // the newest used stay longest
    chunks.delete(key);
    chunks.set(key, held);
    return held.chunk;
  }
  const base = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL || "http://localhost:8081";
  const chunk = serverFetch(`${base}/map-chunk?map=${encodeURIComponent(world.name)}&x=${cx}&y=${cy}&size=${world.chunkSize}`)
    .then((response) => (response.ok ? response.json() : null))
    .catch((error) => {
      log.warn(`[Activities] Chunk ${cx}, ${cy} of ${world.id} could not be read: ${error}`);
      return null;
    });
  chunks.set(key, { at: now, chunk });
  // a chunk that failed is asked for again next time
  chunk.then((value) => { if (!value && chunks.get(key)?.chunk === chunk) chunks.delete(key); });
  while (chunks.size > CHUNKS_KEPT) chunks.delete(chunks.keys().next().value!);
  return chunk;
}

/** Forget a world's chunks (after a save of it). */
export function forgetMap(mapName: string): void {
  const id = mapKey(mapName);
  for (const key of [...chunks.keys()]) if (key.startsWith(`${id}:`)) chunks.delete(key);
}

/** The Tiled data of a map that is no world. */
async function flatMap(name: string): Promise<any | null> {
  const maps = ((await assetCache.get("maps")) || []) as any[];
  return byMap(maps, name)?.data ?? null;
}

const onMap = (x: number, y: number): boolean => Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0;

/** The marks at a point (px) of a map. */
async function marksUnder(mapName: string, x: number, y: number): Promise<TileMark[]> {
  if (!onMap(x, y) || !Object.keys(held).length) return [];
  const name = mapKey(mapName), world = getWorldMap(name);
  if (!world) {
    const map = await flatMap(name);
    return map ? marksInMap(map, x, y, held) : [];
  }
  const tx = Math.floor(x / world.tileWidth), ty = Math.floor(y / world.tileHeight);
  if (tx >= world.width || ty >= world.height) return [];
  const size = world.chunkSize, cx = Math.floor(tx / size), cy = Math.floor(ty / size);
  const chunk = await worldChunk(world, cx, cy);
  return chunk ? marksInChunk(chunk, tx - cx * size, ty - cy * size, world.map.data.tilesets || [], held) : [];
}

/** The middle (px) of the tile a point of a map is on. */
export async function middleOfTile(mapName: string, x: number, y: number): Promise<{ x: number; y: number }> {
  const name = mapKey(mapName), world = getWorldMap(name), map = world ? null : await flatMap(name);
  const width = world?.tileWidth ?? (Number(map?.tilewidth) || 16), height = world?.tileHeight ?? (Number(map?.tileheight) || 16);
  return { x: (Math.floor(x / width) + 0.5) * width, y: (Math.floor(y / height) + 0.5) * height };
}

/** The zones around a point (px) of a map, the smallest first. */
export async function zonesUnder(mapName: string, x: number, y: number): Promise<MapZone[]> {
  if (!onMap(x, y)) return [];
  const name = mapKey(mapName), world = getWorldMap(name);
  if (world) return zonesAt((world.map.data as any).zones, Math.floor(x / world.tileWidth), Math.floor(y / world.tileHeight));
  const map = await flatMap(name);
  return map ? zonesAt(map.zones, Math.floor(x / (Number(map.tilewidth) || 16)), Math.floor(y / (Number(map.tileheight) || 16))) : [];
}

// -------------------------------------------------------------- what applies

/** The rule sets a zone names: those picked for it, or that of the fishing ground it was given before there were any. */
export function rulesOfZone(zone: MapZone, grounds: ReadonlyMap<number, number>): number[] {
  if (zone.rules) return zone.rules;
  const rule = zone.fishing ? grounds.get(zone.fishing) : undefined;
  return rule ? [rule] : [];
}

/** What a mark goes by among zones (the smallest first): a zone's rule set that names no tools takes those of the tile's. */
export function ruleAt(mark: TileMark, zoneRules: readonly RuleSet[], own: RuleSet | null): RuleSet | null {
  const zone = mark.zones ? zoneRules.find((rule) => rule.activity_id === mark.activity) : undefined;
  if (!zone) return own;
  return zone.tools.length || !own ? zone : { ...zone, tools: own.tools };
}

/** The rule sets of the zones around a point, those of the smallest first. */
async function zoneRulesAt(mapName: string, x: number, y: number): Promise<RuleSet[]> {
  const zones = await zonesUnder(mapName, x, y), grounds = zones.length ? await groundRules() : new Map<number, number>();
  return (await Promise.all(zones.flatMap((zone) => rulesOfZone(zone, grounds)).map(ruleSetById))).filter((rule) => rule !== null);
}

/** What an activity done anywhere goes by at a point: the rule set of the smallest zone that has one, or else its usual one. */
export async function ruleHere({ id, usual }: Activity, mapName: string, x: number, y: number): Promise<RuleSet | null> {
  const own = await ruleSetById(usual);
  return ruleAt({ activity: id, rule: usual, zones: true }, await zoneRulesAt(mapName, x, y), own?.activity_id === id ? own : null);
}

/** What can be done at a point (px) of a map, by name. */
export async function offersAt(mapName: string, x: number, y: number): Promise<Offer[]> {
  const marks = await marksUnder(mapName, x, y);
  if (marks.length === 0) return [];
  const zoneRules = await zoneRulesAt(mapName, x, y);
  const offers: Offer[] = [];
  for (const mark of marks) {
    const activity = await activityById(mark.activity);
    if (activity?.where !== "tiles") continue;
    const own = await ruleSetById(mark.rule);
    offers.push({ activity, rule: ruleAt(mark, zoneRules, own?.activity_id === mark.activity ? own : null) });
  }
  return offers.sort((a, b) => a.activity.name.localeCompare(b.activity.name));
}

/** Which of them a player means: the tool they have decides, then what else they need. What is left over is theirs to pick. */
export async function choose(player: any, offers: readonly Offer[]): Promise<{ offer: Offer } | { ask: Offer[] }> {
  if (offers.length === 1) return { offer: offers[0]! };
  const fits = await Promise.all(offers.map(async (offer) => ({ offer, ...(offer.rule ? await works(player, offer.activity, offer.rule) : { tool: false, allowed: false }) })));
  const equipped = fits.filter((one) => one.tool), may = equipped.filter((one) => one.allowed);
  if (may.length > 1) return { ask: may.map((one) => one.offer) };
  // with none of them they are told what the first is missing
  return { offer: (may[0] ?? equipped[0] ?? fits.find((one) => one.offer.rule) ?? fits[0]!).offer };
}

// ------------------------------------------------------------------ the marks

interface Row { tileset: string; tile_id: number; activity_id: number; rule_id: number | null; zones: number }
const rows = tableCache<Row>("activity_tiles", async () => ((await query("SELECT tileset, tile_id, activity_id, rule_id, zones FROM activity_tiles")) as Row[]) || []);

let held: Marks = {};

/** Reads the marks again (start, saves, and now and then: another realm on the database may have saved). */
export async function refreshTiles(): Promise<Marks> {
  const next: Marks = {};
  for (const row of await rows.all()) {
    const tiles = (next[String(row.tileset).toLowerCase()] ??= {});
    (tiles[String(Number(row.tile_id))] ??= []).push({ activity: Number(row.activity_id), rule: Number(row.rule_id) || null, zones: Boolean(Number(row.zones)) });
  }
  held = next;
  return held;
}

/** Every marked tile. */
export const allMarks = (): Marks => held;

/** Which tiles can be used, by which activity and from how far, without what they give: what every player is sent. */
export interface PublicTiles {
  tilesets: Record<string, Record<string, number[]>>;
  activities: Record<string, { name: string; verb: string; reach: number; line: boolean }>;
}
export async function publicTiles(): Promise<PublicTiles> {
  const shown: PublicTiles = { tilesets: {}, activities: {} };
  for (const { id, name, verb, reach, where, steps } of await activities()) {
    if (where === "tiles") shown.activities[id] = { name, verb, reach, line: steps.some((step) => step.kind === "line") };
  }
  for (const [tileset, tiles] of Object.entries(held)) {
    for (const [id, marks] of Object.entries(tiles)) {
      const ids = marks.map((mark) => mark.activity).filter((activity) => shown.activities[activity]);
      if (ids.length) (shown.tilesets[tileset] ??= {})[id] = ids;
    }
  }
  return shown;
}

/** Who may mark tiles: those who may save a map. */
export const mayMark = (perms: string[]): boolean => perms.includes("server.admin") || perms.includes("server.*");

const KEY = /^[a-z0-9 ._-]+$/;

/** The marks the map editor sends, checked: what to save, or why not. */
export function readMarks(raw: any, known: { activities: readonly Activity[]; rules: readonly Pick<RuleSet, "id" | "activity_id">[] }): { changes: MarkChange[] } | { error: string } {
  const list = raw?.changes;
  if (!Array.isArray(list) || list.length === 0) return { error: "Nothing to save." };
  if (list.length > MARK_LIMITS.changes) return { error: `At most ${MARK_LIMITS.changes} changes can be saved at once.` };
  const changes: MarkChange[] = [];
  for (const change of list) {
    const tileset = typeof change?.tileset === "string" ? change.tileset.trim().toLowerCase() : "";
    if (!tileset || tileset.length > MARK_LIMITS.key || !KEY.test(tileset)) return { error: "A change names no valid tileset." };
    const { ids } = change;
    if (!Array.isArray(ids) || ids.length === 0 || ids.length > MARK_LIMITS.ids) return { error: `Pick 1 to ${MARK_LIMITS.ids.toLocaleString("en-US")} tiles.` };
    if (ids.some((id: unknown) => !Number.isInteger(id) || (id as number) < 0 || (id as number) >= MARK_LIMITS.tileId)) return { error: "A tile id is not valid." };
    const activity = known.activities.find((one) => one.id === change.activity);
    if (!activity) return { error: "That activity does not exist." };
    if (activity.where !== "tiles" && change.mark) return { error: `${activity.name} is not done on tiles.` };
    const rule = change.mark?.rule ?? null;
    if (rule !== null && !known.rules.some((one) => one.id === rule && one.activity_id === activity.id)) return { error: `${activity.name} has no such rule set.` };
    if (change.mark && rule === null && change.mark.zones === false) return { error: "Pick a rule set, or let zones decide." };
    changes.push({ tileset, ids: [...new Set<number>(ids)].sort((a, b) => a - b), activity: activity.id, mark: change.mark ? { rule, zones: change.mark.zones !== false } : null });
  }
  return { changes };
}

const SAVE_ROWS = 400;

/** Writes the changes together, then reads the marks again. Throws when the database refuses, with nothing written. */
export async function saveMarks(changes: readonly MarkChange[]): Promise<void> {
  const replace = sqlite() ? "INSERT OR REPLACE INTO" : "REPLACE INTO";
  const statements = changes.flatMap(({ tileset, ids, activity, mark }) =>
    Array.from({ length: Math.ceil(ids.length / SAVE_ROWS) }, (_, at) => ids.slice(at * SAVE_ROWS, (at + 1) * SAVE_ROWS)).map((some) => (mark
      ? {
        sql: `${replace} activity_tiles (tileset, tile_id, activity_id, rule_id, zones) VALUES ${some.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
        values: some.flatMap((id) => [tileset, id, activity, mark.rule, Number(mark.zones)]),
      }
      : { sql: `DELETE FROM activity_tiles WHERE tileset = ? AND activity_id = ? AND tile_id IN (${some.map(() => "?").join(", ")})`, values: [tileset, activity, ...some] })));
  try {
    await transaction(statements);
  } finally {
    await forgetMarks();
  }
}

/** Reads the marks from the database again: after a save, here or on another game server. */
export async function forgetMarks(): Promise<void> {
  await rows.drop();
  await refreshTiles();
}

let started = false;
export async function initTiles(): Promise<void> {
  if (started) return;
  started = true;
  await refreshTiles();
  let tick = 0;
  listener.on(Events.SERVER_TICK, () => {
    if (++tick % 30 === 0) refreshTiles().catch(() => {});
  });
  log.success(`Activities started: ${Object.values(held).reduce((n, tiles) => n + Object.keys(tiles).length, 0)} marked tile(s)`);
}
