/**
 * The parts a world's open ground is in: two places are in the same part when open tiles join them, side by side. An
 * island, or a valley only a cave leads to, is a part of its own. The quest markers read it (systems/quests/places.ts):
 * a warp that comes out in another part than the quest's place is no way there.
 */

/** The world's collision, as WorldBits has it: 1 where a tile is solid or outside. */
export interface SolidTiles {
  readonly width: number;
  readonly height: number;
  isSet(x: number, y: number): number;
}

/** How far (tiles) open ground is looked for round a point, as an NPC or a doorway may stand on a solid tile. */
const REACH = 3;
/** Rows read before others get a turn. */
const ROWS_AT_ONCE = 64;

export class WalkParts {
  /**
   * The open stretches of each row, from the first row down: where each starts and ends (its last tile), and the stretch
   * its part began at. `rows[y]` is the first stretch of row y.
   */
  constructor(
    private readonly width: number, private readonly height: number, private readonly rows: Uint32Array,
    private readonly from: Uint16Array, private readonly to: Uint16Array, private readonly part: Uint32Array, private readonly size: Uint32Array,
  ) {}

  /** The stretch that holds a tile, or -1 on solid ground. */
  private stretch(x: number, y: number): number {
    if (x < 0 || y < 0 || x >= this.width || y >= this.height) return -1;
    let low = this.rows[y]!, high = this.rows[y + 1]! - 1;
    while (low <= high) {
      const middle = (low + high) >> 1;
      if (this.to[middle]! < x) low = middle + 1;
      else if (this.from[middle]! > x) high = middle - 1;
      else return middle;
    }
    return -1;
  }

  /**
   * The part a tile is in: the largest one near it, so a gap between two crates is not taken for a place. It is named by
   * its first tile, which stays the same when the ground elsewhere changes. Null where no open ground is near.
   */
  near(x: number, y: number): number | null {
    let best = -1;
    for (let dy = -REACH; dy <= REACH; dy++) for (let dx = -REACH; dx <= REACH; dx++) {
      const stretch = this.stretch(x + dx, y + dy);
      if (stretch < 0) continue;
      const part = this.part[stretch]!;
      if (best < 0 || this.size[part]! > this.size[best]!) best = part;
    }
    if (best < 0) return null;
    let row = 0, end = this.height - 1;
    while (row < end) {
      const middle = (row + end + 1) >> 1;
      if (this.rows[middle]! <= best) row = middle; else end = middle - 1;
    }
    return row * this.width + this.from[best]!;
  }
}

/** Reads the parts of a world. It lets others have a turn as it goes: a large world has a hundred million tiles. */
export async function findWalkParts(tiles: SolidTiles): Promise<WalkParts> {
  const { width, height } = tiles;
  const rows = new Uint32Array(height + 1), from: number[] = [], to: number[] = [], over: number[] = [];
  const first = (stretch: number): number => {
    while (over[stretch] !== stretch) stretch = over[stretch] = over[over[stretch]!]!;
    return stretch;
  };
  for (let y = 0; y < height; y++) {
    if (y % ROWS_AT_ONCE === 0 && y) await new Promise<void>((done) => setImmediate(done));
    rows[y] = from.length;
    let above = y ? rows[y - 1]! : 0;
    const aboveEnd = rows[y]!;
    for (let x = 0; x < width; x++) {
      if (tiles.isSet(x, y)) continue;
      const start = x, own = from.length;
      while (x + 1 < width && !tiles.isSet(x + 1, y)) x++;
      from.push(start);
      to.push(x);
      over.push(own);
      while (above < aboveEnd && to[above]! < start) above++;
      for (let k = above; k < aboveEnd && from[k]! <= x; k++) {
        const a = first(k), b = first(own);
        if (a < b) over[b] = a; else over[a] = b;
      }
    }
  }
  rows[height] = from.length;
  const part = new Uint32Array(from.length), size = new Uint32Array(from.length);
  for (let i = 0; i < from.length; i++) {
    part[i] = first(i);
    size[part[i]!]! += to[i]! - from[i]! + 1;
  }
  return new WalkParts(width, height, rows, Uint16Array.from(from), Uint16Array.from(to), part, size);
}
