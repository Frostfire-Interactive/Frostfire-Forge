import { portalsFrom } from "../mapobjects";
import { bareName as bare } from "./copykey";
import type { DungeonPortalObject } from "./types";

/** Whether a portal is a way out that opens when the dungeon is cleared. */
const opensLater = (portal: any): boolean => portal?.whenCleared === true;

/** A map's portals (a list, or one keyed by name) without the ways out that open when the dungeon is cleared. */
function openAtFirst<T>(portals: T): T {
  if (Array.isArray(portals)) return portals.filter((p) => !opensLater(p)) as T;
  return portals && typeof portals === "object" ? Object.fromEntries(Object.entries(portals).filter(([, p]) => !opensLater(p))) as T : portals;
}

/** A cleared copy's portals: those it has, and its template's ways out that were held back. Null when there were none. */
export function clearedPortals(copy: unknown, template: unknown): DungeonPortalObject[] | null {
  const ways = portalsFrom(template).filter(opensLater);
  return ways.length ? [...portalsFrom(copy).filter((p) => !ways.some((way) => way.name === p.name)), ...ways] : null;
}

/** A copy's map and properties entries: the template's tile data is shared, its objects are copied. A way out that opens when the dungeon is cleared is not in it yet (clearedPortals). */
export function cloneMapEntries(template: string, key: string, maps: MapData[], props: MapProperties[]): { map: MapData; props: MapProperties } {
  const map = maps.find((m) => bare(m.name) === bare(template));
  const source = props.find((p) => bare(p.name) === bare(template));
  if (!map || !source) throw new Error(`Map ${template} is not loaded`);
  const name = `${bare(key)}.json`;
  const copy = <T>(value: T): T => (value === undefined || value === null ? value : structuredClone(value));
  return {
    map: { ...map, name },
    props: {
      ...source,
      name,
      warps: copy(source.warps),
      graveyards: copy(source.graveyards),
      chests: copy(source.chests),
      dungeonPortals: openAtFirst(copy(source.dungeonPortals)),
    },
  };
}
