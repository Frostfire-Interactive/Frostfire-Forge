// Where a step ends when it runs into a wall (socket/handlers/movement.ts takeStep).

export type StepCollision = { value?: boolean; reason?: string; [key: string]: unknown } | null | undefined;

/**
 * A step that is not blocked ends at its target. One into a wall is walked px by px: up to the wall, and on a diagonal
 * on along it (the x px, else the y px). The engine and the client walk in steps of different lengths: a blocked step
 * that was left out whole had them stand at different distances from the wall, or take a corner differently, and the
 * player was pulled back each time (the client's handoffwalk.ts slideTo has the same). `collision` is blocked when a
 * straight step ends at the wall, or a diagonal one goes nowhere; `moved`: it went some px first. `dropped`: the axis the wall held, or null.
 */
export function slideStep(
  start: { x: number; y: number },
  target: { x: number; y: number },
  stepX: number,
  stepY: number,
  isNoclip: boolean,
  checkAt: (x: number, y: number) => StepCollision,
): { x: number; y: number; collision: StepCollision; dropped: "x" | "y" | null; moved: boolean } {
  const collision = checkAt(target.x, target.y);
  if (isNoclip || collision?.reason !== "tile_collision") {
    return { x: target.x, y: target.y, collision, dropped: null, moved: false };
  }
  const wayX = stepX === 0 ? 0 : target.x - start.x;
  const wayY = stepY === 0 ? 0 : target.y - start.y;
  const pieces = Math.ceil(Math.max(Math.abs(wayX), Math.abs(wayY)));
  let { x, y } = start;
  const diagonal = stepX !== 0 && stepY !== 0;
  let dropped: "x" | "y" | null = null;
  const at = (hit: StepCollision) => ({ x, y, collision: hit, dropped, moved: x !== start.x || y !== start.y });
  for (let i = 1; i <= pieces; i++) {
    const dx = Math.round((wayX * i) / pieces) - Math.round((wayX * (i - 1)) / pieces);
    const dy = Math.round((wayY * i) / pieces) - Math.round((wayY * (i - 1)) / pieces);
    // Both axes, else the x px alone, else the y px alone.
    const ways: Array<["x" | "y" | null, number, number]> = dx !== 0 && dy !== 0 ? [[null, dx, dy], ["y", dx, 0], ["x", 0, dy]] : [[null, dx, dy]];
    let went = false;
    for (const [held, mx, my] of ways) {
      const hit = checkAt(x + mx, y + my);
      if (hit?.reason === "tile_collision") continue;
      x += mx;
      y += my;
      dropped = held ?? dropped;
      // (a warp on the way takes the player there)
      if (hit?.value === true) return at(hit);
      went = true;
      break;
    }
    if (went || (dx === 0 && dy === 0)) continue;
    // A straight step is over; a diagonal may still go on along the wall with its next px.
    if (!diagonal) return at(collision);
    dropped = dx !== 0 && dy === 0 ? "x" : dy !== 0 && dx === 0 ? "y" : dropped;
  }
  // Held on both axes. (One that is less than a px this step, early in a turn, is not held: the walk goes on.)
  if (diagonal && x === start.x && y === start.y && wayX !== 0 && wayY !== 0) return at(collision);
  return at({ value: false, reason: "no_collision" });
}
