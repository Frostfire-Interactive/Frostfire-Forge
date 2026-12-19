import log from "../modules/logger";
import { blockOf, MAX_PLAYERS_PER_LAYER } from "../services/layermanager";
import type { BlockTable } from "./blocks";
import { layerIdOf, layerKey, LAYERS_OPEN_RATIO, LAYERS_PREPARED, LAYERS_SPARE, parseLayerKey } from "./layerkey";
import type { LoadReport } from "./nodes";
import { isLagging } from "./rebalance";
import type { LinkCalls } from "./linkcalls";
import { MapCatalogue, type MapExtent } from "./maps";
import type { ClusterStore } from "./store";

/** The link call that asks a layer's owner to hold a seat on it. */
export const LAYER_SEAT = "LAYER_SEAT";
/** How long a held seat waits for its player to log in on the owner. */
export const SEAT_TTL_MS = 30_000;
/** The longest a login waits for its seat search before it takes the map's route (receiver.ts switchLoginIfElsewhere). */
export const SEAT_FIND_MS = 3_000;
/** How long a layer that refused a seat is not asked again for the same block. */
const FULL_HINT_MS = 1_000;
/** How long one owner may take to answer a seat request before the next layer is tried. */
const SEAT_CALL_MS = 1_000;

export interface SeatDeps {
  store: ClusterStore;
  blocks: BlockTable;
  self: string;
  /** The names of the maps this node has loaded (bare); layer keys are added here as layers open. */
  maps: string[];
  calls: Pick<LinkCalls, "call" | "handle">;
  /** How many of this node's players stand in `block` of the layer (LayerManager.countInBlock). */
  countInBlock(layerId: string, block: string): number;
  /** The layer cap per block (aoi.json MAX_PLAYERS_PER_LAYER). */
  cap?: number;
  now?: () => number;
  /** The live nodes' load reports, for ranking layer owners by load. Absent: every owner counts as equally loaded. */
  loads?: () => Promise<readonly LoadReport[]>;
}

interface Seat { layerId: string; block: string; until: number }

export interface FoundSeat { nodeId: string; layer: number }

/**
 * Layers spread over the nodes (cluster mode). Every map gets LAYERS_PREPARED layers from its first login, each with
 * its own block table laid out by the coordinator (rotated by layer, so layers do not share one layout). A login is
 * given a seat on the least-loaded layer with room at its spot: the layer's owner there holds the seat until the
 * player arrives, so logins at the same moment cannot overfill a block.
 */
export class LayerSeats {
  private held = new Map<string, Seat>();
  private pending = new Map<string, number>();
  private fullUntil = new Map<string, number>();
  private extents = new Map<string, MapExtent>();
  private opening = new Set<string>();
  /** map -> its layer numbers known here, lowest first (1 always). */
  private layers = new Map<string, number[]>();
  /** The layer keys known here, so a key is taken in once without scanning the node's map list. */
  private known = new Set<string>();
  /** Maps whose LAYERS_PREPARED layers were published by this node (on the first seat asked there). */
  private prepared = new Set<string>();
  /** A prepare already under way, by map: concurrent first logins share the one publish. */
  private preparing = new Map<string, Promise<void>>();
  /**
   * When this node gave each owner a seat, newest last. Load reports come once a second: until an owner's next one, the
   * seats given to it here count as its players, so the logins of that second do not all pick the same owner.
   */
  private given = new Map<string, number[]>();
  private readonly cap: number;
  private readonly now: () => number;
  private stopHandler: (() => void) | null = null;

  constructor(private deps: SeatDeps) {
    this.cap = deps.cap ?? MAX_PLAYERS_PER_LAYER;
    this.now = deps.now ?? (() => Date.now());
  }

  /**
   * Starts answering seat requests and takes in the layers the cluster already has. A map's LAYERS_PREPARED layers
   * are published when the first seat is asked on it (prepare), so maps no one logs in to (houses, interiors) hold no
   * tables beyond their own.
   */
  async start(extents: MapExtent[], prepareNow: readonly string[] = []): Promise<void> {
    this.stopHandler = this.deps.calls.handle(LAYER_SEAT, (body) => this.hold(body));
    for (const extent of extents) {
      const { map, layer } = parseLayerKey(extent.name);
      if (layer === 1) this.extents.set(map, extent);
    }
    // Layers other nodes published before this one started.
    const layered = (await new MapCatalogue(this.deps.store).all()).filter((published) => {
      const { map, layer } = parseLayerKey(published.name);
      return layer > 1 && this.extents.has(map);
    });
    this.takeIn(layered);
    await this.deps.blocks.preload(layered.map((extent) => extent.name));
    // The maps crowds log in to have their layers from the start: published by the first login, they were laid out
    // seconds later, and every login of those seconds had layer 1 alone, on the one node that owns its spot.
    await Promise.all(prepareNow.map((map) => this.prepare(map)));
    // A layer another node published: its table arrives with "blocks-changed", and its size is its map's.
    this.deps.blocks.onChange((name) => {
      const { map, layer } = parseLayerKey(name);
      const base = this.extents.get(map);
      if (layer > 1 && base && !this.known.has(name)) this.takeIn([{ ...base, name }]);
    });
  }

  /** Publishes layers 2..LAYERS_PREPARED of `map` once; the coordinator lays them out over the nodes. */
  async prepare(map: string): Promise<void> {
    if (this.prepared.has(map)) return;
    let going = this.preparing.get(map);
    if (!going) {
      going = this.doPrepare(map).finally(() => { this.preparing.delete(map); });
      this.preparing.set(map, going);
    }
    await going;
  }

  private async doPrepare(map: string): Promise<void> {
    const base = this.extents.get(map);
    if (!base || this.prepared.has(map)) return;
    this.prepared.add(map);
    const layered: MapExtent[] = [];
    for (let n = 2; n <= LAYERS_PREPARED; n++) if (!this.known.has(layerKey(map, n))) layered.push({ ...base, name: layerKey(map, n) });
    if (layered.length === 0) return;
    try {
      await new MapCatalogue(this.deps.store).publish(layered);
      this.takeIn(layered);
      await this.deps.blocks.preload(layered.map((extent) => extent.name));
    } catch (error) {
      this.prepared.delete(map);
      log.error(`Could not prepare the layers of map ${map}: ${error}`);
    }
  }

  stop(): void {
    this.stopHandler?.();
    this.stopHandler = null;
  }

  /** The layer numbers of `map` this node knows, lowest first. */
  layersOf(map: string): readonly number[] {
    return this.layers.get(String(map ?? "").replace(/\.json$/, "")) ?? ONLY_BASE;
  }

  /** Whether this node owns `layer` of `map` at (x, y). Layer 1 where no node owns it yet is played where the player is. */
  ownsHere(map: string, layer: number, x: number, y: number): boolean {
    const owner = this.deps.blocks.ownerOf(layerKey(map, layer), x, y)?.nodeId;
    return owner === this.deps.self || (owner === undefined && layer === 1);
  }

  /** Seats held here for players not arrived yet, in `block` of the layer. */
  pendingIn(layerId: string, block: string): number {
    this.sweep();
    return this.pending.get(`${layerId}|${block}`) ?? 0;
  }

  /** The layer id of the seat held here for `account`, which is given up. Null when none is held. */
  take(account: string): string | null {
    this.sweep();
    const key = String(account ?? "").toLowerCase();
    const seat = this.held.get(key);
    if (!seat) return null;
    this.release(key, seat);
    return seat.layerId;
  }

  /** Whether a seat is held here for `account` (it stays held). */
  holds(account: string): boolean {
    this.sweep();
    return this.held.has(String(account ?? "").toLowerCase());
  }

  /**
   * The live load reports, or none when they cannot be read: ranking then falls back to layer order. One read serves
   * every search for LOADS_FRESH_MS, and an older one is used while the next is read (up to LOADS_STALE_MS): reports
   * change once a second, the seats given since count on top (givenSince), and a read per login was one Redis read per
   * node per login, which in a crowd of logins took seconds.
   */
  private async reports(): Promise<readonly LoadReport[]> {
    if (!this.deps.loads) return [];
    const now = this.now();
    const age = this.loadsRead ? now - this.loadsRead.at : Infinity;
    if (age < LOADS_FRESH_MS) return this.loadsRead!.reports;
    const reading = this.readLoads();
    if (age < LOADS_STALE_MS) return this.loadsRead!.reports;
    return reading;
  }

  private loadsRead: { at: number; reports: readonly LoadReport[] } | null = null;
  private loadsReading: Promise<readonly LoadReport[]> | null = null;

  private readLoads(): Promise<readonly LoadReport[]> {
    if (this.loadsReading) return this.loadsReading;
    const reading = (async () => {
      try {
        const reports = await this.deps.loads!();
        this.loadsRead = { at: this.now(), reports };
        return reports;
      } catch {
        return this.loadsRead?.reports ?? [];
      }
    })().finally(() => { if (this.loadsReading === reading) this.loadsReading = null; });
    this.loadsReading = reading;
    return reading;
  }

  /**
   * After a seat lands: when the highest layer's block is nearly full (LAYERS_OPEN_RATIO of the cap — with
   * least-loaded spreading that means every layer is filling together), or fewer than LAYERS_SPARE layers are
   * open above the one found, open the next layers so the coordinator lays them out in time.
   */
  private afterSeat(name: string, layer: number, block: string, reports: readonly LoadReport[]): void {
    const layers = this.layersOf(name);
    const highest = layers[layers.length - 1]!;
    const key = `${layerKey(name, highest)}|${block}`;
    let used = 0;
    for (const report of reports) used += Number(report.blocks?.[key]) || 0;
    const highestId = layerIdOf(name, highest);
    if (this.deps.blocks.ownersOf(layerKey(name, highest))[block]?.nodeId === this.deps.self) {
      used = Math.max(used, this.deps.countInBlock(highestId, block) + this.pendingIn(highestId, block));
    }
    const nearlyFull = this.cap > 0 && used >= LAYERS_OPEN_RATIO * this.cap;
    if (!nearlyFull && highest - layer >= LAYERS_SPARE) return;
    const upTo = Math.max(highest + 1, layer + LAYERS_SPARE);
    for (let n = highest + 1; n <= upTo; n++) void this.open(name, n);
  }

  /**
   * A seat for `account` at (x, y) of `map`: on the lowest layer with room at that spot, held by that layer's owner
   * there. Owners a lagging node holds rank last.
   */
  /**
   * A seat for `account` at (x, y) of `map`. `prefer`: the layer of their party there (partylayers.ts), tried first and
   * taken when it has room, so a party plays together; else the lowest layer with room, as for anyone.
   */
  async find(map: string, x: number, y: number, account: string, prefer: number | null = null): Promise<FoundSeat | null> {
    const name = String(map ?? "").replace(/\.json$/, "");
    await this.prepare(name).catch(() => {});
    const layers = this.layersOf(name);
    const block = blockOf(x, y);
    const reports = await this.reports();
    const live = reports.length > 0 ? new Set(reports.map((r) => r.nodeId)) : null;
    interface Candidate { layer: number; owner: string; load: number; lagging: boolean }
    const rank = (layer: number, owner: string): Candidate => {
      const report = reports.find((r) => r.nodeId === owner);
      // The node's players (its awake creatures count a tenth each, as in its block load), and the seats given to it
      // here since it reported them.
      const reported = report ? (Number(report.players) || 0) + 0.1 * (Number(report.creatures) || 0) : 0;
      const load = reported + this.givenSince(owner, Number(report?.at) || 0);
      return { layer, owner, load, lagging: report ? isLagging(report) : false };
    };
    // Layers fill in order: the lowest with room takes the player, so players see each other, and the next layer opens
    // when one is full there (its owner refuses the seat). A lagging owner is passed over while another has room. The
    // load of the nodes is spread by the layers' layouts (each layer's blocks are laid out over the nodes on its own).
    const byRank = (a: Candidate, b: Candidate) =>
      Number(a.lagging) - Number(b.lagging) || a.layer - b.layer || a.load - b.load || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
    const candidates: Candidate[] = [];
    const why: string[] = [];
    // A new layer opens only when every layer here was laid out and refused: not while the coordinator is still laying them out.
    let allRefused = true;
    for (const layer of layers) {
      const owner = this.deps.blocks.ownerOf(layerKey(name, layer), x, y)?.nodeId;
      if (!owner) {
        allRefused = false;
        why.push(`${layer}: no owner`);
        continue;
      }
      if (live && !live.has(owner)) {
        why.push(`${layer}: owner ${owner} is not live`);
        continue;
      }
      candidates.push(rank(layer, owner));
    }
    candidates.sort(byRank);
    if (prefer !== null) {
      const at = candidates.findIndex((c) => c.layer === prefer);
      if (at > 0) candidates.unshift(...candidates.splice(at, 1));
    }
    for (const { layer, owner } of candidates) {
      const key = layerKey(name, layer);
      const hint = `${key}|${block}`;
      if ((this.fullUntil.get(hint) ?? 0) > this.now()) {
        why.push(`${layer}: full on ${owner}`);
        continue;
      }
      const body = { map: name, layer, x, y, account };
      let ok = false;
      if (owner === this.deps.self) {
        ok = this.hold(body);
        if (!ok) why.push(`${layer}: refused here`);
      } else {
        const outcome = await this.deps.calls.call(owner, LAYER_SEAT, body, { timeoutMs: SEAT_CALL_MS });
        ok = outcome.ok && outcome.answer === true;
        // No link to that owner (nodes link only to the owners of blocks next to theirs): the login is sent there
        // anyway, and the owner takes its seat when it arrives (holdHere). Skipping it would leave the owner only the
        // logins of nodes that link to it.
        if (!ok && !outcome.ok && outcome.why === "down" && outcome.unsent === true) {
          this.afterSeat(name, layer, block, reports);
          this.gave(owner);
          return { nodeId: owner, layer };
        }
        if (!ok) why.push(`${layer}: ${outcome.ok ? "refused" : `not asked (${(outcome as any).why ?? "failed"})`} by ${owner}`);
      }
      if (!ok) {
        this.fullUntil.set(hint, this.now() + FULL_HINT_MS);
        continue;
      }
      this.afterSeat(name, layer, block, reports);
      this.gave(owner);
      return { nodeId: owner, layer };
    }
    if (allRefused) {
      // Every laid-out layer refused (or its owner is gone): open the next one, so the next login has somewhere new.
      void this.open(name, layers[layers.length - 1]! + 1);
    }
    // No layer here had room or answered in time: the laid-out layers take the player over their cap, least-loaded
    // first (rotating among owners loaded alike), so a crowd waiting for the next layer is shared by their nodes
    // instead of piling on the one that owns layer 1.
    const byLoad = (a: Candidate, b: Candidate) =>
      Number(a.lagging) - Number(b.lagging) || a.load - b.load || a.layer - b.layer || (a.owner < b.owner ? -1 : a.owner > b.owner ? 1 : 0);
    const laidOut = this.rotateTies([...candidates].sort(byLoad));
    for (let tried = 0; tried < Math.min(laidOut.length, OVERFLOW_TRIES); tried++) {
      const { layer, owner } = laidOut[tried]!;
      const body = { map: name, layer, x, y, account, force: true };
      const ok = owner === this.deps.self
        ? this.hold(body)
        : await this.deps.calls.call(owner, LAYER_SEAT, body, { timeoutMs: SEAT_CALL_MS }).then((outcome) => outcome.ok && outcome.answer === true);
      if (ok) {
        this.gave(owner);
        return { nodeId: owner, layer };
      }
      why.push(`${layer}: not taken over its cap by ${owner}`);
    }
    const now = this.now();
    if (now - this.noSeatLoggedAt >= NO_SEAT_LOG_EVERY_MS) {
      this.noSeatLoggedAt = now;
      log.warn(`No seat for ${account} on map ${name} at ${Math.round(x)},${Math.round(y)}: ${why.join("; ") || "no layers"}`);
    }
    return null;
  }

  /** How many seats this node gave `owner` after `since` (its last load report). */
  private givenSince(owner: string, since: number): number {
    const times = this.given.get(owner);
    if (!times) return 0;
    let count = 0;
    for (let i = times.length - 1; i >= 0 && times[i]! > since; i--) count++;
    return count;
  }

  private gave(owner: string): void {
    const now = this.now();
    const times = this.given.get(owner) ?? [];
    times.push(now);
    // Only what a report may not have counted yet is kept.
    while (times.length > 0 && times[0]! < now - GIVEN_KEEP_MS) times.shift();
    this.given.set(owner, times);
  }

  private noSeatLoggedAt = -Infinity;
  /** Which equally-loaded laid-out layer takes the next player over its cap. */
  private overflowTurn = 0;

  /** The candidates as ranked, with the equally-loaded head group rotated by the overflow turn. */
  private rotateTies<T extends { load: number; lagging: boolean }>(candidates: T[]): T[] {
    if (candidates.length === 0) return candidates;
    const first = candidates[0]!;
    let end = 1;
    while (end < candidates.length && candidates[end]!.load === first.load && candidates[end]!.lagging === first.lagging) end++;
    const turn = this.overflowTurn++ % end;
    return [...candidates.slice(turn, end), ...candidates.slice(0, turn), ...candidates.slice(end)];
  }

  /** Owner side of LAYER_SEAT: holds a seat when the layer's block has room counting the seats already held. */
  hold(body: any): boolean {
    const map = String(body?.map ?? "");
    const layer = Math.floor(Number(body?.layer));
    const x = Number(body?.x);
    const y = Number(body?.y);
    const account = String(body?.account ?? "").toLowerCase();
    if (!map || !account || !Number.isInteger(layer) || layer < 1 || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    if (!this.ownsHere(map, layer, x, y)) return false;
    const layerId = layerIdOf(map, layer);
    const block = blockOf(x, y);
    const previous = this.held.get(account);
    if (previous) this.release(account, previous);
    if (body?.force !== true && this.deps.countInBlock(layerId, block) + this.pendingIn(layerId, block) >= this.cap) return false;
    this.held.set(account, { layerId, block, until: this.now() + SEAT_TTL_MS });
    const slot = `${layerId}|${block}`;
    this.pending.set(slot, (this.pending.get(slot) ?? 0) + 1);
    return true;
  }

  /**
   * A seat here for a login another node sent here without one (it has no link to this node to ask over): on the
   * lowest layer with room this node owns at (x, y) (layers fill in order, as in find), over its cap only when every
   * one of them is full, then on the least filled. False when this node owns no layer there.
   */
  holdHere(map: string, x: number, y: number, account: string): boolean {
    const name = String(map ?? "").replace(/\.json$/, "");
    if (!Number.isFinite(x) || !Number.isFinite(y)) return false;
    const block = blockOf(x, y);
    const owned = this.layersOf(name)
      .filter((layer) => this.deps.blocks.ownerOf(layerKey(name, layer), x, y)?.nodeId === this.deps.self)
      .map((layer) => {
        const layerId = layerIdOf(name, layer);
        return { layer, used: this.deps.countInBlock(layerId, block) + this.pendingIn(layerId, block) };
      })
      .sort((a, b) => a.layer - b.layer);
    if (owned.length === 0) return false;
    const body = { map: name, x, y, account };
    for (const { layer } of owned) if (this.hold({ ...body, layer })) return true;
    const leastFilled = [...owned].sort((a, b) => a.used - b.used || a.layer - b.layer)[0]!;
    return this.hold({ ...body, layer: leastFilled.layer, force: true });
  }

  /** A seat for `account` on `layer` of `map` that does not look at the count: a handoff arrival keeps its layer. */
  keepFor(account: string, map: string, layer: number, x: number, y: number, ttlMs: number = SEAT_TTL_MS): void {
    const key = String(account ?? "").toLowerCase();
    if (!key || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const previous = this.held.get(key);
    if (previous) this.release(key, previous);
    const layerId = layerIdOf(String(map ?? "").replace(/\.json$/, ""), Math.max(1, Math.floor(layer)));
    const block = blockOf(x, y);
    this.held.set(key, { layerId, block, until: this.now() + ttlMs });
    const slot = `${layerId}|${block}`;
    this.pending.set(slot, (this.pending.get(slot) ?? 0) + 1);
  }

  /** Publishes layer `n` of `map` (and any below it not yet published); the coordinator lays it out. */
  async open(map: string, n: number): Promise<void> {
    const base = this.extents.get(map);
    const key = layerKey(map, n);
    if (!base || n < 2 || this.known.has(key) || this.opening.has(key)) return;
    this.opening.add(key);
    try {
      const extent = { ...base, name: key };
      await new MapCatalogue(this.deps.store).publish([extent]);
      this.takeIn([extent]);
      await this.deps.blocks.load(key);
      log.info(`Opened layer ${n} of map ${map}: the coordinator gives it to a node`);
    } catch (error) {
      log.error(`Could not open layer ${n} of map ${map}: ${error}`);
    } finally {
      this.opening.delete(key);
    }
  }

  private takeIn(extents: MapExtent[]): void {
    const fresh = extents.filter((extent) => !this.known.has(extent.name));
    if (fresh.length === 0) return;
    this.deps.blocks.useExtents(fresh);
    for (const extent of fresh) {
      this.known.add(extent.name);
      this.deps.maps.push(extent.name);
      const { map, layer } = parseLayerKey(extent.name);
      const numbers = this.layers.get(map) ?? [1];
      if (!numbers.includes(layer)) this.layers.set(map, [...numbers, layer].sort((a, b) => a - b));
    }
  }

  private release(account: string, seat: Seat): void {
    this.held.delete(account);
    const slot = `${seat.layerId}|${seat.block}`;
    const left = (this.pending.get(slot) ?? 1) - 1;
    if (left > 0) this.pending.set(slot, left);
    else this.pending.delete(slot);
  }

  private sweep(): void {
    const now = this.now();
    for (const [account, seat] of this.held) if (seat.until <= now) this.release(account, seat);
    if (this.fullUntil.size > 4096) for (const [hint, until] of this.fullUntil) if (until <= now) this.fullUntil.delete(hint);
  }
}

const ONLY_BASE: readonly number[] = Object.freeze([1]);

/**
 * The maps whose layers are prepared when a node starts: where new characters start (settings.default_map) and every
 * world, where players log back in after a restart. Houses, interiors and dungeon copies are prepared at their first
 * login, so they hold no tables nobody plays on.
 */
export function mapsToPrepare(extents: readonly MapExtent[], defaultMap: string, isWorld: (map: string) => boolean): string[] {
  const out = new Set<string>();
  const start = String(defaultMap ?? "").replace(/\.json$/, "");
  for (const extent of extents) {
    const { map, layer } = parseLayerKey(extent.name);
    if (layer !== 1 || map.includes("~")) continue;
    if (map === start || isWorld(map)) out.add(map);
  }
  return [...out];
}
/** A search that found no seat is logged at most this often. */
const NO_SEAT_LOG_EVERY_MS = 5_000;
/** How many laid-out layers are asked to take a player over their cap before the search gives up. */
const OVERFLOW_TRIES = 3;
/** How long a seat given here is remembered for ranking: longer than load reports take to arrive. */
const GIVEN_KEEP_MS = 10_000;
/** How long one read of the load reports serves every seat search as it is. */
const LOADS_FRESH_MS = 250;
/** How old a read of the load reports may be and still serve a search while the next is read. */
const LOADS_STALE_MS = 3_000;

let seats: LayerSeats | null = null;

/** The node's seats, or null outside cluster mode. */
export function layerSeats(): LayerSeats | null {
  return seats;
}

export function useLayerSeats(next: LayerSeats | null): LayerSeats | null {
  const previous = seats;
  seats = next;
  return previous;
}

