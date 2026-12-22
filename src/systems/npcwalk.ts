// NPCs that walk a set path. The path is a loop of points, each with a wait, walked at the NPC's speed. Where an NPC is
// follows from the clock alone (its progress along the loop), so the server and every client work it out alike and only
// a change to the clock is sent: a player who talks to a walking NPC stops it for a while (the npcTalkPause setting),
// facing them, and it walks on from where it stood.

import { setting } from "./gamesettings/store";

/** The most points a path keeps, and the bounds of its numbers (a speed in pixels a second, a wait in ms). */
export const WALK_MAX_POINTS = 64;
export const WALK_SPEED_MIN = 1;
export const WALK_SPEED_MAX = 1000;
export const WALK_WAIT_MAX_MS = 10 * 60_000;

/** Where a walking NPC's loop stands: `progress` ms into it at `at`, and moving on from then (stopped before it). */
export interface WalkAnchor { progress: number; at: number; face?: string }
export interface WalkPose { x: number; y: number; direction: string; moving: boolean }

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

/** A path as kept in npcs.walk (JSON: { speed, points: [[x, y, waitMs], ...] }), or null when there is none to walk. */
export function walkOf(stored: unknown): NpcWalk | null {
  let raw: any = stored;
  if (typeof stored === "string") {
    if (!stored.trim()) return null;
    try { raw = JSON.parse(stored); } catch { return null; }
  }
  if (!raw || typeof raw !== "object" || !Array.isArray(raw.points)) return null;
  const speed = whole(raw.speed, WALK_SPEED_MIN, WALK_SPEED_MAX);
  if (speed === null) return null;
  const points: NpcWalkPoint[] = [];
  for (const p of raw.points.slice(0, WALK_MAX_POINTS)) {
    const at = Array.isArray(p) ? { x: p[0], y: p[1], wait: p[2] } : p;
    const x = whole(at?.x, -1e9, 1e9), y = whole(at?.y, -1e9, 1e9);
    if (x === null || y === null) return null;
    points.push({ x, y, wait: whole(at?.wait, 0, WALK_WAIT_MAX_MS) ?? 0 });
  }
  // A loop needs two places to walk between.
  return points.length >= 2 ? { speed, points } : null;
}

/** The text npcs.walk keeps for a path, or null for none. */
export function walkText(walk: unknown): string | null {
  const w = walkOf(walk);
  return w ? JSON.stringify({ speed: w.speed, points: w.points.map((p) => [p.x, p.y, p.wait]) }) : null;
}

const legMs = (walk: NpcWalk, i: number): number => {
  const a = walk.points[i]!, b = walk.points[(i + 1) % walk.points.length]!;
  return (Math.hypot(b.x - a.x, b.y - a.y) / walk.speed) * 1000;
};

/** ms one round of the loop takes: every wait and every leg. */
export function cycleMs(walk: NpcWalk): number {
  let total = 0;
  for (let i = 0; i < walk.points.length; i++) total += walk.points[i]!.wait + legMs(walk, i);
  return total;
}

/** Where an NPC is `progress` ms into its loop, which way it faces and whether it is walking. */
export function walkPose(walk: NpcWalk, progress: number): WalkPose {
  const n = walk.points.length, cycle = cycleMs(walk);
  let t = cycle > 0 ? ((progress % cycle) + cycle) % cycle : 0;
  for (let i = 0; i < n; i++) {
    const a = walk.points[i]!, b = walk.points[(i + 1) % n]!, before = walk.points[(i - 1 + n) % n]!;
    if (t < a.wait) return { x: a.x, y: a.y, direction: directionOf(a.x - before.x, a.y - before.y), moving: false };
    t -= a.wait;
    const leg = legMs(walk, i);
    if (t < leg) {
      const f = leg > 0 ? t / leg : 1;
      return { x: a.x + (b.x - a.x) * f, y: a.y + (b.y - a.y) * f, direction: directionOf(b.x - a.x, b.y - a.y), moving: true };
    }
    t -= leg;
  }
  const first = walk.points[0]!, last = walk.points[n - 1]!;
  return { x: first.x, y: first.y, direction: directionOf(first.x - last.x, first.y - last.y), moving: false };
}

/** How far into its loop an anchored NPC is at `now`: it stands still until the anchor's time, then walks on. */
export const progressAt = (anchor: WalkAnchor, now: number): number => anchor.progress + Math.max(0, now - anchor.at);

/** Every walking NPC's anchor on this server. One never stopped walks with the clock itself. */
const anchors = new Map<number, WalkAnchor>();
const unanchored: WalkAnchor = { progress: 0, at: 0 };

export function anchorOf(npcId: number): WalkAnchor {
  return anchors.get(Number(npcId)) ?? unanchored;
}

/** Where an NPC stands now: on its path when it walks one, else where it was placed. */
export function npcPose(npc: Pick<Npc, "id" | "position" | "walk">, now = Date.now()): WalkPose {
  if (!npc.walk) return { x: Number(npc.position.x), y: Number(npc.position.y), direction: npc.position.direction || "down", moving: false };
  const anchor = anchorOf(Number(npc.id));
  const pose = walkPose(npc.walk, progressAt(anchor, now));
  return now < anchor.at ? { ...pose, direction: anchor.face ?? pose.direction, moving: false } : pose;
}

/**
 * Stops a walking NPC where it stands, facing the point given, for the talk pause; one already stopped stays so for the
 * pause from now. The new anchor, or null for an NPC that does not walk or a pause of 0.
 */
export function pauseForTalk(npc: Pick<Npc, "id" | "position" | "walk">, towardX: number, towardY: number, now = Date.now(), pauseMs = setting("npcTalkPause") * 1000): WalkAnchor | null {
  if (!npc.walk || !(pauseMs > 0)) return null;
  const here = npcPose(npc, now);
  const anchor: WalkAnchor = { progress: progressAt(anchorOf(Number(npc.id)), now), at: now + pauseMs, face: directionOf(towardX - here.x, towardY - here.y, here.direction) };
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
 * path keeps clear of them). The anchors are set here; the stops are returned to be told to the players near them.
 */
export function giveWay(npcs: readonly Walker[], now = Date.now(), gap = setting("npcGiveWay")): GiveWay[] {
  if (!(gap > 0)) return [];
  const byMap = new Map<string, Array<{ npc: Walker; map: string; pose: WalkPose; next: { x: number; y: number }; free: boolean }>>();
  for (const npc of walkersIn(npcs)) {
    const walk = npc.walk!, anchor = anchorOf(Number(npc.id));
    const pose = npcPose(npc, now);
    // Where it goes next, `gap` px on along its path from where it stands (also while it stands).
    const ahead = walkPose(walk, progressAt(anchor, Math.max(now, anchor.at)) + (gap / walk.speed) * 1000);
    const map = String(npc.map ?? "").replaceAll(".json", "");
    let list = byMap.get(map.toLowerCase());
    if (!list) byMap.set(map.toLowerCase(), (list = []));
    list.push({ npc, map, pose, next: { x: ahead.x, y: ahead.y }, free: now >= anchor.at && pose.moving });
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
      const anchor: WalkAnchor = { progress: progressAt(anchorOf(Number(a.npc.id)), now), at: now + GIVE_WAY_MS, face: a.pose.direction };
      anchors.set(Number(a.npc.id), anchor);
      out.push({ id: Number(a.npc.id), map: a.map, x: a.pose.x, y: a.pose.y, anchor });
    }
  }
  return out;
}
