import type { NavGrid, Point } from "../creatures/navgrid";

export type { Rng } from "../creatures/constants";
export type { Point };

/** One row of gathering_areas: a circle on a map where nodes of one item spawn. With no radius it is an object: one node, exactly at its centre. */
export interface GatherArea {
  id: number;
  map: string;
  /** Centre, px. */
  x: number;
  y: number;
  /** px. */
  radius: number;
  /** How big a node is drawn: its picture's longest side, px. */
  size: number;
  /** The item its nodes are shown as, by its name in the items table. */
  item: string;
  /** What they ask for and give (activities/rulesets.ts). */
  rule_id: number;
  /** Nodes kept standing on each layer of the map. */
  max_nodes: number;
  respawn_min_s: number;
  respawn_max_s: number;
  enabled: boolean;
  /** What stands there stays once it was used: for everyone, with nothing to wait for. */
  stays: boolean;
}

/** A node standing in the world, on one layer of its area's map. */
export interface GatherNode {
  id: number;
  areaId: number;
  map: string;
  layerId: string;
  x: number;
  y: number;
  item: string;
  /** The tile it stands on, "tx,ty", or the spot of an object: no two nodes of a layer share one. */
  tile: string;
}

/** What a client is sent of a node. */
export interface GatherNodeSnapshot {
  id: number;
  x: number;
  y: number;
  item: string;
  icon: string | null;
  /** px: the longest side of the drawn picture. */
  size: number;
  /** px from which a player can gather it. */
  reach: number;
}

/** What placement needs of a map's nav grid (creatures/navgrid). */
export type GatherGrid = Pick<NavGrid, "isWalkable" | "tileOf" | "anchorOfTile">;
