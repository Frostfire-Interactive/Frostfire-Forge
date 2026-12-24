import { getWorldMap } from "../modules/worldmaps";
import type { MapZone } from "../modules/zones";
import assetCache from "../services/assetCache";
import { dungeonDefs } from "./dungeons/definitions";

/** A map as the editors group their lists by it: a dungeon or a raid by its name, any other map with its zones. */
export interface EditorPlace {
  map: string;
  name?: string;
  type?: "dungeon" | "raid";
  /** The size of a tile in px. */
  tile: [number, number];
  zones: Array<Pick<MapZone, "name" | "bbox" | "outline">>;
}

/** These maps, each once. The editor works out which zone each point is in, so that is not done here for thousands of them. */
export async function editorPlaces(maps: Iterable<unknown>): Promise<EditorPlace[]> {
  const names = [...new Set([...maps].map((map) => String(map ?? "").replace(".json", "")))].filter(Boolean);
  let flat: Map<string, any> | null = null;
  const places: EditorPlace[] = [];
  for (const map of names) {
    const dungeon = await dungeonDefs.byMap(map).catch(() => null);
    if (dungeon) {
      places.push({ map, name: dungeon.name, type: dungeon.type === "raid" ? "raid" : "dungeon", tile: [16, 16], zones: [] });
      continue;
    }
    const world = getWorldMap(map);
    if (!world) flat ??= new Map((((await assetCache.get("maps")) || []) as any[]).map((held) => [String(held?.name ?? "").replace(".json", ""), held?.data]));
    const data: any = world ? world.map.data : flat?.get(map);
    const zones = (Array.isArray(data?.zones) ? data.zones : []) as MapZone[];
    places.push({
      map,
      tile: [world?.tileWidth || Number(data?.tilewidth) || 16, world?.tileHeight || Number(data?.tileheight) || 16],
      zones: zones.map(({ name, bbox, outline }) => ({ name, bbox, outline })),
    });
  }
  return places;
}
