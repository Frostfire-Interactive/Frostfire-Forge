// NPCs that walk a set path. The path is a loop of points, each with a wait, walked at the NPC's speed. Where an NPC is
// follows from the clock alone (its progress along the loop), so the server and every client work it out alike and only
// a change to the clock is sent: a player who talks to a walking NPC stops it for a while (the npcTalkPause setting),
// facing them, and it walks on from where it stood. A point may be on another map: the NPC steps from the point before it
// straight to it, as a player does through a door, and is on that map until its path leaves it. A path may have a night:
// the NPC then lives by a routine (npcroutine.ts), on this path by day and on that one by night.

import { npcHours, setting } from "./gamesettings/store";
import { keepsRoutine, routineAt, routineClock, type RoutineHours, type RoutineTimes } from "./npcroutine";

/** The most points a path keeps, and the bounds of its numbers (a speed in pixels a second, a wait in ms). */
export const WALK_MAX_POINTS = 64;
export const WALK_SPEED_MIN = 1;
export const WALK_SPEED_MAX = 1000;
export const WALK_WAIT_MAX_MS = 10 * 60_000;

/** Where a walking NPC's loop stands: `progress` ms into it at `at`, and moving on from then (stopped before it). */
export interface WalkAnchor { progress: number; at: number; face?: string }
/**
 * `map` is the map it is on when that is not the NPC's own (or, with walkOnMaps, always); `resting` when it spends its
 * day or its night standing there.
 */
export interface WalkPose { x: number; y: number; direction: string; moving: boolean; map?: string; resting?: boolean }

/** A map's name, without the ending its file has. */
const mapName = (map: unknown): string => String(map ?? "").replaceAll(".json", "").trim();
/** Whether two points of a path are on one map. */
const sameMap = (a: NpcWalkPoint, b: NpcWalkPoint): boolean => (a.map ?? "").toLowerCase() === (b.map ?? "").toLowerCase();

const DIRECTIONS = ["right", "downright", "down", "downleft", "left", "upleft", "up", "upright"] as const;

/** The eight-way direction of a step (screen y grows downward). */
export function directionOf(dx: number, dy: number, otherwise = "down"): string {
  if (dx === 0 && dy === 0) return otherwise;
  const sector = Math.round(Math.atan2(dy, dx) / (Math.PI / 4));
  return DIRECTIONS[(sector + 8) % 8]!;
}

const whole = (value: unknown, min: number, max: number): number | null => {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, Math.round(n))) : null;
};

/** Points as kept or sent, or null when one of them is no place. `own` is the NPC's own map: a point that names it is kept without. */
function pointsOf(raw: unknown, own: string): NpcWalkPoint[] | null {
  const points: NpcWalkPoint[] = [];
  for (const p of Array.isArray(raw) ? raw.slice(0, WALK_MAX_POINTS) : []) {
    const at = Array.isArray(p) ? { x: p[0], y: p[1], wait: p[2], map: p[3] } : p;
    const x = whole(at?.x, -1e9, 1e9), y = whole(at?.y, -1e9, 1e9);
    if (x === null || y === null) return null;
    const map = typeof at?.map === "string" ? mapName(at.map) : "";
    points.push({ x, y, wait: whole(at?.wait, 0, WALK_WAIT_MAX_MS) ?? 0, ...(map && map.toLowerCase() !== own ? { map } : {}) });
  }
  return points;
}

const faceOf = (raw: any): { face?: string } => ((DIRECTIONS as readonly unknown[]).includes(raw?.face) ? { face: raw.face } : {});

/**
 * A path as kept in npcs.walk (JSON: { speed, points: [[x, y, waitMs], ...] }, a point on another map than the NPC's own
 * with that map's name last, and for one with a routine night: { way, points } of such points), or null when there is none
 * to walk. `home` is the NPC's own map.
 */
export function walkOf(stored: unknown, home?: unknown): NpcWalk | null {
  let raw: any = stored;
  if (typeof stored === "string") {
    if (!stored.trim()) return null;
    try { raw = JSON.parse(stored); } catch { return null; }
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.points)) return null;
  const speed = whole(raw.speed, WALK_SPEED_MIN, WALK_SPEED_MAX);
  if (speed === null) return null;
  const own = mapName(home).toLowerCase();
  const points = pointsOf(raw.points, own), nights = pointsOf(raw.night?.points, own), way = pointsOf(raw.night?.way, own);
  if (!points || !nights || !way) return null;
  // A loop needs two places to walk between, unless the other is where the night is spent.
  if (nights.length > 0 && points.length > 0) return { speed, points, ...faceOf(raw), night: { way, points: nights, ...faceOf(raw.night) } };
  return points.length >= 2 ? { speed, points } : null;
}

/** The text npcs.walk keeps for a path, or null for none. */
export function walkText(walk: unknown, home?: unknown): string | null {
  const w = walkOf(walk, home);
  if (!w) return null;
  const kept = (points: NpcWalkPoint[]) => points.map((p) => (p.map ? [p.x, p.y, p.wait, p.map] : [p.x, p.y, p.wait]));
  return JSON.stringify({ ...w, points: kept(w.points), ...(w.night ? { night: { ...w.night, way: kept(w.night.way), points: kept(w.night.points) } } : {}) });
}

/** Every point of an NPC's path: by day, on the way home and by night. */
export function walkStops(walk: NpcWalk | null | undefined): NpcWalkPoint[] {
  if (!walk) return [];
  return walk.night ? [...walk.points, ...walk.night.way, ...walk.night.points] : walk.points;
}

/** The other maps an NPC's path goes to. */
export function walkMaps(walk: NpcWalk | null | undefined): string[] {
  const maps = new Set<string>();
  for (const p of walkStops(walk)) if (p.map) maps.add(p.map);
  return [...maps];
}

/** A path as clients are sent it: with every point's map named when it goes to another, else as it is. */
export function walkOnMaps(walk: NpcWalk | null | undefined, home: unknown): NpcWalk | null {
  if (!walk) return null;
  if (!walkStops(walk).some((p) => p.map)) return walk;
  const named = (points: NpcWalkPoint[]) => points.map((p) => ({ ...p, map: p.map ?? mapName(home) }));
  return { ...walk, points: named(walk.points), ...(walk.night ? { night: { ...walk.night, way: named(walk.night.way), points: named(walk.night.points) } } : {}) };
}

const legMs = (walk: NpcWalk, i: number): number => {
  const a = walk.points[i]!, b = walk.points[(i + 1) % walk.points.length]!;
  // Through a door: at once.
  if (!sameMap(a, b)) return 0;
  return (Math.hypot(b.x - a.x, b.y - a.y) / walk.speed) * 1000;
};

/** What a path's legs and its whole round take, worked out once per path: every walker is asked for ten times a second. */
const timesOf = new WeakMap<NpcWalk, { legs: number[]; cycle: number }>();
function times(walk: NpcWalk): { legs: number[]; cycle: number } {
  let held = timesOf.get(walk);
  if (!held) {
    const legs = walk.points.map((_, i) => legMs(walk, i));
    held = { legs, cycle: legs.reduce((total, leg, i) => total + leg + walk.points[i]!.wait, 0) };
    timesOf.set(walk, held);
  }
  return held;
}

/** ms one round of the loop takes: every wait and every leg. */
export const cycleMs = (walk: NpcWalk): number => times(walk).cycle;

/** The way an NPC faces while it waits at point i: the way it came, or, just through a door, the way it goes on. */
function facingAt(walk: NpcWalk, i: number): string {
  const n = walk.points.length, at = walk.points[i]!, before = walk.points[(i - 1 + n) % n]!, next = walk.points[(i + 1) % n]!;
  if (sameMap(before, at)) return directionOf(at.x - before.x, at.y - before.y);
  return sameMap(at, next) ? directionOf(next.x - at.x, next.y - at.y) : "down";
}

const onMap = (p: NpcWalkPoint): { map?: string } => (p.map ? { map: p.map } : {});

/** Where an NPC is `progress` ms into its loop, which way it faces and whether it is walking. */
export function walkPose(walk: NpcWalk, progress: number): WalkPose {
  const n = walk.points.length;
  // One point: it stands there.
  if (n === 1) return { x: walk.points[0]!.x, y: walk.points[0]!.y, direction: walk.face ?? "down", moving: false, ...onMap(walk.points[0]!) };
  const { legs, cycle } = times(walk);
  let t = cycle > 0 ? ((progress % cycle) + cycle) % cycle : 0;
  for (let i = 0; i < n; i++) {
    const a = walk.points[i]!, b = walk.points[(i + 1) % n]!;
    if (t < a.wait) return { x: a.x, y: a.y, direction: facingAt(walk, i), moving: false, ...onMap(a) };
    t -= a.wait;
    const leg = legs[i]!;
    if (t < leg) {
      const f = leg > 0 ? t / leg : 1;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, direction: directionOf(b.x - a.x, b.y - a.y), moving: true, ...onMap(a) };
    }
    t -= leg;
  }
  const first = walk.points[0]!;
  return { x: first.x, y: first.y, direction: facingAt(walk, 0), moving: false, ...onMap(first) };
}

/** A path walked once from its first point to its last (the way home, or back out), `t` ms into it. */
function wayPose(way: NpcWalk, t: number): WalkPose {
  const { legs } = times(way), last = way.points.length - 1;
  for (let i = 0; i < last; i++) {
    const a = way.points[i]!, b = way.points[i + 1]!, wait = i > 0 ? a.wait : 0, leg = legs[i]!;
    if (t < wait) return { x: a.x, y: a.y, direction: facingAt(way, i), moving: false, ...onMap(a) };
    t -= wait;
    if (t < leg) return { x: a.x + (b.x - a.x) * (t / leg), y: a.y + (b.y - a.y) * (t / leg), direction: directionOf(b.x - a.x, b.y - a.y), moving: true, ...onMap(a) };
    t -= leg;
  }
  const end = way.points[last]!;
  return { x: end.x, y: end.y, direction: facingAt(way, last), moving: false, ...onMap(end) };
}

/** The four paths of a routine, and what each takes, worked out once per path. */
interface Routine { paths: Record<"day" | "home" | "night" | "out", NpcWalk>; times: RoutineTimes }
const routines = new WeakMap<NpcWalk, Routine>();
function routineOf(walk: NpcWalk): Routine {
  let held = routines.get(walk);
  if (!held) {
    const { speed, night } = walk, way = [walk.points[0]!, ...night!.way, night!.points[0]!];
    const paths = { day: walk, home: { speed, points: way }, night: { ...night!, speed }, out: { speed, points: [...way].reverse() } };
    const round = (path: NpcWalk) => (path.points.length > 1 ? cycleMs(path) : 0);
    // The way is walked once: without the leg back from its end, or the waits at both ends.
    const legs = times(paths.home).legs.slice(0, -1);
    held = { paths, times: { day: round(walk), night: round(paths.night), way: legs.reduce((total, leg) => total + leg, 0) + night!.way.reduce((total, p) => total + p.wait, 0) } };
    routines.set(walk, held);
  }
  return held;
}

/** Whether an NPC's path is one of a routine that is kept now. */
const onRoutine = (walk: NpcWalk, hours: RoutineHours): boolean => !!walk.night && keepsRoutine(hours);

/** Where an NPC on a path is at `progress`: ms into its loop, or, with a routine, the time it lives by (npcroutine.ts). */
export function pathPose(walk: NpcWalk, id: number, progress: number, hours: RoutineHours = npcHours()): WalkPose {
  if (!onRoutine(walk, hours)) return walkPose(walk, progress);
  const { paths, times: takes } = routineOf(walk), spot = routineAt(id, takes, hours, progress);
  if (spot.part === "home" || spot.part === "out") return wayPose(paths[spot.part], spot.progress);
  // Waiting for its round to begin it stands at the first point.
  const pose = walkPose(paths[spot.part], spot.progress);
  return spot.resting ? { ...pose, moving: false, resting: true } : pose;
}

/** How far along its path an anchored NPC is at `now`: it stands still until the anchor's time, then walks on. */
export function progressAt(anchor: WalkAnchor, now: number, walk?: NpcWalk | null, id = 0, hours?: RoutineHours): number {
  if (walk?.night) {
    const keeps = hours ?? npcHours();
    if (keepsRoutine(keeps)) return routineClock(id, routineOf(walk).times, keeps, anchor, now);
  }
  return anchor.progress + Math.max(0, now - anchor.at);
}

/** Every walking NPC's anchor on this server. One never stopped walks with the clock itself. */
const anchors = new Map<number, WalkAnchor>();
const unanchored: WalkAnchor = { progress: 0, at: 0 };

export function anchorOf(npcId: number): WalkAnchor {
  return anchors.get(Number(npcId)) ?? unanchored;
}

/** Where an NPC stands now: on its path when it walks one, else where it was placed. */
export function npcPose(npc: Pick<Npc, "id" | "position" | "walk">, now = Date.now(), hours?: RoutineHours): WalkPose {
  if (!npc.walk) return { x: Number(npc.position?.x), y: Number(npc.position?.y), direction: npc.position?.direction || "down", moving: false };
  const id = Number(npc.id), anchor = anchorOf(id);
  const pose = npc.walk.night
    ? pathPose(npc.walk, id, progressAt(anchor, now, npc.walk, id, hours), hours)
    : walkPose(npc.walk, progressAt(anchor, now));
  return now < anchor.at ? { ...pose, direction: anchor.face ?? pose.direction, moving: false } : pose;
}

/** The map an NPC is on now and where on it: what a player has to be near to deal with it. */
export function npcSpot(npc: Pick<Npc, "id" | "map" | "position" | "walk">, now = Date.now()): { map: string; x: number; y: number } {
  const pose = npcPose(npc, now);
  return { map: pose.map ?? mapName(npc.map), x: pose.x, y: pose.y };
}

/**
 * Stops a walking NPC where it stands, facing the point given, for the talk pause; one already stopped stays so for the
 * pause from now. The new anchor, or null for an NPC that does not walk or a pause of 0.
 */
export function pauseForTalk(npc: Pick<Npc, "id" | "position" | "walk">, towardX: number, towardY: number, now = Date.now(), pauseMs = setting("npcTalkPause") * 1000): WalkAnchor | null {
  if (!npc.walk || !(pauseMs > 0)) return null;
  const here = npcPose(npc, now);
  const anchor: WalkAnchor = { progress: progressAt(anchorOf(Number(npc.id)), now, npc.walk, Number(npc.id)), at: now + pauseMs, face: directionOf(towardX - here.x, towardY - here.y, here.direction) };
  anchors.set(Number(npc.id), anchor);
  return anchor;
}

/** An NPC whose path changed starts it afresh. */
export function forgetAnchor(npcId: number): void {
  anchors.delete(Number(npcId));
}

/** How long a walker that gives way stands before it looks again. */
export const GIVE_WAY_MS = 500;

export interface GiveWay { id: number; map: string; x: number; y: number; anchor: WalkAnchor }

type Walker = Pick<Npc, "id" | "map" | "position" | "walk" | "hidden">;

/**
 * The NPCs of a list that walk, found once per list: the NPC list holds every map's own NPCs too, far too many to go
 * through ten times a second, and a list that changes is a new array.
 */
const walkersOf = new WeakMap<readonly Walker[], Walker[]>();
function walkersIn(npcs: readonly Walker[]): Walker[] {
  let walkers = walkersOf.get(npcs);
  if (!walkers) walkersOf.set(npcs, (walkers = npcs.filter((npc) => !!npc?.walk && !npc.hidden)));
  return walkers;
}

/**
 * Walking NPCs that would walk into another walking NPC give way: one moving whose point `gap` px ahead comes within
 * `gap` of another (and nearer to it than now) stops where it stands for GIVE_WAY_MS, then looks again. Two heading into
 * each other do not both stop: the one with the lower id keeps its way. NPCs that do not walk are not given way to (a
 * path keeps clear of them), nor to those spending the day or the night where they stand: they would never move on. The
 * anchors are set here; the stops are returned to be told to the players near them. With `seen`, only the NPCs it holds
 * are gone through: nobody is shown the others walk into each other.
 */
export function giveWay(npcs: readonly Walker[], now = Date.now(), gap = setting("npcGiveWay"), seen: ReadonlySet<number> | null = null): GiveWay[] {
  if (!(gap > 0)) return [];
  const hours = npcHours();
  const byMap = new Map<string, Array<{ npc: Walker; map: string; pose: WalkPose; next: { x: number; y: number }; free: boolean }>>();
  for (const npc of walkersIn(npcs)) {
    const walk = npc.walk!, id = Number(npc.id);
    if (seen && !seen.has(id)) continue;
    const anchor = anchorOf(id), pose = npcPose(npc, now, hours);
    if (pose.resting) continue;
    // Where it goes next, `gap` px on along its path from where it stands (also while it stands).
    const ahead = pathPose(walk, id, progressAt(anchor, Math.max(now, anchor.at), walk, id, hours) + (gap / walk.speed) * 1000, hours);
    const map = pose.map ?? mapName(npc.map);
    let list = byMap.get(map.toLowerCase());
    if (!list) byMap.set(map.toLowerCase(), (list = []));
    // About to go through a door: nobody on the other side is in its way here.
    const next = ahead.map === pose.map ? { x: ahead.x, y: ahead.y } : { x: pose.x, y: pose.y };
    list.push({ npc, map, pose, next, free: now >= anchor.at && pose.moving });
  }
  const out: GiveWay[] = [];
  const near = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.hypot(a.x - b.x, a.y - b.y);
  for (const list of byMap.values()) {
    for (const a of list) {
      if (!a.free) continue;
      const blocked = list.some((b) => {
        if (b === a) return false;
        const ahead = near(a.next, b.pose);
        if (ahead >= gap || ahead >= near(a.pose, b.pose)) return false;
        // Heading into each other: the lower id keeps its way.
        const converging = near(b.next, a.pose) < near(b.pose, a.pose);
        return !(converging && Number(a.npc.id) < Number(b.npc.id));
      });
      if (!blocked) continue;
      const anchor: WalkAnchor = { progress: progressAt(anchorOf(Number(a.npc.id)), now, a.npc.walk, Number(a.npc.id), hours), at: now + GIVE_WAY_MS, face: a.pose.direction };
      anchors.set(Number(a.npc.id), anchor);
      out.push({ id: Number(a.npc.id), map: a.map, x: a.pose.x, y: a.pose.y, anchor });
    }
  }
  return out;
}
