import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { tableCache } from "../services/datacache";
import type { EditorPlace } from "./editorplaces";
import permissions from "./permissions";

/** The tool's own permission and the wildcards over it, as the other editors have theirs. */
export const EDITOR_PERMISSIONS = ["tools.worldmap_editor", "tools.*", "server.admin", "server.*"];
export const DENIED = "You don't have permission to use the world map editor.";
/** The furthest from the corner of a map (px) a place is put: past any map there is. */
export const COORDINATE_MAX = 1_000_000;
/** The longest name a place has. */
export const NAME_MAX = 64;
/** How large a place is on the map: a large one is named from the furthest out, a small one only close up. */
export const PLACE_SIZES = ["large", "medium", "small"] as const;
export type PlaceSize = (typeof PLACE_SIZES)[number];

/** A place the world map names: where it is (map px) and how large. */
export interface Place { name: string; x: number; y: number; size: PlaceSize }
/** The picture uploaded for a map: its size (px) and a version that changes with it. */
export interface Picture { width: number; height: number; version: string }

const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** The table of named places, as the setup scripts make it: a map's places as a JSON list, and whether its zones' names and borders are drawn. */
export const MAP_PLACES_TABLE: Record<"mysql" | "sqlite", string> = {
  mysql: `CREATE TABLE IF NOT EXISTS map_places (map VARCHAR(191) NOT NULL PRIMARY KEY, places MEDIUMTEXT NOT NULL, zones TINYINT NOT NULL DEFAULT 1)`,
  sqlite: `CREATE TABLE IF NOT EXISTS map_places (map TEXT NOT NULL PRIMARY KEY, places TEXT NOT NULL, zones INTEGER NOT NULL DEFAULT 1)`,
};

let ready = false;

export async function ensureWorldMapSchema(): Promise<boolean> {
  ready = false;
  try {
    await query(MAP_PLACES_TABLE[sqlite() ? "sqlite" : "mysql"]);
    ready = true;
  } catch (error) {
    log.warn(`[WorldMap] The map_places table could not be made, so world maps name no places: ${error}`);
  }
  // the editor's permission, so it can be granted where the permissions are picked from a list
  try {
    await query(`INSERT ${sqlite() ? "OR IGNORE" : "IGNORE"} INTO permission_types (name) VALUES ('tools.worldmap_editor')`);
  } catch {
    // no permission_types table: nothing lists them
  }
  return ready;
}

// -------------------------------------------------------------- permission

/** Admins, and anyone holding the tool's permission: the stored permissions, asked on every packet. */
export async function canUseEditor(admin: any): Promise<boolean> {
  if (!admin?.username || admin.isGuest) return false;
  if (admin.isAdmin) return true;
  const held = String((await permissions.get(admin.username)) || "").split(",").map((p) => p.trim()).filter(Boolean);
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

/** Whether a player could have the editor open, from the permissions copied at login: who is told to reload. */
export function mayHaveEditorOpen(player: any): boolean {
  if (player?.isAdmin) return true;
  const held: string[] = Array.isArray(player?.permissions) ? player.permissions : [];
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

// ----------------------------------------------------------------- places

interface Row { map: string; places: string; zones: number }

const rows = tableCache<Row>("map_places", async () =>
  ready ? (((await query("SELECT map, places, zones FROM map_places")) as Row[]) || []) : []
);

const isSize = (size: unknown): size is PlaceSize => PLACE_SIZES.includes(size as PlaceSize);

/** What a row holds: its places, the ones that cannot be read left out. */
function storedPlaces(stored: unknown): Place[] {
  try {
    const parsed = typeof stored === "string" ? JSON.parse(stored) : stored;
    if (Array.isArray(parsed)) {
      return parsed
        .map((place) => ({ name: String(place?.name ?? "").trim(), x: Number(place?.x), y: Number(place?.y), size: isSize(place?.size) ? place.size : "medium" as const }))
        .filter((place) => place.name && Number.isFinite(place.x) && Number.isFinite(place.y));
    }
  } catch {
    // read as no place
  }
  return [];
}

/** The places a map names, and whether the names and borders of its zones are drawn: they are, where nothing was saved. */
export async function labelsOf(map: unknown): Promise<{ places: Place[]; zones: boolean }> {
  const name = mapName(map);
  const row = ready && name ? await rows.find((held) => held.map === name) : null;
  return row ? { places: storedPlaces(row.places), zones: Number(row.zones) !== 0 } : { places: [], zones: true };
}

/** The places an editor sent, or why they are refused, by field (`places.<n>.<field>`). */
export function readPlaces(raw: unknown): { ok: true; places: Place[] } | { ok: false; fields: Record<string, string> } {
  if (!Array.isArray(raw)) return { ok: false, fields: { places: "No places were sent." } };
  const fields: Record<string, string> = {};
  const places: Place[] = raw.map((place, at) => {
    const name = typeof place?.name === "string" ? place.name.trim() : "";
    if (!name) fields[`places.${at}.name`] = "Give the place a name.";
    else if (name.length > NAME_MAX) fields[`places.${at}.name`] = `A name is at most ${NAME_MAX} characters.`;
    for (const axis of ["x", "y"] as const) {
      const value = place?.[axis];
      if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > COORDINATE_MAX) {
        fields[`places.${at}.${axis}`] = `${axis.toUpperCase()} must be a whole number from 0 to ${COORDINATE_MAX}.`;
      }
    }
    if (!isSize(place?.size)) fields[`places.${at}.size`] = "Pick a size.";
    return { name, x: Math.round(Number(place?.x)), y: Math.round(Number(place?.y)), size: place?.size };
  });
  return Object.keys(fields).length > 0 ? { ok: false, fields } : { ok: true, places };
}

/** Gives a map these places, in place of the ones it had. A map with none that draws its zones needs no row. */
export async function saveLabels(map: unknown, places: Place[], zones = true): Promise<boolean> {
  const name = mapName(map);
  if (!ready || !name) return false;
  const stored = JSON.stringify(places), drawn = zones ? 1 : 0, plain = places.length === 0 && zones;
  try {
    if (plain) await query("DELETE FROM map_places WHERE map = ?", [name]);
    else await query("INSERT INTO map_places (map, places, zones) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE places = ?, zones = ?", [name, stored, drawn, stored, drawn]);
  } catch (error) {
    await rows.drop();
    log.error(`[WorldMap] The places of ${name} could not be saved: ${error}`);
    return false;
  }
  if (plain) await rows.remove((held) => held.map === name);
  else await rows.put({ map: name, places: stored, zones: drawn }, (held) => held.map === name);
  return true;
}

// --------------------------------------------------------------- pictures

/** Where the pictures are kept: the asset server, or a stand-in for the tests. */
export interface PictureStore {
  list(): Promise<Array<Picture & { map: string }>>;
  /** Keeps a map's picture (base64), or with null takes it away. Throws why it was not kept. */
  save(map: string, data: string | null): Promise<Picture | null>;
}

async function askAssetServer(route: string, body: Record<string, unknown>): Promise<any> {
  const server = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL;
  if (!server) throw new Error("No asset server is set up.");
  const { serverFetch } = await import("../modules/https_servers");
  const response = await serverFetch(`${server}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...body, authKey: process.env.ASSET_SERVER_AUTH_KEY || process.env.GATEWAY_AUTH_KEY }),
  });
  const answer = await response.json().catch(() => null) as any;
  if (!response.ok || !answer?.success) throw new Error(answer?.error || `The asset server answered ${response.status}.`);
  return answer;
}

const assetServer: PictureStore = {
  list: async () => (await askAssetServer("/worldmap-pictures", {})).pictures ?? [],
  save: async (map, data) => (await askAssetServer("/save-worldmap-picture", { map, data })).picture ?? null,
};

let store: PictureStore = assetServer;
/** How long after the asset server did not answer it is asked again. */
const RETRY_MS = 30_000;
let pictures: Map<string, Picture> | null = null;
let reading: Promise<Map<string, Picture>> | null = null;
let failedAt = -Infinity;

/** Reads the pictures again when they are next asked for: one changed, here or on another node. */
export function forgetPictures(): void {
  pictures = null;
  reading = null;
  failedAt = -Infinity;
}

export function usePictureStore(next: PictureStore | null): void {
  store = next ?? assetServer;
  forgetPictures();
}

async function heldPictures(): Promise<Map<string, Picture>> {
  if (pictures) return pictures;
  if (Date.now() - failedAt < RETRY_MS) return new Map();
  const mine = (reading ??= store.list().then((list) => new Map(list.map(({ map, width, height, version }) => [map, { width, height, version }]))));
  try {
    const read = await mine;
    // (not when they were forgotten meanwhile: this list may be from before the change)
    if (reading === mine) pictures = read;
    return read;
  } catch (error) {
    if (reading === mine) failedAt = Date.now();
    log.warn(`[WorldMap] The uploaded world map pictures could not be read: ${error}`);
    return new Map();
  } finally {
    if (reading === mine) reading = null;
  }
}

/** The picture uploaded for a map, or null when its own tiles are drawn. */
export async function pictureOf(map: unknown): Promise<Picture | null> {
  return (await heldPictures()).get(mapName(map)) ?? null;
}

/** What a player on a map is sent for its world map. */
export async function worldMapOf(map: unknown): Promise<{ map: string; places: Place[]; zones: boolean; picture: Picture | null }> {
  return { map: mapName(map), ...(await labelsOf(map)), picture: await pictureOf(map) };
}

// ------------------------------------------------------------------ editor

/** What a map is, and where the way into it is: a world (streamed) has none, and a map nothing leads to has null. */
export interface MapFacts {
  kind: "world" | "dungeon" | "raid" | "interior" | "map";
  /** The name of a dungeon or a raid. */
  title: string | null;
  way: { map: string; x: number; y: number } | null;
}

/** One record of the editor: a map, what it is, its places, whether its zones are drawn, its uploaded picture, and its size (px) when it is known. */
export interface EditorMap extends MapFacts { map: string; places: Place[]; zones: boolean; picture: Picture | null; size: { width: number; height: number } | null }

export interface EditorData {
  /** The map the admin is on. */
  here: string;
  /** Every map there is, by name. */
  maps: EditorMap[];
  /** The worlds with their zones, so the list can be grouped by the zone the way into a map is in. */
  worlds: EditorPlace[];
  coordinateMax: number;
  nameMax: number;
  /** The largest picture file (bytes) a packet can carry. */
  pictureMax: number;
  /** The table is there: changes can be saved. */
  ready: boolean;
}

/** What the server knows of the world, given by whoever calls: the receiver. */
export interface EditorWorld {
  here: string;
  isMap(map: string): Promise<boolean>;
  maps(): Promise<string[]>;
  factsOf(map: string): Promise<MapFacts>;
  /** These worlds with their zones. */
  places(maps: string[]): Promise<EditorPlace[]>;
  /** A map's size (px), or null when it is not known. */
  sizeOf(map: string): Promise<{ width: number; height: number } | null>;
  pictureMax: number;
}

export type EditorAnswer =
  | { kind: "data"; data: EditorData }
  | {
    kind: "result"; ok: boolean; errors: string[]; fields?: Record<string, string>; name: string | null; notes: string[];
    denied?: boolean; data: EditorData | null;
    /** The map whose world map changed: everyone on it is sent it again, and the other editors are told. */
    changed?: string;
  };

export async function buildEditorData(world: EditorWorld): Promise<EditorData> {
  const names = [...new Set((await world.maps()).map(mapName).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const maps: EditorMap[] = [];
  for (const map of names) {
    maps.push({ map, ...(await world.factsOf(map)), ...(await labelsOf(map)), picture: await pictureOf(map), size: await world.sizeOf(map) });
  }
  const worlds = await world.places(maps.filter((m) => m.kind === "world").map((m) => m.map));
  return { here: mapName(world.here), maps, worlds, coordinateMax: COORDINATE_MAX, nameMax: NAME_MAX, pictureMax: world.pictureMax, ready };
}

/**
 * One packet of the editor, after its permission is checked. A save carries the places, and `picture` only when it changes:
 * the file's bytes (base64), or null to take the picture away.
 */
export async function handleEditorPacket(admin: any, type: string, data: any, world: EditorWorld): Promise<EditorAnswer> {
  if (!(await canUseEditor(admin))) return { kind: "result", ok: false, errors: [DENIED], notes: [], name: null, denied: true, data: null };
  if (type === "WORLD_MAP_EDITOR_LIST") {
    // a picture put into the asset server's folder by hand is found when the editor opens
    forgetPictures();
    return { kind: "data", data: await buildEditorData(world) };
  }

  const map = mapName(data?.map);
  const list = () => buildEditorData(world);
  const refused = async (errors: string[], fields?: Record<string, string>, changed?: string): Promise<EditorAnswer> =>
    ({ kind: "result", ok: false, errors, fields, notes: [], name: map || null, data: await list(), changed });
  if (type !== "WORLD_MAP_EDITOR_SAVE") return refused([`Unknown request ${type}.`]);
  if (!map) return refused(["Pick a map."]);
  if (!(await world.isMap(map))) return refused([`There is no map called ${map}.`]);
  if (!ready) return refused(["Nothing can be saved: the map_places table is missing."]);
  // everything is checked before anything is written
  const read = readPlaces(data?.places);
  if (!read.ok) return refused(["Some places need fixing."], read.fields);
  const picture = data?.picture;
  if (picture !== undefined && picture !== null && (typeof picture !== "string" || !picture)) return refused(["The picture could not be read."]);

  const notes: string[] = [];
  if (picture !== undefined) {
    try {
      const kept = await store.save(map, picture);
      notes.push(kept ? `Its picture is ${kept.width} x ${kept.height} px.` : "Its own tiles are drawn again.");
    } catch (error) {
      return refused([`The picture was not saved, and nothing else was changed. ${error instanceof Error ? error.message : error}`]);
    }
    forgetPictures();
  }
  if (!(await saveLabels(map, read.places, data?.zones !== false))) {
    return refused([picture === undefined ? "The places could not be saved." : "The picture was saved, but the places could not be."], undefined, picture === undefined ? undefined : map);
  }
  log.info(`[WorldMap] ${admin.username} saved the world map of ${map}: ${read.places.length} place(s)${picture === undefined ? "" : picture === null ? ", picture deleted" : ", new picture"}.`);
  return { kind: "result", ok: true, errors: [], notes, name: map, data: await list(), changed: map };
}
