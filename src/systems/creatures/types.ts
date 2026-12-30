import type { Side } from "../battlegrounds/types";
import type { BodyState, BodyUse } from "../activities/bodies";
import type { AbilityState } from "./abilities";
import type { DungeonMode, GearReset } from "../dungeons/modes";
import type { AuraPayload, CreatureAuras } from "./auras";
import type { ThreatTable } from "./threat";

export type CreatureStance = "aggressive" | "neutral" | "passive";
export type CreatureRank = "normal" | "elite" | "rare" | "rare_elite" | "boss";
export type CreatureMovementType = "idle" | "wander" | "patrol";
export type LayerPolicy = "per_layer" | "shared";
export type CreatureSpriteType = "animated" | "static" | "none";

export const AIState = {
  IDLE: "idle",
  WANDER: "wander",
  PATROL: "patrol",
  COMBAT: "combat",
  FLEEING: "fleeing",
  EVADING: "evading",
  DEAD: "dead",
} as const;
export type AIState = (typeof AIState)[keyof typeof AIState];

export interface CreatureTemplate {
  id: number;
  name: string;
  subname: string | null;
  level_min: number;
  level_max: number;
  rank: CreatureRank;
  creature_type: string;
  stance: CreatureStance;
  health_base: number;
  health_per_level: number;
  armor: number;
  resist: Record<string, number>;
  damage_min: number;
  damage_max: number;
  attack_speed_ms: number;
  ranged: boolean;
  move_speed_walk: number;
  move_speed_run: number;
  /** Off keeps it on its spot in and out of combat (training dummies). */
  can_move: boolean;
  aggro_radius_override: number | null;
  assist_radius: number;
  call_for_help_radius: number;
  flee_at_hp_pct: number;
  flee_duration_ms: number;
  leash_override: number | null;
  regen_ooc: boolean;
  xp_mult: number;
  loot_table_id: number | null;
  /** What it drops instead in the harder dungeon modes; null: what the mode below drops. */
  heroic_loot_table_id: number | null;
  mythic_loot_table_id: number | null;
  gold_min: number;
  gold_max: number;
  sprite_type: CreatureSpriteType;
  sprite: string | null;
  sprite_head: string | null;
  /** Equipment layers, same slots as players/NPCs (animated sprites only). */
  sprite_helmet: string | null;
  sprite_shoulderguards: string | null;
  sprite_neck: string | null;
  sprite_hands: string | null;
  sprite_chest: string | null;
  sprite_feet: string | null;
  sprite_legs: string | null;
  sprite_weapon: string | null;
  sprite_off_hand_weapon: string | null;
  sprite_belt: string | null;
  sprite_cape: string | null;
  sprite_wristguards: string | null;
  scale: number;
  flags: number;
}

export interface CreatureAbility {
  id: number;
  template_id: number;
  spell_id: number;
  /** The dungeon mode from which on it is used; "normal" everywhere. */
  min_mode: DungeonMode;
  trigger: string;
  trigger_value: number;
  initial_cd_min_ms: number;
  initial_cd_max_ms: number;
  cooldown_min_ms: number;
  cooldown_max_ms: number;
  chance_pct: number;
  target_mode: string;
  max_range: number;
  interruptible: boolean;
  priority: number;
  /** How hard this creature's use of the spell is, in percent of what the spell deals (or heals) by itself. */
  damage_pct: number;
  /** The shape of the ground it marks and hits (areas.ts), or "" to hit its target directly. */
  area_shape: AreaShape | "";
  /** Yards: the radius of the area, or the length of a cone or a line. */
  area_size: number;
  /** Yards that are safe in the middle of a ring, or a line's width; degrees for a cone. */
  area_width: number;
  /** How many players it marks, when its target mode picks players at random. */
  area_count: number;
  /** The mark stays on its player until it lands. */
  area_follows: boolean;
  /** What a hit takes, in percent of the player's maximum health. 0 uses the spell's own damage. */
  area_health_pct: number;
  /** How long the ground goes on burning after it landed. 0 for not at all. */
  area_lasts_ms: number;
  area_tick_ms: number;
  /** What each tick of the burning ground takes, in percent of the player's maximum health. */
  area_tick_pct: number;
  /** Shown to the players near while it is cast. */
  warning: string;
  /** A phase of the fight, in percent of the creature's health: it is used at or below `health_from` and above `health_to`. 100 and 0 are the whole fight. */
  health_from: number;
  health_to: number;
  /** The creatures it calls into the fight, and how many. They leave with the one who called them, and nobody gets anything for them. */
  summon_template_id: number | null;
  summon_count: number;
  /** The health they come with, in percent of what such a creature has. */
  summon_health_pct?: number;
  /** From its use to the end of the fight the creature deals this much of its damage, in percent. 100 changes nothing. */
  rage_pct: number;
}

export type AreaShape = "circle" | "ring" | "cone" | "line" | "sight" | "share";
/** Sizes in px; a cone's width in degrees. */
export interface AbilityArea { shape: AreaShape; size: number; width: number }
/** Where an area lies: its middle, or the creature for a cone or a line, which point along `angle` (radians). `follows` names the player it stays on. */
export interface AreaMark { x: number; y: number; angle: number; follows: string | null }
/** Ground that goes on burning after an ability landed. */
export interface BurningGround extends AreaMark {
  id: number; area: AbilityArea; abilityId: number; spellName: string; tickPct: number; tickMs: number; nextTickAt: number; endsAt: number;
}
/** An area as clients are told of it. */
export interface ShownArea extends AreaMark, AbilityArea {}

export interface CreatureSpawn {
  id: number;
  template_id: number;
  map: string;
  x: number;
  y: number;
  direction: string;
  layer_policy: LayerPolicy;
  respawn_min_s: number;
  respawn_max_s: number;
  wander_radius: number;
  movement_type: CreatureMovementType;
  patrol_path_id: number | null;
  link_group_id: number | null;
  pool_id: number | null;
  /** Set on a pool's extra slot only (never stored): the real spawn point it copies. */
  pool_copy_of?: number;
  /** Set on a pool's extra slot only: which copy of its spawn point it is, from 1. */
  pool_copy_index?: number;
}

export interface CreaturePatrolPoint {
  x: number;
  y: number;
  wait_ms: number;
}

/** "continuous" walks through points without stopping; "pause" stops pause_ms at each one. */
export type CreaturePatrolPauseMode = "continuous" | "pause";

export interface CreaturePatrolPath {
  id: number;
  map: string;
  loop: boolean;
  pause_mode: CreaturePatrolPauseMode;
  pause_ms: number;
  /** Extra stop at the first and last point; 0 for none. */
  end_pause_ms: number;
  points: CreaturePatrolPoint[];
}

export interface CreatureLinkGroup {
  id: number;
  name: string;
}

export interface CreatureSpawnPool {
  id: number;
  max_active: number;
  rare_chance_pct: number;
  rare_template_id: number | null;
  /** How far apart (yards) the pool's extra creatures stand around its spawn points. */
  spacing: number;
}

/** Live, server-owned creature. Clients only ever see CreatureSnapshot. */
export interface CreatureInstance {
  id: number;
  templateId: number;
  spawnId: number;
  /** A dungeon copy's creature: the template map's spawn it was made from. It holds no slot there (spawnId 0), but wanders or patrols as that spawn says. */
  copySpawnId?: number;
  poolId: number | null;
  map: string;
  /** Layer this copy lives on; null for shared (visible from every layer). */
  layerId: string | null;
  x: number;
  y: number;
  dir: string;
  homeX: number;
  homeY: number;
  level: number;
  health: number;
  maxHealth: number;
  /** What its most health is multiplied by now. */
  healthFactor?: number;
  state: AIState;
  spawnedAt: number;
  move: CreatureMoveState | null;
  /** Earliest time the idle behaviour may pick a new destination. */
  waitUntil: number;
  patrolIndex: number;
  patrolForward: boolean;
  /** Last position/direction pushed to clients. */
  sentX: number;
  sentY: number;
  sentDir: string;
  sentMoving: boolean;
  combat: CreatureCombatState;
  /** Template or spawn changed in the editor; respawn once out of combat. */
  pendingRefresh?: boolean;
  auras: CreatureAuras;
  casting: CreatureCast | null;
  /** Ground its abilities left burning (areas.ts), while it fights. */
  burning?: BurningGround[];
  /** ability id -> scheduling state */
  abilityStates: Map<number, AbilityState>;
  /** Cluster mode: a read-only mirror of a creature another node owns (never ticked, written or targeted here). */
  remote?: boolean;
  /** A mirror's auras as its owner shows them, with absolute expiries (AuraState); decorate turns them into remainingMs. */
  mirrorAuras?: unknown[];
  /** A mirror's corpse: who may loot it on its owner (lowercase usernames), from its shown state. */
  mirrorLooters?: string[];
  /** A mirror's corpse: what its owner knows of it for what is done on dead creatures. */
  mirrorBody?: BodyState | null;
  /** A handoff of this creature to another node is in progress (cluster/creaturehandoff.ts): no second one starts. */
  handoff?: boolean;
  /** A dungeon copy's scaling of what this creature's swings deal, and its spells when `spellMult` is absent; 1 when absent. */
  damageMult?: number;
  /** A harder dungeon mode's own scaling: of spells, of the share of health marked attacks take, and of the waits between abilities. */
  spellMult?: number;
  mechanicMult?: number;
  cooldownMult?: number;
  /** The same for the money of a boss. */
  moneyMult?: number;
  /** The mode of the dungeon copy it is in; normal when absent. */
  mode?: DungeonMode;
  /** How often one character gets gear from it. */
  gearReset?: GearReset;
  /** From an ability's use to the end of the fight: what all it deals is multiplied by. */
  rage?: number;
  /** The creature that called it into its fight. */
  calledBy?: number;
  /** The side of a battleground it fights for: that side's players are no foes to it, and nobody gets anything for it. */
  side?: Side;
  /** The player it fights for (minions.ts): it is no spawned creature, and nobody gets anything for it. */
  owner?: string;
  minion?: MinionState;
}

/** What a player's minion is made to do. */
export interface MinionState {
  /** The first rank of the spell that called it: its hits are shown as that. */
  spell: string;
  icon: string | null;
  /** The spell of its owner's that its hits are a share of. */
  cast: string;
  share: number;
  /** What its owner's talents made of it when it was called. */
  strength: number;
  until: number;
  /** What it hits attacks it. */
  draws: boolean;
  stays: boolean;
  /** Creatures in a fight this near (px) attack it, and it does not attack. 0: it fights. */
  lures: number;
  /** Only those that attack its owner are drawn. */
  luresOwn: boolean;
  luresAt: number;
  /** It is the body its owner left: they take what is done to it, and are back in it at its end. */
  body: boolean;
  /** How far it hits (px), for one that does from afar; 0 for one that has to be beside its target. */
  reach: number;
  /** Which place around its owner is its own. */
  slot: number;
  /** An image of its owner: their sprites. */
  look: unknown;
  /** It hits a target harder for a while. */
  order: { target: string; percent: number; until: number } | null;
  nextAttackAt: number;
  repathAt: number;
  /** Whether players may be fought where it and its owner stand, and when that was last asked. */
  open: boolean;
  openAt: number;
  /** How large it is next to its creature's own size, when that is not 1. */
  grown?: number;
  /** It leads the others for a time: those within `radius` px deal `value` percent more, and it is drawn `size` times as large. */
  leads?: { value: number; radius: number; size: number; until: number };
  /** Its owner sits on it: it is where they are. `by`: the spell that did it. */
  ridden?: { by: string; until: number };
}

export interface CreatureCast {
  abilityId: number;
  spellId: number;
  spellName: string;
  target: { kind: "player" | "creature"; id: string };
  startedAt: number;
  endsAt: number;
  interruptible: boolean;
  /** Shown to the players near, for an ability without an area. */
  warning?: string;
  /** The ground it marks, for an ability with an area. */
  area?: { area: AbilityArea; marks: AreaMark[]; warning: string };
}

export interface CreatureCombatState {
  threat: ThreatTable;
  /** Where combat started; leash distance is measured from here. */
  startX: number;
  startY: number;
  /** Which way it faced when combat started: a patrolling creature faces that way again once it has reset. */
  startDir: string;
  startedAt: number;
  fleeUntil: number;
  fleeFromId: string | null;
  /** A spell makes it run until then. */
  scaredUntil?: number;
  fledThisCombat: boolean;
  evadeStartedAt: number;
  nextAggroScanAt: number;
  nextCombatPulseAt: number;
  lastRepathAt: number;
  pathTargetX: number;
  pathTargetY: number;
  /** Where its victim stood last tick, and when that one last moved. */
  seenVictimId: string | null;
  seenVictimX: number;
  seenVictimY: number;
  victimMovedAt: number;
  /** When it last took a step of its chase. */
  steppedAt: number;
  corpseUntil: number;
  /** First player to act against the creature; owns XP, loot and quest credit. */
  tapper: { playerId: string; username: string } | null;
}

export interface CreatureMoveState {
  path: Array<{ x: number; y: number }>;
  index: number;
  /** Pixels per second. */
  speed: number;
  stuckTicks: number;
}

export interface CreatureSnapshot {
  id: number;
  /** The side of a battleground it fights for. */
  side?: Side;
  templateId: number;
  name: string;
  subname: string | null;
  level: number;
  rank: CreatureRank;
  stance: CreatureStance;
  creatureType: string;
  health: number;
  maxHealth: number;
  x: number;
  y: number;
  dir: string;
  moving: boolean;
  state: AIState;
  /** Player id the creature is attacking, when in combat. */
  victimId: string | null;
  /** Tap state from the receiving player's point of view. */
  tap: "none" | "mine" | "other";
  /** Whether the receiving player may loot this corpse. */
  lootable: boolean;
  /** The name of the player whose minion it is. */
  owner?: string;
  /** What the receiving player can do on this body. Absent for nothing. */
  uses?: BodyUse[];
  casting: { spell: string; durationMs: number; remainingMs: number; targetId: string; areas?: ShownArea[]; warning?: string } | null;
  auras: AuraPayload[];
  spriteType: CreatureSpriteType;
  sprite: string | null;
  /** Resolved sprite sheet URLs (same shape as NPC sprite layers). */
  spriteLayers: unknown;
  scale: number;
}

/** [id, x, y, dir, moving] */
export type CreatureMoveEntry = [number, number, number, string, 0 | 1];
