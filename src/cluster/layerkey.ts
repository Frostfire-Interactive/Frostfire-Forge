import AOI_CONFIG from "../config/aoi.json";

/**
 * Cluster mode: every layer of a map is its own entry in the block tables, so the same part of a map can be
 * owned by one node on layer 1 and by others on layers 2, 3 and so on. Layer 1 keeps the map's own name (the
 * tables of a cluster that had no layers stay valid); layer n is `${map}@layer${n}`.
 */
export const LAYER_SEP = "@layer";

const config = AOI_CONFIG as { LAYERS_PREPARED?: number; LAYERS_SPARE?: number; LAYERS_OPEN_RATIO?: number };

/** How many layers every map has from the start (aoi.json LAYERS_PREPARED, at least 1). */
export const LAYERS_PREPARED: number = Math.max(1, Math.floor(Number(config.LAYERS_PREPARED) || 10));
/** A new layer opens when fewer than this many layers are left above the one a seat was found on (aoi.json LAYERS_SPARE). */
export const LAYERS_SPARE: number = Math.max(1, Math.floor(Number(config.LAYERS_SPARE) || 2));
/** Share of the per-layer block cap at which the next layers open, so the coordinator lays them out in time (aoi.json LAYERS_OPEN_RATIO). */
export const LAYERS_OPEN_RATIO: number = (() => {
  const ratio = Number(config.LAYERS_OPEN_RATIO);
  return Number.isFinite(ratio) && ratio > 0 && ratio < 1 ? ratio : 0.8;
})();

const bare = (map: string) => String(map ?? "").replace(/\.json$/, "");

/** "main:layer_3" -> 3, a number -> itself; anything else (null, a shared creature) -> 1, the base layer. */
export function layerNumberOf(layer: string | number | null | undefined): number {
  if (typeof layer === "number") return Number.isInteger(layer) && layer > 1 ? layer : 1;
  if (typeof layer !== "string") return 1;
  const at = layer.lastIndexOf(":layer_");
  const n = at === -1 ? NaN : parseInt(layer.slice(at + 7), 10);
  return Number.isInteger(n) && n > 1 ? n : 1;
}

/** The block-table name of `map` on `layer`. */
export function layerKey(map: string, layer: string | number | null | undefined): string {
  const name = bare(map);
  const n = layerNumberOf(layer);
  return n === 1 ? name : `${name}${LAYER_SEP}${n}`;
}

/** `${map}@layer${n}` -> { map, layer: n }; a plain map name -> layer 1. */
export function parseLayerKey(key: string): { map: string; layer: number } {
  const name = bare(key);
  const at = name.lastIndexOf(LAYER_SEP);
  if (at === -1) return { map: name, layer: 1 };
  const n = parseInt(name.slice(at + LAYER_SEP.length), 10);
  return Number.isInteger(n) && n > 1 ? { map: name.slice(0, at), layer: n } : { map: name, layer: 1 };
}

export function isLayerKey(key: string): boolean {
  return parseLayerKey(key).layer > 1;
}

/** The LayerManager id of layer `n` of `map`. */
export function layerIdOf(map: string, n: number): string {
  return `${bare(map)}:layer_${Math.max(1, Math.floor(n))}`;
}

/** The map's layer numbers, lowest first, while each layer has its own block table (cluster/seats.ts); null: one table per map. */
let layersOfMap: ((map: string) => readonly number[]) | null = null;

/** Turns the block tables per layer on (with the source of each map's layers) or off (null). */
export function useLayerTables(layersOf: ((map: string) => readonly number[]) | null): void {
  layersOfMap = layersOf;
}

export function layerTablesOn(): boolean {
  return layersOfMap !== null;
}

/**
 * The block table something on `layer` of `map` is owned through: its layer's while there is a table per layer, else the
 * map's. Something on no layer (a shared creature, a world object) is owned through layer 1's.
 */
export function tableOf(map: string, layer: string | number | null | undefined): string {
  return layersOfMap ? layerKey(map, layer) : bare(map);
}

/**
 * The block tables whose owners may need to see something on `layer` of `map`: its layer's alone, or for something on no
 * layer (seen from every layer) the table of every layer of the map.
 */
export function tablesSeeing(map: string, layer: string | number | null | undefined): readonly string[] {
  const name = bare(map);
  if (!layersOfMap) return [name];
  if (layer !== null && layer !== undefined && layer !== "") return [layerKey(name, layer)];
  const numbers = layersOfMap(name);
  return numbers.length <= 1 ? [name] : numbers.map((n) => layerKey(name, n));
}
