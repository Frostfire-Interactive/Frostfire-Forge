import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { characterDatabaseModule } from "./setup";

let table: Array<{ map: string; places: string; zones: number }> = [];
let failing = false;
async function run(sql: string, params: any[] = []): Promise<any> {
  const text = sql.replace(/\s+/g, " ").trim();
  if (text.startsWith("SELECT map, places, zones FROM map_places")) return table.map((row) => ({ ...row }));
  if (failing && /map_places/.test(text) && !text.startsWith("CREATE")) throw new Error("database gone");
  if (text.startsWith("INSERT INTO map_places")) table = [...table.filter((row) => row.map !== params[0]), { map: params[0], places: params[1], zones: params[2] }];
  if (text.startsWith("DELETE FROM map_places")) table = table.filter((row) => row.map !== params[0]);
  return [];
}
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: run }));

const editor = await import("../systems/worldmapeditor");
const { clearCaches } = await import("../services/datacache");

const boss = { username: "boss", isAdmin: true };
const world = (here = "overworld.json") => ({
  here,
  isMap: async (map: string) => ["overworld", "underworld", "house_1"].includes(map),
  maps: async () => ["underworld.json", "house_1.json", "overworld.json"],
  factsOf: async (map: string) => (map === "house_1"
    ? { kind: "interior" as const, title: null, way: { map: "overworld", x: 5, y: 6 } }
    : { kind: "world" as const, title: null, way: null }),
  places: async (maps: string[]) => maps.map((map) => ({ map, tile: [16, 16] as [number, number], zones: [] })),
  sizeOf: async (map: string) => (map === "house_1" ? null : { width: 1600, height: 800 }),
  pictureMax: 1000,
});
const town = (name: string, x = 10, y = 20, size = "large") => ({ name, x, y, size });

let kept: Map<string, { width: number; height: number; version: string }>;
let refusing: string | null;
let lists = 0;

beforeEach(async () => {
  table = [];
  failing = false;
  kept = new Map();
  refusing = null;
  lists = 0;
  editor.usePictureStore({
    list: async () => { lists++; if (refusing) throw new Error(refusing); return [...kept].map(([map, picture]) => ({ map, ...picture })); },
    save: async (map, data) => {
      if (refusing) throw new Error(refusing);
      if (data === null) { kept.delete(map); return null; }
      const picture = { width: 400, height: 200, version: `v-${data}` };
      kept.set(map, picture);
      return picture;
    },
  });
  await clearCaches();
  await editor.ensureWorldMapSchema();
});
afterAll(() => editor.usePictureStore(null));

describe("the world map editor", () => {
  const save = (data: any, who: any = boss) => editor.handleEditorPacket(who, "WORLD_MAP_EDITOR_SAVE", data, world()) as Promise<any>;

  test("saves a map's places, which its players are then sent", async () => {
    const answer = await save({ map: "overworld.json", places: [town(" Bramhold ", 10.4, 20.6), town("Haygate", 5, 5, "small")] });
    expect(answer).toMatchObject({ ok: true, errors: [], name: "overworld", changed: "overworld" });
    expect(await editor.worldMapOf("overworld.json")).toEqual({
      map: "overworld", picture: null, zones: true,
      places: [{ name: "Bramhold", x: 10, y: 21, size: "large" }, { name: "Haygate", x: 5, y: 5, size: "small" }],
    });
    expect(answer.data.maps.find((m: any) => m.map === "overworld").places).toHaveLength(2);
    expect(await editor.labelsOf("underworld")).toEqual({ places: [], zones: true });
  });

  test("a map saved with no place keeps no row", async () => {
    await save({ map: "overworld", places: [town("Bramhold")] });
    await save({ map: "overworld", places: [] });
    expect(table).toEqual([]);
    expect(await editor.labelsOf("overworld")).toEqual({ places: [], zones: true });
  });

  test("the zones' names and borders can be left out, for a picture that has its own", async () => {
    await save({ map: "overworld", places: [], zones: false });
    expect(await editor.worldMapOf("overworld")).toMatchObject({ places: [], zones: false });
    await save({ map: "overworld", places: [], zones: true });
    expect(table).toEqual([]);
  });

  test("a place without a name, off the map or of no size is refused by field, and nothing is written", async () => {
    const answer = await save({ map: "overworld", picture: "abc", places: [town("Bramhold"), town("  "), town("Far", -1, NaN), town("Odd", 1, 1, "huge"), town("x".repeat(editor.NAME_MAX + 1))] });
    expect(answer.ok).toBe(false);
    expect(Object.keys(answer.fields).sort()).toEqual(["places.1.name", "places.2.x", "places.2.y", "places.3.size", "places.4.name"]);
    expect(answer.changed).toBeUndefined();
    expect(table).toEqual([]);
    expect(kept.size).toBe(0);
  });

  test("uploads a picture, keeps it when a save does not name one, and takes it away", async () => {
    expect(await save({ map: "overworld", places: [], picture: "abc" })).toMatchObject({ ok: true, notes: ["Its picture is 400 x 200 px."] });
    expect(await editor.pictureOf("overworld.json")).toEqual({ width: 400, height: 200, version: "v-abc" });
    await save({ map: "overworld", places: [town("Bramhold")] });
    expect((await editor.worldMapOf("overworld")).picture?.version).toBe("v-abc");
    expect(await save({ map: "overworld", places: [], picture: null })).toMatchObject({ ok: true, notes: ["Its own tiles are drawn again."] });
    expect(await editor.pictureOf("overworld")).toBeNull();
  });

  test("a picture the asset server refuses leaves the places as they were", async () => {
    refusing = "The picture must be a PNG, JPEG or WebP file.";
    const answer = await save({ map: "overworld", places: [town("Bramhold")], picture: "abc" });
    expect(answer.ok).toBe(false);
    expect(answer.errors[0]).toContain("must be a PNG, JPEG or WebP file");
    expect(table).toEqual([]);
  });

  test("places that could not be written are told, with the picture that was", async () => {
    failing = true;
    expect(await save({ map: "overworld", places: [town("Bramhold")] })).toMatchObject({ ok: false, errors: ["The places could not be saved."] });
    expect(await save({ map: "overworld", places: [town("Bramhold")], picture: "abc" })).toMatchObject({ ok: false, changed: "overworld" });
  });

  test("the pictures are read once, and again after a change; a server that is down is not asked by every player", async () => {
    await Promise.all([editor.pictureOf("overworld"), editor.pictureOf("underworld")]);
    await editor.pictureOf("overworld");
    expect(lists).toBe(1);
    editor.forgetPictures();
    refusing = "down";
    expect(await editor.pictureOf("overworld")).toBeNull();
    expect(await editor.pictureOf("overworld")).toBeNull();
    expect(lists).toBe(2);
  });

  test("lists every map by name, with what it is and the way into it, and the worlds with their zones", async () => {
    await save({ map: "underworld", places: [town("Deepgate")] });
    const list = await editor.handleEditorPacket(boss, "WORLD_MAP_EDITOR_LIST", {}, world()) as any;
    expect(list.data.maps.map((m: any) => m.map)).toEqual(["house_1", "overworld", "underworld"]);
    expect(list.data.maps[0]).toMatchObject({ kind: "interior", way: { map: "overworld", x: 5, y: 6 }, size: null, places: [] });
    expect(list.data.maps[2].places).toHaveLength(1);
    expect(list.data.worlds.map((w: any) => w.map)).toEqual(["overworld", "underworld"]);
    expect(list.data).toMatchObject({ here: "overworld", ready: true, pictureMax: 1000 });
    expect(list.data.maps[1].size).toEqual({ width: 1600, height: 800 });
  });

  test("only those who may use it can, and only on a map there is", async () => {
    expect(await save({ map: "overworld", places: [] }, { username: "visitor", isGuest: true, isAdmin: true })).toMatchObject({ ok: false, denied: true, data: null });
    expect(await save({ map: "nowhere", places: [] })).toMatchObject({ ok: false, errors: ["There is no map called nowhere."] });
    expect(await save({ map: "", places: [] })).toMatchObject({ ok: false, errors: ["Pick a map."] });
    expect(editor.mayHaveEditorOpen({ permissions: ["tools.worldmap_editor"] })).toBe(true);
    expect(editor.mayHaveEditorOpen({ permissions: ["admin.warp"] })).toBe(false);
  });
});
