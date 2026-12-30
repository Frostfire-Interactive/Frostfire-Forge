import AOI_CONFIG from "../config/aoi.json";
import log from "../modules/logger";

interface LayerInfo {
  layerId: string;
  mapName: string;
  playerCount: number;
  players: Set<string>;
}

const BLOCK_SIZE_PX: number = (AOI_CONFIG as { BLOCK_SIZE_PX?: number }).BLOCK_SIZE_PX ?? 4096;

export const MAX_PLAYERS_PER_LAYER: number =
  (AOI_CONFIG as { MAX_PLAYERS_PER_LAYER?: number }).MAX_PLAYERS_PER_LAYER ?? 150;

export function blockOf(x: number, y: number, blockSizePx: number = BLOCK_SIZE_PX): string {
  return `${Math.floor(x / blockSizePx)},${Math.floor(y / blockSizePx)}`;
}

// "main:layer_3" -> 3. Only used to order layers of a map.
function layerNumber(layerId: string): number {
  const at = layerId.lastIndexOf(":layer_");
  return at === -1 ? Number.MAX_SAFE_INTEGER : parseInt(layerId.slice(at + 7), 10);
}

// Layer 1 is the base layer of every map; higher layers are overflow.
export function isBaseLayer(layerId: string): boolean {
  return layerNumber(layerId) === 1;
}

interface LayerManagerOptions {
  maxPlayersPerBlock?: number;
  blockSizePx?: number;
}

/** Cluster mode: numbers for layers above 1 that no other node uses (cluster/layerseq.ts); null when none is ready. */
export interface LayerNumberSource {
  take(mapName: string): number | null;
}

/**
 * Cluster mode with a block table per layer (cluster/seats.ts): which layers a map has, and whether this node owns a
 * layer at a spot. A player is only ever put on a layer this node owns where they stand.
 */
export interface LayerOwnership {
  layersOf(mapName: string): readonly number[];
  ownsHere(mapName: string, layer: number, x: number, y: number): boolean;
}

/** "main:layer_3" -> "main". */
function mapOfLayer(layerId: string): string {
  const at = layerId.lastIndexOf(":layer_");
  return at === -1 ? layerId : layerId.slice(0, at);
}

export class LayerManager {
  private layers: Map<string, LayerInfo>;
  private playerToLayer: Map<string, string>;
  // layerId -> block -> how many of the layer's players stand in that block
  private blockCounts: Map<string, Map<string, number>>;
  private playerBlock: Map<string, string>;
  private readonly MAX_PLAYERS_PER_LAYER: number;
  private readonly blockSizePx: number;
  private numbers: LayerNumberSource | null = null;
  private ownership: LayerOwnership | null = null;
  private warnedNoNumber = false;

  constructor(options: LayerManagerOptions = {}) {
    this.layers = new Map();
    this.playerToLayer = new Map();
    this.blockCounts = new Map();
    this.playerBlock = new Map();
    this.MAX_PLAYERS_PER_LAYER = options.maxPlayersPerBlock ?? MAX_PLAYERS_PER_LAYER;
    this.blockSizePx = options.blockSizePx ?? BLOCK_SIZE_PX;
  }

  /** Cluster mode: layers above 1 take their numbers from `source`. Null: the lowest free number, as on one server. */
  useLayerNumbers(source: LayerNumberSource | null): void {
    this.numbers = source;
  }

  /** Cluster mode with a table per layer: players go only on layers this node owns where they stand. Null: any layer. */
  useLayerOwnership(source: LayerOwnership | null): void {
    this.ownership = source;
  }

  /** The middle of a block, where its owner is looked up. */
  private blockMiddle(block: string): { x: number; y: number } {
    const [bx, by] = block.split(",").map(Number);
    return { x: ((bx ?? 0) + 0.5) * this.blockSizePx, y: ((by ?? 0) + 0.5) * this.blockSizePx };
  }

  /** Whether players may be put on `layerId` in `block` here: always, unless owned elsewhere (useLayerOwnership). */
  private ownedIn(layerId: string, block: string): boolean {
    if (!this.ownership) return true;
    const { x, y } = this.blockMiddle(block);
    return this.ownership.ownsHere(mapOfLayer(layerId), layerNumber(layerId), x, y);
  }

  private ensureLayer(layerId: string, mapName: string): void {
    if (this.layers.has(layerId)) return;
    this.layers.set(layerId, { layerId, mapName, playerCount: 0, players: new Set<string>() });
  }

  private generateLayerId(mapName: string): string {
    if (this.numbers && this.layers.has(`${mapName}:layer_1`)) {
      for (let n = this.numbers.take(mapName); n !== null; n = this.numbers.take(mapName)) {
        if (!this.layers.has(`${mapName}:layer_${n}`)) return `${mapName}:layer_${n}`;
      }
      if (!this.warnedNoNumber) {
        this.warnedNoNumber = true;
        log.warn(`[LAYER] No reserved layer number was ready for ${mapName}: numbering by the lowest free one, which another node may also use`);
      }
    }
    let layerNumber = 1;
    while (this.layers.has(`${mapName}:layer_${layerNumber}`)) layerNumber++;
    return `${mapName}:layer_${layerNumber}`;
  }

  countInBlock(layerId: string, block: string): number {
    return this.blockCounts.get(layerId)?.get(block) ?? 0;
  }

  private hasRoom(layerId: string, block: string): boolean {
    return this.countInBlock(layerId, block) < this.MAX_PLAYERS_PER_LAYER;
  }

  private lowestLayerWithRoom(mapName: string, block: string, below: number = Infinity): string | null {
    let best: string | null = null;
    let bestNumber = below;
    for (const [layerId, layerInfo] of this.layers.entries()) {
      if (layerInfo.mapName !== mapName || !this.hasRoom(layerId, block) || !this.ownedIn(layerId, block)) continue;
      const n = layerNumber(layerId);
      if (n < bestNumber) {
        best = layerId;
        bestNumber = n;
      }
    }
    // The map's layers this node owns here that no one is on yet: they are there to be used (cluster/seats.ts).
    if (this.ownership) {
      for (const n of this.ownership.layersOf(mapName)) {
        if (n >= bestNumber) break;
        const layerId = `${mapName}:layer_${n}`;
        if (!this.layers.has(layerId) && this.ownedIn(layerId, block)) {
          best = layerId;
          bestNumber = n;
        }
      }
    }
    return best;
  }

  private findAvailableLayer(mapName: string, block: string): string {
    const existing = this.lowestLayerWithRoom(mapName, block);
    if (existing) {
      this.ensureLayer(existing, mapName);
      return existing;
    }

    if (this.ownership) {
      // Every layer this node owns here is full: the least crowded of them takes the player over its cap (the seats
      // send logins to other nodes first). Owning none here, layer 1, as without a table per layer.
      let best: string | null = null;
      let fewest = Infinity;
      for (const n of this.ownership.layersOf(mapName)) {
        const layerId = `${mapName}:layer_${n}`;
        if (!this.ownedIn(layerId, block)) continue;
        const count = this.countInBlock(layerId, block);
        if (count < fewest) {
          best = layerId;
          fewest = count;
        }
      }
      const layerId = best ?? `${mapName}:layer_1`;
      this.ensureLayer(layerId, mapName);
      return layerId;
    }

    const newLayerId = this.generateLayerId(mapName);
    this.layers.set(newLayerId, {
      layerId: newLayerId,
      mapName: mapName,
      playerCount: 0,
      players: new Set<string>(),
    });

    return newLayerId;
  }

  private addToLayer(playerId: string, layerId: string, block: string): void {
    const layer = this.layers.get(layerId)!;
    layer.players.add(playerId);
    layer.playerCount++;
    this.playerToLayer.set(playerId, layerId);
    this.playerBlock.set(playerId, block);

    let counts = this.blockCounts.get(layerId);
    if (!counts) {
      counts = new Map();
      this.blockCounts.set(layerId, counts);
    }
    counts.set(block, (counts.get(block) ?? 0) + 1);
  }

  private decrementBlock(counts: Map<string, number>, block: string): void {
    const next = (counts.get(block) ?? 0) - 1;
    if (next > 0) counts.set(block, next);
    else counts.delete(block);
  }

  /** `keeps`: the player stays on the preferred layer however full it is (a duelist, who would leave their duel with it). */
  assignPlayerToLayer(playerId: string, mapName: string, x: number, y: number, preferredLayerId?: string, keeps: boolean = false): string {

    this.removePlayerFromLayer(playerId);

    const block = blockOf(x, y, this.blockSizePx);

    if (preferredLayerId) {
      const preferredLayer = this.layers.get(preferredLayerId);
      if (preferredLayer && preferredLayer.mapName === mapName && (keeps || this.hasRoom(preferredLayerId, block)) && this.ownedIn(preferredLayerId, block)) {
        this.addToLayer(playerId, preferredLayerId, block);
        return preferredLayerId;
      }
      // A seat held for the player (cluster/seats.ts): its layer is theirs here even with no one on it yet, as the seat
      // was counted against the layer's cap when it was given.
      if (!preferredLayer && this.ownership && mapOfLayer(preferredLayerId) === mapName && this.ownedIn(preferredLayerId, block)) {
        this.ensureLayer(preferredLayerId, mapName);
        this.addToLayer(playerId, preferredLayerId, block);
        return preferredLayerId;
      }
    }

    const layerId = this.findAvailableLayer(mapName, block);
    this.addToLayer(playerId, layerId, block);

    return layerId;
  }

  updatePlayerBlock(playerId: string, x: number, y: number): string | null {
    const layerId = this.playerToLayer.get(playerId);
    if (!layerId) return null;

    const block = blockOf(x, y, this.blockSizePx);
    const oldBlock = this.playerBlock.get(playerId);
    if (block === oldBlock) return null;

    const counts = this.blockCounts.get(layerId)!;
    if (oldBlock !== undefined) this.decrementBlock(counts, oldBlock);
    counts.set(block, (counts.get(block) ?? 0) + 1);
    this.playerBlock.set(playerId, block);

    return this.lowestLayerWithRoom(this.layers.get(layerId)!.mapName, block, layerNumber(layerId));
  }

  lowerLayerWithRoom(playerId: string): string | null {
    const layerId = this.playerToLayer.get(playerId);
    const block = this.playerBlock.get(playerId);
    const layer = layerId ? this.layers.get(layerId) : undefined;
    if (!layerId || !layer || block === undefined) return null;
    return this.lowestLayerWithRoom(layer.mapName, block, layerNumber(layerId));
  }

  movePlayerToLayer(playerId: string, layerId: string): void {
    if (!this.layers.has(layerId)) return;
    if (this.playerToLayer.get(playerId) === layerId) return;

    const block = this.playerBlock.get(playerId) ?? blockOf(0, 0, this.blockSizePx);
    this.removePlayerFromLayer(playerId);
    this.addToLayer(playerId, layerId, block);
  }

  removePlayerFromLayer(playerId: string): void {
    const layerId = this.playerToLayer.get(playerId);
    if (!layerId) return;

    const layer = this.layers.get(layerId);
    if (layer) {
      layer.players.delete(playerId);
      layer.playerCount--;

      const counts = this.blockCounts.get(layerId);
      const block = this.playerBlock.get(playerId);
      if (counts && block !== undefined) this.decrementBlock(counts, block);

      if (layer.playerCount === 0) {
        this.layers.delete(layerId);
        this.blockCounts.delete(layerId);
      }
    }

    this.playerToLayer.delete(playerId);
    this.playerBlock.delete(playerId);
  }

  getPlayerLayer(playerId: string): string | null {
    return this.playerToLayer.get(playerId) || null;
  }

  getPlayersInSameLayer(playerId: string): string[] {
    const layerId = this.playerToLayer.get(playerId);
    if (!layerId) return [];

    const layer = this.layers.get(layerId);
    return layer ? Array.from(layer.players) : [];
  }

  getPlayersInLayer(layerId: string): string[] {
    const layer = this.layers.get(layerId);
    return layer ? Array.from(layer.players) : [];
  }

  getLayerName(layerId: string): string {
    const parts = layerId.split(":");
    return parts.length > 1 ? parts[1] : layerId;
  }

  getLayerInfo(layerId: string): LayerInfo | null {
    return this.layers.get(layerId) || null;
  }

  getLayersForMap(mapName: string): LayerInfo[] {
    const result: LayerInfo[] = [];
    for (const layer of this.layers.values()) {
      if (layer.mapName === mapName) {
        result.push(layer);
      }
    }
    return result;
  }

  getAllLayers(): Map<string, LayerInfo> {
    return new Map(this.layers);
  }

  getStats(): { totalLayers: number; totalPlayers: number; layersByMap: Map<string, number> } {
    const layersByMap = new Map<string, number>();
    let totalPlayers = 0;

    for (const layer of this.layers.values()) {
      layersByMap.set(layer.mapName, (layersByMap.get(layer.mapName) || 0) + 1);
      totalPlayers += layer.playerCount;
    }

    return {
      totalLayers: this.layers.size,
      totalPlayers,
      layersByMap,
    };
  }

  syncPartyToLeaderLayer(partyLeaderPlayerId: string, partyMemberPlayerIds: string[], _mapName: string): string | null {
    const leaderLayerId = this.playerToLayer.get(partyLeaderPlayerId);

    if (!leaderLayerId) {
      log.warn(`[LAYER] Party leader ${partyLeaderPlayerId} has no layer assignment`);
      return null;
    }

    const leaderLayer = this.layers.get(leaderLayerId);
    if (!leaderLayer) {
      log.warn(`[LAYER] Party leader's layer ${leaderLayerId} not found`);
      return null;
    }

    for (const memberId of partyMemberPlayerIds) {
      const currentLayerId = this.playerToLayer.get(memberId);

      if (!currentLayerId || currentLayerId === leaderLayerId) {
        continue;
      }

      const memberBlock = this.playerBlock.get(memberId);
      if (memberBlock === undefined || !this.hasRoom(leaderLayerId, memberBlock) || !this.ownedIn(leaderLayerId, memberBlock)) {
        continue;
      }

      this.movePlayerToLayer(memberId, leaderLayerId);

      log.debug(`[LAYER] Synced party member ${memberId} to ${leaderLayerId}`);
    }

    const finalLayer = this.layers.get(leaderLayerId)!;
    log.debug(`[LAYER] Party synced to ${leaderLayerId} (${finalLayer.playerCount} players)`);

    return leaderLayerId;
  }
}

const layerManager = new LayerManager();
export default layerManager;
