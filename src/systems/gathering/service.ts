import log from "../../modules/logger";
import { startsStill, type Activity, type TextKey } from "../activities/model";
import { couldGive, type Given, type RuleSet } from "../activities/rulesets";
import { CLAIM_WINDOW_MS, ClaimWindow } from "./claims";
import type { GatherSpawner } from "./spawner";
import type { GatherNode, Rng } from "./types";

/** Why a player may not gather a node: keys of an activity's texts, which the player's own server puts into its words.
 *  One who is casting is told nothing. */
export const REASONS = {
  gone: "gone", far: "far", dead: "dead", stunned: "stunned", casting: "casting",
  moving: "moving", combat: "combat", full: "full", lost: "lost", failed: "failed",
} as const satisfies Partial<Record<TextKey | "casting", string>>;
export type ReasonKey = keyof typeof REASONS;

/** How the nodes of an area are gathered: its rule set and the activity of that. */
export interface Play {
  activity: Activity;
  rule: RuleSet;
}

/** A player as the rules see them. */
export interface Gatherer {
  id: string;
  username: string;
  map: string;
  layerId: string | null;
  x: number;
  y: number;
  dead: boolean;
  stunned: boolean;
  casting: boolean;
  moving: boolean;
  inCombat: boolean;
}

export type Refusal = { ok: false; reason: ReasonKey };

export interface ServiceDeps {
  spawner: Pick<GatherSpawner, "get" | "take" | "restore" | "settle" | "area">;
  /** The player as they stand now, or null when they left. */
  gatherer(playerId: string): Gatherer | null;
  /** How the nodes of an area are gathered now, or null when its rule set or activity is gone. */
  playOf(areaId: number): Play | null;
  hasRoomFor(username: string, gives: readonly Given[]): Promise<boolean>;
  r?: Rng;
  windowMs?: number;
  later?(run: () => void, ms: number): void;
  now?(): number;
}

/** Items as the log names them. */
export const said = (gives: readonly Given[]): string => gives.map(({ item, quantity }) => `${quantity} x ${item}`).join(", ") || "nothing";

/** Where something is that is used. `layerId` null: it is on every layer of its map. */
export type Spot = Pick<GatherNode, "map" | "x" | "y"> & { layerId: string | null };

/** Why `g`, where and how they are, may not do an activity at a spot, or null. `starting`: before the cast, when casting and moving count too. */
export function hinderedAt(g: Gatherer, spot: Spot, activity: Pick<Activity, "reach" | "peace" | "steps">, starting: boolean): ReasonKey | null {
  if (spot.map !== g.map || (spot.layerId !== null && spot.layerId !== g.layerId)) return REASONS.gone;
  if (Math.hypot(spot.x - g.x, spot.y - g.y) > activity.reach) return REASONS.far;
  if (g.dead) return REASONS.dead;
  if (g.stunned) return REASONS.stunned;
  if (starting && g.casting) return REASONS.casting;
  if (starting && g.moving && startsStill(activity)) return REASONS.moving;
  return g.inCombat && activity.peace ? REASONS.combat : null;
}

export class GatherService {
  private readonly claims: ClaimWindow;
  /** Nodes taken for the winner of their window, until the item is given. */
  private readonly won = new Map<number, GatherNode>();

  constructor(private readonly deps: ServiceDeps) {
    this.claims = new ClaimWindow({
      windowMs: deps.windowMs ?? CLAIM_WINDOW_MS,
      r: deps.r,
      later: deps.later,
      eligible: (nodeId, who) => this.eligible(nodeId, who),
      award: (nodeId) => {
        const node = this.deps.spawner.take(nodeId, (this.deps.now ?? Date.now)());
        if (!node) return false;
        this.won.set(nodeId, node);
        return true;
      },
    });
  }

  /** The checks that need no await: why `g` may not gather `node`, or null. `starting`: before the cast, when casting and moving count too. */
  rule(g: Gatherer | null, node: GatherNode | undefined, starting: boolean): ReasonKey | null {
    if (!g || !node || node.map !== g.map || node.layerId !== g.layerId) return REASONS.gone;
    const activity = this.deps.playOf(node.areaId)?.activity;
    if (!activity) return REASONS.failed;
    return hinderedAt(g, node, activity, starting);
  }

  /** For the moment a claim window closes: the synchronous checks only (the bag check is awaited, and runs again after). */
  private eligible(nodeId: number, who: string): boolean {
    return this.rule(this.deps.gatherer(who), this.deps.spawner.get(nodeId), false) === null;
  }

  /** Why `g` may not gather `gives` from `node`, or null when they may. */
  private async refusal(g: Gatherer | null, node: GatherNode | undefined, gives: readonly Given[], starting: boolean): Promise<ReasonKey | null> {
    return this.rule(g, node, starting) ?? ((await this.deps.hasRoomFor(g!.username, gives)) ? null : REASONS.full);
  }

  /** Whether a player may start gathering `gives` from a node: the node when they may. */
  async start(playerId: string, nodeId: unknown, gives: readonly Given[]): Promise<{ ok: true; node: GatherNode } | Refusal> {
    const node = this.deps.spawner.get(Number(nodeId));
    const why = await this.refusal(this.deps.gatherer(playerId), node, gives, true);
    return why || !node ? { ok: false, reason: why ?? REASONS.gone } : { ok: true, node };
  }

  /**
   * The cast ended: checks again, claims the node, and has `give` write `gives` for whoever wins it (false, or a throw:
   * nothing was written, and the node stays). What the node's rule set cannot give is not given, whoever asks.
   */
  async finish(playerId: string, nodeId: number, gives: readonly Given[], give: (winner: Gatherer) => Promise<boolean>): Promise<{ ok: true; node: GatherNode } | Refusal> {
    const g = this.deps.gatherer(playerId);
    if (!g) return { ok: false, reason: REASONS.lost };
    const standing = this.deps.spawner.get(nodeId);
    const why = await this.refusal(g, standing, gives, false);
    // gone during the cast: someone else's window took it
    if (why) return { ok: false, reason: why === REASONS.gone ? REASONS.lost : why };
    const play = this.deps.playOf(standing!.areaId);
    if (!play || !couldGive(play.rule, gives)) {
      log.warn(`[Gathering] ${g.username} was to get ${said(gives)} from node ${nodeId} of area ${standing!.areaId}, which cannot give it: not gathered`);
      return { ok: false, reason: REASONS.failed };
    }
    const handed = async (winner: Gatherer): Promise<boolean> => {
      try {
        return await give(winner);
      } catch (error) {
        log.error(`[Gathering] ${said(gives)} could not be given to ${winner.username}: ${error}`);
        return false;
      }
    };
    // one that stays is there for everyone who finishes: nothing to draw for
    if (this.deps.spawner.area(standing!.areaId)?.stays) return (await handed(g)) ? { ok: true, node: standing! } : { ok: false, reason: REASONS.failed };
    if (!(await this.claims.claim(nodeId, playerId))) {
      // dropped from the draw because of their own state (left range, died, stunned): say so; otherwise someone else won
      const own = this.rule(this.deps.gatherer(playerId), this.deps.spawner.get(nodeId), false);
      return { ok: false, reason: own && own !== REASONS.gone ? own : REASONS.lost };
    }

    const node = this.won.get(nodeId)!;
    this.won.delete(nodeId);
    // the window closed after the checks: the winner may have died, entered combat or left in between
    const winner = this.deps.gatherer(playerId);
    const late = await this.refusal(winner, node, gives, false);
    if (!winner || late) {
      this.deps.spawner.restore(node);
      const reason = late ?? REASONS.lost;
      return { ok: false, reason: reason === REASONS.gone ? REASONS.lost : reason };
    }
    if (!(await handed(winner))) {
      this.deps.spawner.restore(node);
      return { ok: false, reason: REASONS.failed };
    }
    this.deps.spawner.settle(node.id);
    return { ok: true, node };
  }
}
