/** Marked ground: abilities that warn where they will land and hit whoever is still there. Pure geometry, in map px. */
import { yards } from "./constants";
import type { NavGrid, Point } from "./navgrid";
import type { AbilityArea, AreaMark, AreaShape, CreatureCast, ShownArea } from "./types";

/**
 * circle: round the mark. ring: round the mark, safe near its middle. cone: in front of the creature.
 * line: a lane from the creature. sight: everyone round the mark it can see, so walls and pillars shelter.
 * share: a circle whose damage is split between all who stand in it.
 */
export const AREA_SHAPES: readonly AreaShape[] = ["circle", "ring", "cone", "line", "sight", "share"];
/** The shapes that start at the creature and point at a player. */
const AIMED: ReadonlySet<AreaShape> = new Set(["cone", "line"]);

export const isAimed = (shape: AreaShape): boolean => AIMED.has(shape);

/** An ability's area with its sizes in px, or null for an ability that hits its target directly. */
export function areaOf(ability: { area_shape: AreaShape | ""; area_size: number; area_width: number }): AbilityArea | null {
  if (!ability.area_shape || !(ability.area_size > 0)) return null;
  const width = ability.area_shape === "cone" ? ability.area_width : yards(ability.area_width);
  return { shape: ability.area_shape, size: yards(ability.area_size), width };
}

/** A cast's marked ground and its warning, as clients are told of them. */
export function shownAreas(cast: Pick<CreatureCast, "area">): { areas?: ShownArea[]; warning?: string } {
  if (!cast.area) return {};
  const { area, marks, warning } = cast.area;
  return { areas: marks.map((mark) => ({ ...area, ...mark })), ...(warning ? { warning } : {}) };
}

/** The smaller angle between two directions, in radians. */
const between = (a: number, b: number): number => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));

/** Whether someone standing at `at` is on the marked ground. `grid` is what blocks sight; without one nothing shelters. */
export function inArea(area: AbilityArea, mark: Pick<AreaMark, "x" | "y" | "angle">, at: Point, grid?: Pick<NavGrid, "lineOfSight">): boolean {
  const dx = at.x - mark.x, dy = at.y - mark.y, d = Math.hypot(dx, dy);
  switch (area.shape) {
    case "ring":
      return d <= area.size && d > area.width;
    case "cone":
      // (one standing on the creature is in every cone)
      return d <= area.size && (d < 1 || between(Math.atan2(dy, dx), mark.angle) <= ((area.width / 2) * Math.PI) / 180);
    case "line": {
      const along = dx * Math.cos(mark.angle) + dy * Math.sin(mark.angle), off = dy * Math.cos(mark.angle) - dx * Math.sin(mark.angle);
      return along >= 0 && along <= area.size && Math.abs(off) <= area.width / 2;
    }
    case "sight":
      return d <= area.size && (!grid || grid.lineOfSight(mark, at));
    default:
      return d <= area.size;
  }
}
