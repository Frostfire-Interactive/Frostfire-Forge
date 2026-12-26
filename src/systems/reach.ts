const STEP_PX = 8;

/** The last free spot on a straight way of `px`: a wall, the map's edge or a warp stops it. */
export function reachAlong(from: { x: number; y: number }, way: { x: number; y: number }, px: number, free: (x: number, y: number) => boolean): { x: number; y: number } {
  let at = { x: Math.round(from.x), y: Math.round(from.y) };
  for (let gone = STEP_PX; ; gone += STEP_PX) {
    const by = Math.min(gone, px);
    const next = { x: Math.round(from.x + way.x * by), y: Math.round(from.y + way.y * by) };
    if (!free(next.x, next.y)) return at;
    at = next;
    if (by >= px) return at;
  }
}
