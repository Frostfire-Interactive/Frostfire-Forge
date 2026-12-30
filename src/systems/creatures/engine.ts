import { abilitiesIn, markUsed, readyAbilities, resetAbilityStates, type AbilityTrigger } from "./abilities";
import { areaOf, inArea, isAimed } from "./areas";
import { canProximityAggro, MAX_AGGRO_RADIUS_YD } from "./aggro";
import {
  applyCastLockout,
  applyDot,
  applyModifier,
  applySlow,
  applyStun,
  applyVisual,
  auraFactor,
  clearAuras,
  collectDotTicks,
  copyDot,
  DEFAULT_LOCKOUT_MS,
  dispel,
  extendAuras,
  holdDots,
  hasAuras,
  isCastLockedOut,
  isRooted,
  isStunned,
  showTie,
  slowMultiplier,
  takeDots,
  type CreatureDot,
} from "./auras";
import { hasFlag, modifierHarms, momentOf } from "../modifierstats";
import { tickCreature } from "./ai";
import {
  CreatureFlags,
  corpseEmptyMs,
  chaseSpeedOf,
  speedPxPerSec,
  TICK_MS,
  YARD_PX,
  yards,
  type Rng,
} from "./constants";
import { playerArmorReduction, spellMissChance, type MeleeOutcome } from "./combat";
import { scaleSpellDamage } from "./copyspawn";
import { advance, directionFor, setDestination, stop } from "./movement";
import type { NavGrid, Point } from "./navgrid";
import { CreatureRegistry } from "./registry";
import { PROXIMITY_THREAT } from "./threat";
import { projectileTravelMs } from "./projectile";
import { withPeriodicBonus } from "../spellmath";
import { setting } from "../gamesettings/store";
import { isCopyKey } from "../dungeons/copykey";
import { friendlyCreature } from "../battlegrounds/sides";
import type { Side } from "../battlegrounds/types";
import { noteDuelAttack } from "../duels";
import {
  AIState,
  type AbilityArea,
  type AreaMark,
  type BurningGround,
  type CreatureAbility,
  type CreatureCast,
  type CreatureInstance,
  type CreaturePatrolPath,
  type CreatureSpawn,
  type CreatureTemplate,
} from "./types";

export const DEFAULT_LEASH_YD = 60;
export const MELEE_RANGE_YD = 5;
export const RANGED_ATTACK_YD = 30;
/** A threat-table unit the creature cannot reach for this long is dropped. */
export const UNREACHABLE_DROP_MS = 5000;
/** Evading creatures that still haven't reached home after this long are snapped back. */
export const EVADE_TIMEOUT_MS = 10000;
const REPATH_MS = 300;
const COMBAT_PATH_MAX_NODES = 4000;
/** Within this many px of its victim, with nothing in the way, a creature runs straight at it: a planned path ends where the victim was, out of melee reach of one who keeps running. */
const STRAIGHT_CHASE_PX = 320;
/** In a dungeon the whole map is searched for a way to the victim; one that finds none is not tried again for this long. */
const HELD_REPATH_FAILED_MS = 2000;
/** How long a creature tries again for a held player it could not reach, before it turns back to one it can. */
const HELD_RETRY_MS = 500;
/** A held chase plans anew once the victim has moved this share of the distance to it: far away, an old path still leads there. */
const HELD_REPATH_SHARE = 1 / 8;
/** A victim that moved within this long counts as running, and a chaser that stepped within it as still running: neither stops for a tick between two steps. */
const RUNNING_MS = 250;
/** Where a creature stands to fight, as a share of its melee reach: inside it, so a victim who steps away is still hit. */
const STAND_SHARE = 0.75;
/** A creature that shoots runs on to this share of its range once it chases, so it does not stop at the very edge of it. */
const RANGED_CLOSE_SHARE = 0.7;
/** Two creatures closer than this share of the spacing setting stand on one another. */
const CROWDED_SHARE = 0.6;
/** One running closer to another than this share of the spacing setting steps aside from it, by at most this many px a tick. */
const PART_SHARE = 0.8;
const PART_PX = 8;
const AGGRO_SCAN_MS = 200;
const COMBAT_PULSE_MS = 500;
/** Out-of-combat regeneration, fraction of max health per second. */
const OOC_REGEN_PER_SEC = 0.04;
const FLEE_DISTANCE_YD = 12;
const LOW_HP_FLEE_SPEED_MULT = 0.66;
const PASSIVE_FLEE_MS = 4000;

export type CombatTextKind = MeleeOutcome | "evade" | "immune" | "spell" | "resist" | "heal" | "interrupted";
/** Every combat text kind (a peer's forwarded hit names one of these, or none). */
export const COMBAT_TEXT_KINDS: ReadonlySet<string> = new Set<CombatTextKind>(["miss", "dodge", "parry", "glancing", "crit", "crush", "hit", "evade", "immune", "spell", "resist", "heal", "interrupted"]);
export type CastResult = "success" | "interrupted" | "failed";
export type CastTarget = CreatureCast["target"];
/** Spell crit chance and multiplier for creature casts. */
const CREATURE_SPELL_CRIT_PCT = 5;
const SPELL_CRIT_MULTIPLIER = 1.5;
/** The most of a hit armor takes away, in percent. */
const MOST_ARMOR = 75;
/** What a reduced chance to hit adds to a creature's misses, in percent. */
export const missesMore = (creature: CreatureInstance, now: number): number => Math.max(0, 100 * (1 - auraFactor(creature.auras, "hit_chance", now)));
/** An ability's strength as a factor of its spell's own; one without a strength uses the spell as it is. */
const powerOf = (ability: CreatureAbility | undefined): number => Math.max(0, Number(ability?.damage_pct ?? 100) || 0) / 100;
/** Effects of a spell that make it one that harms (spelleffects.ts knows them for players). */
const HARMING: ReadonlySet<string> = new Set(["damage_over_time", "stun", "slow", "interrupt", "taunt", "push", "link", "debt", "carrier", "hasten_dots", "dispel", "command_minions", "strikes_with", "later", "flee", "keeps_dots", "bottles_dots", "minions_leap"]);
/** A push is walked in steps this long, and a pull ends this far from who pulls. */
const PUSH_STEP_PX = 8;
const PULL_STOP_PX = 40;
/** What a creature's damage is multiplied by: its dungeon's difficulty, and what runs on it. */
export const damageFactor = (creature: CreatureInstance, now: number = Date.now()): number => (creature.damageMult ?? 1) * (creature.rage ?? 1) * auraFactor(creature.auras, "damage_dealt", now);
/** The same for its spells, which a harder dungeon mode scales on their own. */
export const spellFactor = (creature: CreatureInstance, now: number = Date.now()): number => (creature.spellMult ?? creature.damageMult ?? 1) * (creature.rage ?? 1) * auraFactor(creature.auras, "damage_dealt", now);
/** The same for the share of a player's health its marked attacks take. */
export const markFactor = (creature: CreatureInstance): number => (creature.mechanicMult ?? 1) * (creature.rage ?? 1);
/** How far from the one who calls them the creatures it calls stand up (px), and the most it has in the fight at once. */
const CALLED_PX = 70, MAX_CALLED_ALIVE = 40;
/** How long the sign of a rage stays on a creature: longer than any fight, and its end takes it away. */
const RAGE_SIGN_MS = 24 * 3_600_000;
/** A finishing cast still lands if the target drifted up to this much past range. */
const CAST_RANGE_TOLERANCE = 1.25;

export interface PlayerUnit {
  id: string;
  username: string;
  map: string;
  layerId: string | null;
  x: number;
  y: number;
  dir: string;
  level: number;
  alive: boolean;
  gmHidden: boolean;
  stealthed: boolean;
  casting: boolean;
  dodgePct: number;
  critPct: number;
  critDamagePct: number;
  statDamage: number;
  armorPct: number;
  maxHealth: number;
}

export interface CombatText {
  creatureId: number;
  /** Who took the hit: a player id, or `creature:<id>`. */
  targetId: string;
  sourceId: string;
  kind: CombatTextKind;
  amount: number;
}

export interface ForwardedHit {
  attackerId: string;
  amount: number;
  threatMultiplier: number;
  textKind: CombatTextKind | null;
  /** A spell whose effects land after the damage. */
  spell?: SpellData;
  /** The caster's damage stat, for the spell's periodic ticks. */
  casterStat?: number;
}

export interface CombatWorld {
  rng: Rng;
  template(id: number): CreatureTemplate | undefined;
  spawn(id: number): CreatureSpawn | undefined;
  patrol(spawn: CreatureSpawn | undefined): CreaturePatrolPath | undefined;
  grid(map: string): NavGrid | undefined;
  getPlayer(id: string): PlayerUnit | null;
  playersNear(map: string, x: number, y: number, radiusPx: number): PlayerUnit[];
  /** Apply final damage to a player (barriers, death handling, stat broadcast). */
  damagePlayer(creature: CreatureInstance, playerId: string, amount: number, outcome: MeleeOutcome): void;
  /** The creature's melee dazed the player. The creature is named so a player's node can check who dazed them. */
  dazePlayer(playerId: string, creature: CreatureInstance): void;
  markPlayerInCombat(playerId: string): void;
  onHealthChanged(creature: CreatureInstance): void;
  onStateChanged(creature: CreatureInstance): void;
  onCombatText(text: CombatText): void;
  onDied(creature: CreatureInstance, killerId: string | null): void;
  /** Tapper set (first hostile action) or cleared (evade). */
  onTapChanged(creature: CreatureInstance): void;
  spell(id: number): SpellData | undefined;
  abilities(templateId: number): CreatureAbility[];
  /** Run engine spell effects (DoT, stun, slow...) from a creature on a player. */
  applySpellEffectsToPlayer(creature: CreatureInstance, playerId: string, spell: SpellData): void;
  /** Whether something keeps it from targeting a player it could reach. */
  canTarget?(creature: CreatureInstance, player: PlayerUnit): boolean;
  /** Whether a player refuses the harmful spell that comes at them now, which uses that up. */
  refusesSpell?(playerId: string): boolean;
  /** Whether ground that burns does nothing to a player. */
  offGround?(playerId: string): boolean;
  /** A player's spell interrupted its cast. */
  onInterrupted?(creature: CreatureInstance, sourceId: string, spellName: string): void;
  /** It begins to cast, or casts at once. */
  onCasts?(creature: CreatureInstance): void;
  onCastStart(creature: CreatureInstance): void;
  /** Run a callback after a delay (projectile flight). Without it, spells land instantly. */
  later?(ms: number, fn: () => void): void;
  /** A spell left the creature: clients draw the projectile/particles. */
  onSpellLaunch?(creature: CreatureInstance, spell: SpellData, target: CastTarget): void;
  onCastEnd(creature: CreatureInstance, spellName: string, result: CastResult): void;
  /** Ground that burns, told again at each of its ticks; `over` when it is gone. */
  onBurningGround?(creature: CreatureInstance, ground: BurningGround, over: boolean): void;
  onAurasChanged(creature: CreatureInstance): void;
  /** What a player's damage over time is multiplied by on this creature now, and that a tick of it landed. */
  periodicFactor?(creature: CreatureInstance, casterId: string): number;
  onPeriodic?(creature: CreatureInstance, casterId: string, dealt: number, spellName: string): void;
  /** A player's damage over time ran its whole time on it. */
  onDotExpired?(creature: CreatureInstance, casterId: string, spellName: string): void;
  /** Damage a player did to the creature. `passed`: a part of other damage, passed on (a link, a debt). */
  onDealt?(creature: CreatureInstance, attackerId: string, dealt: number, passed: boolean): void;
  /** What the threat of a player's damage is multiplied by. */
  threatFactor?(attackerId: string): number;
  /** How many times as fast a player's damage over time ticks on it now. */
  dotPace?(creature: CreatureInstance, casterId: string): number;
  /** It is dying with damage over time on it that pays its casters. */
  onPayingDeath?(creature: CreatureInstance, dots: readonly CreatureDot[]): void;
  /** It is dying with damage over time on it. */
  onDottedDeath?(creature: CreatureInstance, dots: readonly CreatureDot[]): void;
  /** The body a player left is hurt. */
  onBodyHurt?(creature: CreatureInstance, attackerId: string, amount: number): void;
  /** A player's minion has no health left. */
  onMinionDown?(creature: CreatureInstance): void;
  /** Nothing holds the creature any more: it died, or ran home. */
  onLetGo?(creature: CreatureInstance): void;
  /** Puts creatures of a template into the world beside one that calls them, as strong as others of their place. */
  callIn?(creature: CreatureInstance, templateId: number, spots: Array<{ x: number; y: number }>, health: number): CreatureInstance[];
  /** Takes creatures that were called out of the world. */
  sendOff?(ids: number[]): void;
  /** Other live creatures in this creature's link group (same layer). */
  linkedCreatures(creature: CreatureInstance): CreatureInstance[];
  /** Send a hit on a mirror to its owner. Without it (one node), a hit on a mirror is dropped. */
  forwardHit?(creature: CreatureInstance, hit: ForwardedHit): void;
}

export const creatureUnitId = (id: number) => `creature:${id}`;

const dist = (ax: number, ay: number, bx: number, by: number) => Math.hypot(ax - bx, ay - by);

export function meleeRangePx(template: CreatureTemplate): number {
  return yards(MELEE_RANGE_YD) * Math.max(1, template.scale);
}

/** Nothing a player laid down lasts longer than this. */
const LEFT_BEHIND_MS = 30 * 60_000;
/** How far off a creature minds the shared blow of another in its fight, in yards. */
const SHARED_BLOW_YARDS = 80;

export function leashRangePx(template: CreatureTemplate): number {
  return yards(template.leash_override ?? DEFAULT_LEASH_YD);
}

/** Whether the creature keeps every player it fights, however far or out of reach: in a dungeon, unless staff turned it off. */
export const holdsAggro = (creature: { map: string; side?: Side }): boolean =>
  creature.side === undefined && isCopyKey(creature.map) && Number(setting("dungeonAggroHolds")) > 0;

/** Whether the creature may run from a fight now: it can move and flee, and its health is at or below its flee threshold (0 never flees). */
export function lowEnoughToFlee(creature: CreatureInstance, template: CreatureTemplate): boolean {
  if (template.flee_at_hp_pct <= 0 || !template.can_move) return false;
  if ((template.flags & CreatureFlags.NEVER_FLEE) !== 0) return false;
  return (creature.health / creature.maxHealth) * 100 <= template.flee_at_hp_pct;
}

const sameLayer = (c: CreatureInstance, p: PlayerUnit) => c.layerId === null || c.layerId === p.layerId;

/** Engine-facing creature combat: threat, aggro, melee both ways, leash/evade, flee, death. */
export class CreatureCombatSystem {
  /** player id -> creatures whose threat table contains them */
  private unitIndex = new Map<string, Set<number>>();
  /** creatures currently in combat, evading or fleeing (ticked even when unobserved) */
  private active = new Set<number>();

  constructor(private readonly registry: CreatureRegistry, private readonly world: CombatWorld) {}

  activeIds(): IterableIterator<number> {
    return this.active.keys();
  }

  isInCombatWith(playerId: string): boolean {
    return (this.unitIndex.get(playerId)?.size ?? 0) > 0;
  }

  creaturesEngagedWith(playerId: string): ReadonlySet<number> {
    return this.unitIndex.get(playerId) ?? new Set();
  }

  emitCombatText(text: CombatText): void {
    // A mirror's text is shown by its owner, which relays it to the viewers here.
    if (this.registry.get(text.creatureId)?.remote) return;
    this.world.onCombatText(text);
  }

  // ---------------------------------------------------------------- ticking

  tick(creature: CreatureInstance, now: number, dtMs: number = TICK_MS): void {
    if (creature.remote) return;
    // A stop or a turn without a step is a change the mirrors show too (position changes report through the registry).
    const wasMoving = !!creature.move;
    const wasDir = creature.dir;
    this.tickBody(creature, now, dtMs);
    if (!!creature.move !== wasMoving || creature.dir !== wasDir) this.registry.touch(creature);
  }

  private tickBody(creature: CreatureInstance, now: number, dtMs: number): void {
    const template = this.world.template(creature.templateId);
    if (!template) return;

    if (creature.state !== AIState.DEAD && creature.state !== AIState.EVADING) {
      this.tickAuras(creature, now);
      if ((creature.state as AIState) === AIState.DEAD) return;
    }
    if (creature.burning) this.tickBurning(creature, now);

    switch (creature.state) {
      case AIState.DEAD:
        return;
      case AIState.COMBAT:
        this.tickCombat(creature, template, now, dtMs);
        return;
      case AIState.EVADING:
        this.tickEvade(creature, template, now, dtMs);
        return;
      case AIState.FLEEING:
        this.tickFlee(creature, template, now, dtMs);
        return;
      default:
        this.tickOutOfCombat(creature, template, now, dtMs);
    }
  }

  private tickOutOfCombat(creature: CreatureInstance, template: CreatureTemplate, now: number, dtMs: number): void {
    if (template.regen_ooc && creature.health < creature.maxHealth) {
      const regen = Math.max(1, Math.round(creature.maxHealth * OOC_REGEN_PER_SEC * (dtMs / 1000)));
      creature.health = Math.min(creature.maxHealth, creature.health + regen);
      this.world.onHealthChanged(creature);
    }

    if (template.stance === "aggressive" && now >= creature.combat.nextAggroScanAt) {
      // Stagger scans across creatures so they don't all land on the same tick.
      creature.combat.nextAggroScanAt = now + AGGRO_SCAN_MS + (creature.id % 2) * TICK_MS;
      const target = this.findProximityTarget(creature, template);
      if (target) {
        this.addThreat(creature, target.id, PROXIMITY_THREAT, now);
        this.enterCombat(creature, now);
        return;
      }
    }

    if (isStunned(creature.auras, now)) {
      stop(creature);
      return;
    }
    this.tryOutOfCombatAbilities(creature, template, now);
    if (isRooted(creature.auras, now)) {
      stop(creature);
      return;
    }

    const spawn = this.world.spawn(creature.spawnId || creature.copySpawnId || 0);
    if (!template.can_move) {
      stop(creature);
      creature.state = AIState.IDLE;
      if (spawn) creature.dir = spawn.direction;
      return;
    }
    tickCreature(creature, {
      now,
      dtMs,
      grid: this.world.grid(creature.map),
      template,
      spawn,
      patrol: this.world.patrol(spawn),
      rng: this.world.rng,
      place: (c, x, y) => this.registry.move(c, x, y),
    });
  }

  /** Nearest player this aggressive creature would notice right now. */
  findProximityTarget(creature: CreatureInstance, template: CreatureTemplate): PlayerUnit | null {
    const grid = this.world.grid(creature.map);
    const candidates = this.world.playersNear(creature.map, creature.x, creature.y, yards(MAX_AGGRO_RADIUS_YD));
    let best: PlayerUnit | null = null;
    let bestDist = Infinity;
    const detects = (template.flags & CreatureFlags.DETECT_STEALTH) !== 0;
    for (const p of candidates) {
      if (!sameLayer(creature, p) || friendlyCreature(p.username, creature.side)) continue;
      const d = dist(creature.x, creature.y, p.x, p.y);
      if (d >= bestDist) continue;
      if (!canProximityAggro(creature.level, template.aggro_radius_override, detects, p, d / YARD_PX)) continue;
      if (grid && !grid.lineOfSight(creature, p)) continue;
      best = p;
      bestDist = d;
    }
    return best;
  }

  private tickCombat(creature: CreatureInstance, template: CreatureTemplate, now: number, dtMs: number): void {
    const combat = creature.combat;
    const threat = combat.threat;
    const holds = holdsAggro(creature);

    // Drop units that are gone, dead, hidden, or left the creature's map/layer.
    for (const unitId of [...threat.units()]) {
      const p = this.world.getPlayer(unitId);
      const entry = threat.get(unitId);
      const outOfReachMs = entry?.unreachableSince != null ? now - entry.unreachableSince : 0;
      const unreachable = !holds && outOfReachMs >= UNREACHABLE_DROP_MS;
      // One who is held is passed over for a while (below), then tried again.
      if (holds && entry && outOfReachMs >= UNREACHABLE_DROP_MS * 2) entry.unreachableSince = now - UNREACHABLE_DROP_MS + HELD_RETRY_MS;
      const hidden = !!p && (p.gmHidden || p.stealthed);
      if (!p || !p.alive || hidden || p.map !== creature.map || !sameLayer(creature, p) || unreachable) {
        this.removeThreat(creature, unitId);
      }
    }
    if (threat.isEmpty()) return this.evade(creature, now);

    if (!holds && (template.flags & CreatureFlags.NO_LEASH) === 0 && dist(creature.x, creature.y, combat.startX, combat.startY) > leashRangePx(template)) {
      return this.evade(creature, now);
    }

    if (now >= combat.nextCombatPulseAt) {
      combat.nextCombatPulseAt = now + COMBAT_PULSE_MS;
      for (const unitId of threat.units()) this.world.markPlayerInCombat(unitId);
    }

    if (isStunned(creature.auras, now)) {
      stop(creature);
      return;
    }

    if (creature.casting) {
      stop(creature);
      this.progressCast(creature, template, now);
      return;
    }

    if (this.shouldFleeLowHealth(creature, template)) {
      combat.fledThisCombat = true;
      return this.startFlee(creature, template, threat.victimId, now, template.flee_duration_ms, LOW_HP_FLEE_SPEED_MULT);
    }

    const melee = meleeRangePx(template);
    const previousVictim = threat.victimId;
    const inMelee = (id: string) => {
      const p = this.world.getPlayer(id);
      return !!p && dist(creature.x, creature.y, p.x, p.y) <= melee;
    };
    const inReach = (id: string) => {
      const since = threat.get(id)?.unreachableSince;
      return since == null || now - since < UNREACHABLE_DROP_MS;
    };
    // Holding aggro, it fights those it can reach first, and faces the others when there is no one else.
    const victimId = holds && [...threat.units()].some(inReach) ? threat.selectVictim(now, inMelee, inReach) : threat.selectVictim(now, inMelee);
    if (victimId !== previousVictim) this.world.onStateChanged(creature);
    const victim = victimId ? this.world.getPlayer(victimId) : null;
    if (!victim) return;

    const running = this.watchVictim(creature, victim, now);
    const struck = this.tryCombatAbilities(creature, template, victim, now);
    // A cast roots it; an instant does not cost it a step.
    if (struck && (creature.casting || (creature.state as AIState) !== AIState.COMBAT || !this.world.getPlayer(victim.id)?.alive)) return;

    const grid = this.world.grid(creature.map);
    const d = dist(creature.x, creature.y, victim.x, victim.y);
    const shootFrom = yards(RANGED_ATTACK_YD) * Math.max(0.1, auraFactor(creature.auras, "range", now)) * (creature.move ? RANGED_CLOSE_SHARE : 1);
    const rangedOk = template.ranged && d <= shootFrom && (!grid || grid.lineOfSight(creature, victim));
    const spot = template.ranged || !grid ? victim : this.spotAround(creature, victim, grid, melee * STAND_SHARE, running);
    const inPlace = !running && dist(creature.x, creature.y, spot.x, spot.y) <= 2;

    // One that shoots from where another already stands steps aside, once its victim is at rest.
    const aside = rangedOk && !running && grid && template.can_move ? this.roomBeside(creature, victim, grid) : null;
    if (aside) {
      threat.get(victim.id)!.unreachableSince = null;
      this.chase(creature, template, victim, aside, now, dtMs);
      return;
    }

    if (rangedOk || (d <= melee && (inPlace || template.ranged || !template.can_move || !grid))) {
      stop(creature);
      threat.get(victim.id)!.unreachableSince = null;
      creature.dir = directionFor(victim.x - creature.x, victim.y - creature.y, creature.dir);
      return;
    }

    if (!template.can_move) return this.holdPosition(creature, template, victim, now);
    this.chase(creature, template, victim, spot, now, dtMs);
    // It strikes as it arrives: by the next tick one who keeps running is out of reach again.
    if (!struck && creature.state === AIState.COMBAT && dist(creature.x, creature.y, victim.x, victim.y) <= melee) this.tryCombatAbilities(creature, template, victim, now);
  }

  /** Out of reach and unable to chase: it keeps facing the victim, and drops one who stays past its leash range. */
  private holdPosition(creature: CreatureInstance, template: CreatureTemplate, victim: PlayerUnit, now: number): void {
    stop(creature);
    creature.dir = directionFor(victim.x - creature.x, victim.y - creature.y, creature.dir);
    const entry = creature.combat.threat.get(victim.id)!;
    if (dist(creature.x, creature.y, victim.x, victim.y) <= leashRangePx(template)) entry.unreachableSince = null;
    else entry.unreachableSince ??= now;
    this.dropIfUnreachable(creature, victim.id, now);
  }

  /** Notes where the victim is; whether it is running, that is, moved a moment ago. */
  private watchVictim(creature: CreatureInstance, victim: PlayerUnit, now: number): boolean {
    const combat = creature.combat;
    if (combat.seenVictimId === victim.id && (combat.seenVictimX !== victim.x || combat.seenVictimY !== victim.y)) combat.victimMovedAt = now;
    else if (combat.seenVictimId !== victim.id) combat.victimMovedAt = 0;
    combat.seenVictimId = victim.id;
    combat.seenVictimX = victim.x;
    combat.seenVictimY = victim.y;
    return combat.victimMovedAt > 0 && now - combat.victimMovedAt < RUNNING_MS;
  }

  /** The other creatures fighting this one's victim that go before it: the lower ids, so each gives way to the same ones every tick. */
  private *aheadOf(creature: CreatureInstance, victimId: string): IterableIterator<CreatureInstance> {
    for (const id of this.unitIndex.get(victimId) ?? []) {
      if (id >= creature.id) continue;
      const other = this.registry.get(id);
      if (other && other.state === AIState.COMBAT && other.combat.threat.victimId === victimId && other.map === creature.map && other.layerId === creature.layerId) yield other;
    }
  }

  /** The place round its victim this creature fights from: on the side it comes from, or the nearest free one next to it. */
  private spotAround(creature: CreatureInstance, victim: PlayerUnit, grid: NavGrid, stand: number, running: boolean): Point {
    const away = dist(creature.x, creature.y, victim.x, victim.y);
    // It never backs off before one running at it, and is not on its heels sooner than it gets there.
    const radius = running ? Math.min(stand, Math.max(1, away)) : stand;
    const own = away < 1 ? creature.id : Math.atan2(creature.y - victim.y, creature.x - victim.x);
    const taken: number[] = [];
    const spacing = setting("creatureSpacing");
    if (spacing > 0) {
      for (const other of this.aheadOf(creature, victim.id)) {
        const d = dist(other.x, other.y, victim.x, victim.y);
        if (d >= 1 && d <= stand + spacing * 2) taken.push(Math.atan2(other.y - victim.y, other.x - victim.x));
      }
    }
    const gap = taken.length ? Math.min((Math.PI * 2) / (taken.length + 1), 2 * Math.asin(Math.min(1, spacing / (2 * stand)))) : 0;
    const apart = (a: number, b: number) => Math.abs(Math.atan2(Math.sin(a - b), Math.cos(a - b)));
    const at = (angle: number): Point => ({ x: victim.x + Math.cos(angle) * radius, y: victim.y + Math.sin(angle) * radius });
    let open: Point | null = null;
    const turn = Math.PI / 12;
    for (let i = 0; i <= 24; i++) {
      const angle = own + (i % 2 ? 1 : -1) * Math.ceil(i / 2) * turn;
      const spot = at(angle);
      if (!grid.canTraverse(victim, spot)) continue;
      open ??= spot;
      if (taken.every((t) => apart(angle, t) >= gap * 0.85)) return spot;
    }
    return open ?? victim;
  }

  /** How many that go before it are within `room` px of a point. */
  private crowd(creature: CreatureInstance, victimId: string, room: number, at: Point = creature): number {
    if (room <= 0) return 0;
    let count = 0;
    for (const other of this.aheadOf(creature, victimId)) if (dist(other.x, other.y, at.x, at.y) < room) count++;
    return count;
  }

  /** Steps a running creature aside from those that go before it, so a pack runs side by side and not as one. `dx`, `dy`: the step it just took. */
  private partFrom(creature: CreatureInstance, victimId: string, grid: NavGrid, dx: number, dy: number): void {
    const room = setting("creatureSpacing") * PART_SHARE;
    if (room <= 0) return;
    let x = 0, y = 0;
    for (const other of this.aheadOf(creature, victimId)) {
      const d = dist(other.x, other.y, creature.x, creature.y);
      if (d >= room) continue;
      // On the very same spot, the even ones go to one side of their way and the odd ones to the other.
      const side = creature.id % 2 ? 1 : -1, step = Math.hypot(dx, dy) || 1;
      const away = d < 1 ? { x: (-dy / step) * side, y: (dx / step) * side } : { x: (creature.x - other.x) / d, y: (creature.y - other.y) / d };
      x += away.x * (room - d);
      y += away.y * (room - d);
    }
    const push = Math.hypot(x, y);
    if (push < 0.5) return;
    const by = Math.min(PART_PX, push) / push;
    const next = grid.step(creature, x * by, y * by);
    if (next.x !== creature.x || next.y !== creature.y) this.registry.move(creature, next.x, next.y);
  }

  /** A clear place next to a creature that stands on another, still in sight of its victim; null when it has room, or there is none. */
  private roomBeside(creature: CreatureInstance, victim: PlayerUnit, grid: NavGrid): Point | null {
    const spacing = setting("creatureSpacing");
    if (!this.crowd(creature, victim.id, creature.move ? spacing * 0.95 : spacing * CROWDED_SHARE)) return null;
    // Across its line of fire first, then closer to the victim.
    const across = Math.atan2(victim.y - creature.y, victim.x - creature.x) + Math.PI / 2;
    for (const far of [spacing, spacing * 2]) {
      for (const turn of [0, Math.PI, -Math.PI / 4, Math.PI * 1.25, -Math.PI / 2]) {
        const spot = { x: creature.x + Math.cos(across + turn) * far, y: creature.y + Math.sin(across + turn) * far };
        if (!this.crowd(creature, victim.id, spacing * 0.95, spot) && grid.canTraverse(creature, spot) && grid.lineOfSight(spot, victim)) return spot;
      }
    }
    return null;
  }

  /** Runs to `goal`, its place by the victim. */
  private chase(creature: CreatureInstance, template: CreatureTemplate, victim: PlayerUnit, goal: Point, now: number, dtMs: number): void {
    const combat = creature.combat;
    const entry = combat.threat.get(victim.id)!;
    // Held to the spot, it waits: that is not the same as having no way there.
    if (isRooted(creature.auras, now)) {
      stop(creature);
      entry.unreachableSince = null;
      creature.dir = directionFor(victim.x - creature.x, victim.y - creature.y, creature.dir);
      return;
    }
    const grid = this.world.grid(creature.map);
    if (!grid) {
      entry.unreachableSince ??= now;
      this.dropIfUnreachable(creature, victim.id, now);
      return;
    }

    const holds = holdsAggro(creature);
    const slack = holds ? Math.max(grid.tileW, dist(creature.x, creature.y, victim.x, victim.y) * HELD_REPATH_SHARE) : grid.tileW;
    const targetMoved = dist(combat.pathTargetX, combat.pathTargetY, victim.x, victim.y) > slack;
    const speed = chaseSpeedOf(template.move_speed_run);
    if (dist(creature.x, creature.y, victim.x, victim.y) <= STRAIGHT_CHASE_PX && grid.canTraverse(creature, goal)) {
      creature.move = { path: [{ x: goal.x, y: goal.y }], index: 0, speed, stuckTicks: creature.move?.stuckTicks ?? 0 };
      combat.pathTargetX = victim.x;
      combat.pathTargetY = victim.y;
      entry.unreachableSince = null;
    } else if ((!creature.move || targetMoved) && now - combat.lastRepathAt >= (creature.move || entry.unreachableSince != null ? REPATH_MS : TICK_MS)) {
      combat.lastRepathAt = now;
      combat.pathTargetX = victim.x;
      combat.pathTargetY = victim.y;
      const ok = setDestination(creature, grid, goal, speed, holds ? grid.width * grid.height : COMBAT_PATH_MAX_NODES);
      if (!ok) {
        if (holds) combat.lastRepathAt = now + HELD_REPATH_FAILED_MS - REPATH_MS;
        entry.unreachableSince ??= now;
        this.dropIfUnreachable(creature, victim.id, now);
        return;
      }
      entry.unreachableSince = null;
    }

    if (creature.move) {
      creature.move.speed = speed * slowMultiplier(creature.auras, now);
      const { x, y } = creature;
      const result = advance(creature, grid, dtMs, (toX, toY) => this.registry.move(creature, toX, toY));
      if (result === "stuck") entry.unreachableSince ??= now;
      if (creature.x !== x || creature.y !== y) {
        combat.steppedAt = now;
        this.partFrom(creature, victim.id, grid, creature.x - x, creature.y - y);
      }
      // Beside a victim that runs on, it is between two steps, not at a standstill.
      if (result === "arrived" && now - combat.steppedAt < RUNNING_MS) creature.move = { path: [{ x: creature.x, y: creature.y }], index: 0, speed, stuckTicks: 0 };
    }
    this.dropIfUnreachable(creature, victim.id, now);
  }

  private dropIfUnreachable(creature: CreatureInstance, unitId: string, now: number): void {
    if (holdsAggro(creature)) return;
    const entry = creature.combat.threat.get(unitId);
    if (entry?.unreachableSince != null && now - entry.unreachableSince >= UNREACHABLE_DROP_MS) {
      this.removeThreat(creature, unitId);
      if (creature.combat.threat.isEmpty()) this.evade(creature, now);
    }
  }

  private shouldFleeLowHealth(creature: CreatureInstance, template: CreatureTemplate): boolean {
    return !creature.combat.fledThisCombat && lowEnoughToFlee(creature, template);
  }

  // ------------------------------------------------------------ flee/evade

  private startFlee(creature: CreatureInstance, template: CreatureTemplate, fromId: string | null, now: number, durationMs: number, speedMult: number): void {
    creature.state = AIState.FLEEING;
    creature.combat.fleeUntil = now + durationMs;
    creature.combat.fleeFromId = fromId;
    this.active.add(creature.id);
    stop(creature);
    this.pickFleeDestination(creature, template, speedMult);
    this.world.onStateChanged(creature);
    // Fleeing at low health calls nearby allies into the fight.
    if (template.stance !== "passive") this.callForHelp(creature, template, now);
  }

  /** Makes a creature run from somebody for a time, whatever its health. */
  private scare(creature: CreatureInstance, template: CreatureTemplate, fromId: string, now: number, durationMs: number): void {
    if (!(durationMs > 0) || creature.owner) return;
    this.cancelCast(creature, "interrupted");
    if (creature.state !== AIState.COMBAT && creature.state !== AIState.FLEEING) this.enterCombat(creature, now);
    creature.state = AIState.FLEEING;
    creature.combat.fleeUntil = now + durationMs;
    creature.combat.scaredUntil = now + durationMs;
    creature.combat.fleeFromId = fromId;
    this.active.add(creature.id);
    stop(creature);
    this.pickFleeDestination(creature, template, 1);
    this.world.onStateChanged(creature);
  }

  private pickFleeDestination(creature: CreatureInstance, template: CreatureTemplate, speedMult: number): void {
    const grid = this.world.grid(creature.map);
    // A passive creature that is hit stays out of the fight, but runs only once it is low enough to flee.
    if (!grid || (!lowEnoughToFlee(creature, template) && !((creature.combat.scaredUntil ?? 0) > 0))) return;
    const from = creature.combat.fleeFromId ? this.world.getPlayer(creature.combat.fleeFromId) : null;
    const r = this.world.rng;
    const baseAngle = from ? Math.atan2(creature.y - from.y, creature.x - from.x) : r() * Math.PI * 2;
    const distance = yards(FLEE_DISTANCE_YD);
    for (const offset of [0, 0.6, -0.6, 1.2, -1.2, Math.PI]) {
      const a = baseAngle + offset;
      const target = { x: creature.x + Math.cos(a) * distance, y: creature.y + Math.sin(a) * distance };
      if (!grid.isWalkable(target.x, target.y)) continue;
      if (setDestination(creature, grid, target, speedPxPerSec(template.move_speed_run) * speedMult, 400)) return;
    }
  }

  private tickFlee(creature: CreatureInstance, template: CreatureTemplate, now: number, dtMs: number): void {
    const grid = this.world.grid(creature.map);
    if (now >= creature.combat.fleeUntil) {
      stop(creature);
      creature.combat.scaredUntil = 0;
      if (template.stance === "passive" || creature.combat.threat.isEmpty()) {
        this.clearThreat(creature);
        creature.state = AIState.IDLE;
        creature.waitUntil = now + 1000;
        this.active.delete(creature.id);
      } else {
        creature.state = AIState.COMBAT;
      }
      this.world.onStateChanged(creature);
      return;
    }
    if (!grid) return;
    if (isStunned(creature.auras, now) || isRooted(creature.auras, now)) {
      stop(creature);
      return;
    }
    const speedMult = template.stance === "passive" || (creature.combat.scaredUntil ?? 0) > now ? 1 : LOW_HP_FLEE_SPEED_MULT;
    if (!creature.move) this.pickFleeDestination(creature, template, speedMult);
    if (creature.move) {
      creature.move.speed = speedPxPerSec(template.move_speed_run) * speedMult * slowMultiplier(creature.auras, now);
      advance(creature, grid, dtMs, (x, y) => this.registry.move(creature, x, y));
    }
  }

  evade(creature: CreatureInstance, now: number): void {
    this.cancelCast(creature, "interrupted");
    this.putOut(creature);
    this.clearThreat(creature);
    if (hasAuras(creature.auras, now)) {
      clearAuras(creature.auras);
      this.world.onAurasChanged(creature);
    }
    this.world.onLetGo?.(creature);
    this.endCalls(creature);
    this.fireEventAbilities(creature, "on_evade", null, now);
    if (creature.combat.tapper) {
      creature.combat.tapper = null;
      this.world.onTapChanged(creature);
    }
    creature.state = AIState.EVADING;
    creature.combat.evadeStartedAt = now;
    creature.combat.fledThisCombat = false;
    this.active.add(creature.id);
    stop(creature);
    const template = this.world.template(creature.templateId);
    const grid = this.world.grid(creature.map);
    const home = this.resetPoint(creature);
    if (!template || !grid || !template.can_move || !setDestination(creature, grid, home, chaseSpeedOf(template.move_speed_run), COMBAT_PATH_MAX_NODES)) {
      this.finishEvade(creature, now, true);
      return;
    }
    this.world.onStateChanged(creature);
  }

  private resetPoint(creature: CreatureInstance): { x: number; y: number } {
    const spawn = this.world.spawn(creature.spawnId || creature.copySpawnId || 0);
    // Patrolling creatures reset to where they were pulled; everyone else to their spawn.
    if (spawn?.movement_type === "patrol" && creature.combat.startedAt > 0) {
      return { x: creature.combat.startX, y: creature.combat.startY };
    }
    return { x: creature.homeX, y: creature.homeY };
  }

  /** Which way a creature faces once reset: a patrol where it was pulled, everyone else as its spawn point is placed. */
  private resetDirection(creature: CreatureInstance): string {
    const spawn = this.world.spawn(creature.spawnId || creature.copySpawnId || 0);
    if (spawn?.movement_type === "patrol" && creature.combat.startedAt > 0) return creature.combat.startDir || creature.dir;
    return spawn?.direction || creature.combat.startDir || creature.dir;
  }

  private tickEvade(creature: CreatureInstance, _template: CreatureTemplate, now: number, dtMs: number): void {
    const grid = this.world.grid(creature.map);
    if (!grid || now - creature.combat.evadeStartedAt >= EVADE_TIMEOUT_MS) {
      this.finishEvade(creature, now, true);
      return;
    }
    const result = creature.move ? advance(creature, grid, dtMs, (x, y) => this.registry.move(creature, x, y)) : "arrived";
    if (result === "arrived") this.finishEvade(creature, now, false);
    else if (result === "stuck") this.finishEvade(creature, now, true);
  }

  private finishEvade(creature: CreatureInstance, now: number, snap: boolean): void {
    if (snap) {
      const home = this.resetPoint(creature);
      stop(creature);
      this.registry.move(creature, home.x, home.y);
    }
    // Faces the way it did before it was pulled: walking home left it facing the way it walked.
    creature.dir = this.resetDirection(creature);
    creature.health = creature.maxHealth;
    creature.state = AIState.IDLE;
    creature.waitUntil = now + 1000;
    creature.combat.startedAt = 0;
    this.active.delete(creature.id);
    this.world.onHealthChanged(creature);
    this.world.onStateChanged(creature);
  }

  // ------------------------------------------------------------- threat ops

  enterCombat(creature: CreatureInstance, now: number, social = true): void {
    if (creature.remote || creature.owner) return;
    if (creature.state === AIState.COMBAT || creature.state === AIState.DEAD || creature.state === AIState.EVADING) return;
    const template = this.world.template(creature.templateId);
    if (!template || template.stance === "passive") return;
    const combat = creature.combat;
    const fresh = creature.state !== AIState.FLEEING;
    if (fresh) {
      combat.startX = creature.x;
      combat.startY = creature.y;
      combat.startDir = creature.dir;
      combat.startedAt = now;
      combat.fledThisCombat = false;
      resetAbilityStates(creature.abilityStates, this.abilitiesOf(creature), now, this.world.rng);
    }
    creature.state = AIState.COMBAT;
    stop(creature);
    this.active.add(creature.id);
    for (const unitId of combat.threat.units()) this.world.markPlayerInCombat(unitId);
    this.world.onStateChanged(creature);
    if (social && fresh) this.pullAllies(creature, template, now);
  }

  // ----------------------------------------------------------- social aggro

  /** Out-of-combat creature that could be pulled into a fight. */
  private isIdle(c: CreatureInstance): boolean {
    return c.state === AIState.IDLE || c.state === AIState.WANDER || c.state === AIState.PATROL;
  }

  /** Whether `other` answers `source`'s call: idle, same world slice, in sight, and the same kind of creature. In a dungeon all kinds are
   *  on one side, so a mixed group comes as a whole. */
  canAssist(source: CreatureInstance, sourceTemplate: CreatureTemplate, other: CreatureInstance): boolean {
    if (other.id === source.id || other.owner || !this.isIdle(other)) return false;
    if (other.map !== source.map || other.layerId !== source.layerId) return false;
    const otherTemplate = this.world.template(other.templateId);
    if (!otherTemplate || otherTemplate.stance === "passive") return false;
    if ((otherTemplate.flags & CreatureFlags.NO_SOCIAL_AGGRO) !== 0) return false;
    const sameKind = other.templateId === source.templateId || (isCopyKey(source.map) && source.side === undefined && other.side === undefined)
      || (otherTemplate.creature_type === sourceTemplate.creature_type && sourceTemplate.creature_type !== "critter");
    if (!sameKind) return false;
    const grid = this.world.grid(source.map);
    return !grid || grid.lineOfSight(source, other);
  }

  private pullAllies(creature: CreatureInstance, template: CreatureTemplate, now: number): void {
    if ((template.flags & CreatureFlags.NO_SOCIAL_AGGRO) !== 0) return;
    const helpers = new Map<number, CreatureInstance>();
    const assist = yards(template.assist_radius);
    if (assist > 0) {
      for (const other of this.registry.queryRadius(creature.map, creature.x, creature.y, assist)) {
        if (other.remote) continue;
        if (this.canAssist(creature, template, other)) helpers.set(other.id, other);
      }
    }
    // Linked pulls ignore distance, sight and creature type.
    for (const other of this.world.linkedCreatures(creature)) {
      if (other.id !== creature.id && this.isIdle(other) && other.map === creature.map && other.layerId === creature.layerId) {
        helpers.set(other.id, other);
      }
    }
    for (const helper of helpers.values()) this.joinFight(helper, creature, now);
  }

  private callForHelp(creature: CreatureInstance, template: CreatureTemplate, now: number): void {
    if ((template.flags & CreatureFlags.NO_SOCIAL_AGGRO) !== 0) return;
    const radius = yards(template.call_for_help_radius);
    if (radius <= 0) return;
    for (const other of this.registry.queryRadius(creature.map, creature.x, creature.y, radius)) {
      if (other.remote) continue;
      if (this.canAssist(creature, template, other)) this.joinFight(other, creature, now);
    }
  }

  /** Helper copies the caller's attackers onto its own threat table and engages (no chain pulls). */
  private joinFight(helper: CreatureInstance, caller: CreatureInstance, now: number): void {
    for (const unitId of caller.combat.threat.units()) this.addThreat(helper, unitId, PROXIMITY_THREAT, now);
    if (!helper.combat.threat.isEmpty()) this.enterCombat(helper, now, false);
  }

  addThreat(creature: CreatureInstance, unitId: string, amount: number, now: number): void {
    // (a minion attacks what its owner does)
    if (creature.remote || creature.owner) return;
    if (creature.state === AIState.DEAD || creature.state === AIState.EVADING) return;
    creature.combat.threat.add(unitId, amount, now);
    let set = this.unitIndex.get(unitId);
    if (!set) {
      set = new Set();
      this.unitIndex.set(unitId, set);
    }
    set.add(creature.id);
  }

  removeThreat(creature: CreatureInstance, unitId: string): void {
    creature.combat.threat.remove(unitId);
    const set = this.unitIndex.get(unitId);
    if (set) {
      set.delete(creature.id);
      if (set.size === 0) this.unitIndex.delete(unitId);
    }
  }

  private clearThreat(creature: CreatureInstance): void {
    for (const unitId of [...creature.combat.threat.units()]) this.removeThreat(creature, unitId);
    creature.combat.threat.clear();
  }

  /** A player died, logged out or left: remove them from every threat table. */
  removeUnit(unitId: string, now: number): void {
    const creatures = this.unitIndex.get(unitId);
    if (!creatures) return;
    for (const id of [...creatures]) {
      const c = this.registry.get(id);
      if (!c) continue;
      this.removeThreat(c, unitId);
      if (c.state === AIState.COMBAT && c.combat.threat.isEmpty()) this.evade(c, now);
    }
    this.unitIndex.delete(unitId);
  }

  /** When a player last died or left, by id: what they laid down before that is what they left behind (lingering). */
  private readonly goneAt = new Map<string, number>();

  /** A player died or left the world: off every threat table, and what they left behind no longer puts them on one. */
  unitGone(unitId: string, now: number): void {
    for (const [id, at] of this.goneAt) if (now - at > LEFT_BEHIND_MS) this.goneAt.delete(id);
    this.goneAt.set(unitId, now);
    this.removeUnit(unitId, now);
  }

  /** A hit of something that lasts (an area, damage over time), which its caster laid down at `laidAt`. Of one who died or left since, it only hurts
   *  a creature that is in a fight, and does not bring the caster into it: back on their feet elsewhere, they would have it come for them. */
  lingering(creature: CreatureInstance, casterId: string, laidAt: number, hit: () => void): void {
    const gone = this.goneAt.get(casterId);
    if (gone === undefined || laidAt > gone) return hit();
    if (creature.state !== AIState.COMBAT && creature.state !== AIState.FLEEING) return;
    const fights = creature.combat.threat.has(casterId);
    hit();
    if (!fights) this.removeThreat(creature, casterId);
  }

  onPlayerHealed(casterId: string, targetId: string, amount: number, now: number): void {
    if (amount <= 0) return;
    const engaged = this.unitIndex.get(targetId);
    if (!engaged || engaged.size === 0) return;
    const creatures = [...engaged].map((id) => this.registry.get(id)).filter((c): c is CreatureInstance => !!c && c.state === AIState.COMBAT);
    if (creatures.length === 0) return;
    const share = (amount * 0.5) / creatures.length;
    for (const c of creatures) this.addThreat(c, casterId, share, now);
  }

  // ---------------------------------------------------------------- damage

  damageCreature(creature: CreatureInstance, attackerId: string, amount: number, now: number, threatMultiplier = 1, textKind: CombatTextKind | null = null, passed = false): number {
    // A duelist who goes at their opponent's minion is fighting the duel: it counts as going at the opponent, as a
    // hit on the opponent does (hits.ts). Without it one who only fought the minion lost for not attacking.
    if (creature.owner) noteDuelAttack(attackerId, creature.owner);
    if (creature.remote) {
      this.world.forwardHit?.(creature, { attackerId, amount, threatMultiplier, textKind });
      // The owner cannot mark a mirror in combat; the attacker is a player of this node.
      this.world.markPlayerInCombat(attackerId);
      return 0;
    }
    const landed = creature.state !== AIState.DEAD && creature.state !== AIState.EVADING;
    const dealt = this.applyDamage(creature, attackerId, amount, now, threatMultiplier, passed);
    if (landed && textKind && dealt > 0) {
      this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId: attackerId, kind: textKind, amount: dealt });
    }
    return dealt;
  }

  applyForwardedHit(creature: CreatureInstance, hit: ForwardedHit, now: number): { landed: boolean; killed: boolean } {
    if (creature.remote || creature.state === AIState.DEAD) return { landed: false, killed: false };
    if (hit.amount > 0 || !hit.spell) this.damageCreature(creature, hit.attackerId, Number(hit.amount) || 0, now, Number(hit.threatMultiplier) || 1, hit.textKind);
    if (hit.spell) this.applySpellToCreature(creature, hit.attackerId, hit.spell, now, hit.casterStat);
    return { landed: true, killed: (creature.state as AIState) === AIState.DEAD };
  }

  private applyDamage(creature: CreatureInstance, attackerId: string, amount: number, now: number, threatMultiplier: number, passed: boolean): number {
    if (creature.state === AIState.DEAD) return 0;
    if (creature.state === AIState.EVADING) {
      this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId: attackerId, kind: "evade", amount: 0 });
      return 0;
    }
    const template = this.world.template(creature.templateId);
    if (!template) return 0;

    amount *= auraFactor(creature.auras, "damage_taken", now);
    if (creature.minion?.body) {
      const taken = Math.max(0, Math.round(amount));
      this.world.markPlayerInCombat(attackerId);
      if (taken > 0) this.world.onBodyHurt?.(creature, attackerId, taken);
      return taken;
    }
    // A creature's own armor is not counted. What takes some of it away counts as if it had the armor of the setting.
    const worn = auraFactor(creature.auras, "armor", now);
    if (worn !== 1) {
      const armor = Math.min(MOST_ARMOR, setting("creatureArmor")) / 100;
      amount *= (1 - Math.min(MOST_ARMOR / 100, armor * worn)) / (1 - armor);
    }
    const dealt = Math.max(0, Math.min(creature.health, Math.round(amount)));
    creature.health -= dealt;
    this.addThreat(creature, attackerId, Math.max(amount, 0) * threatMultiplier * (this.world.threatFactor?.(attackerId) ?? 1), now);
    this.tag(creature, attackerId);
    this.world.markPlayerInCombat(attackerId);
    this.world.onHealthChanged(creature);
    if (dealt > 0) this.world.onDealt?.(creature, attackerId, dealt, passed);
    if (creature.owner) {
      this.world.markPlayerInCombat(creature.owner);
      if (creature.health <= 0) this.world.onMinionDown?.(creature);
      return dealt;
    }

    if (creature.health <= 0) {
      this.die(creature, attackerId, now);
      return dealt;
    }

    if (template.stance === "passive") {
      if (creature.state !== AIState.FLEEING) this.startFlee(creature, template, attackerId, now, PASSIVE_FLEE_MS, 1);
      else creature.combat.fleeUntil = now + PASSIVE_FLEE_MS;
    } else if (creature.state !== AIState.COMBAT && creature.state !== AIState.FLEEING) {
      this.enterCombat(creature, now);
    }
    return dealt;
  }

  /** First hostile action by a player taps the creature. */
  private tag(creature: CreatureInstance, playerId: string): void {
    if (creature.combat.tapper || creature.owner) return;
    const tapper = this.world.getPlayer(playerId);
    if (!tapper) return;
    creature.combat.tapper = { playerId: tapper.id, username: String(tapper.username || "").toLowerCase() };
    this.world.onTapChanged(creature);
  }

  die(creature: CreatureInstance, killerId: string | null, now: number): void {
    if (creature.remote) return;
    // A cast cut short by death just stops; it is not reported as interrupted.
    this.cancelCast(creature, "failed");
    this.putOut(creature);
    // Death abilities (e.g. a final explosion) fire before the threat table is gone.
    const lastVictim = creature.combat.threat.victimId ?? creature.combat.threat.top();
    creature.state = AIState.DEAD;
    this.fireEventAbilities(creature, "on_death", lastVictim, now);
    this.passOnDots(creature, now);
    const paying = creature.auras.dots.filter((d) => d.pays && d.expiresAt > now);
    if (paying.length) this.world.onPayingDeath?.(creature, paying);
    const running = creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.expiresAt > now);
    if (running.length) this.world.onDottedDeath?.(creature, running);
    this.world.onLetGo?.(creature);
    this.endCalls(creature);
    clearAuras(creature.auras);
    this.clearThreat(creature);
    stop(creature);
    creature.health = 0;
    creature.state = AIState.DEAD;
    creature.combat.corpseUntil = now + corpseEmptyMs();
    this.active.delete(creature.id);
    this.world.onHealthChanged(creature);
    this.world.onStateChanged(creature);
    this.world.onDied(creature, killerId);
  }

  /** Drop the creature from the unit index, leaving its threat table as it is. */
  private clearThreatIndex(creature: CreatureInstance): void {
    for (const unitId of creature.combat.threat.units()) {
      const set = this.unitIndex.get(unitId);
      if (!set) continue;
      set.delete(creature.id);
      if (set.size === 0) this.unitIndex.delete(unitId);
    }
  }

  release(creature: CreatureInstance): void {
    this.clearThreatIndex(creature);
    this.active.delete(creature.id);
  }

  /** A creature handed over here: index its threat table, and resume its combat if it was fighting. */
  adopt(creature: CreatureInstance): void {
    const outOfCombat = creature.state === AIState.IDLE || creature.state === AIState.WANDER || creature.state === AIState.PATROL;
    if (creature.state === AIState.DEAD || outOfCombat) return;
    for (const unitId of creature.combat.threat.units()) {
      let set = this.unitIndex.get(unitId);
      if (!set) this.unitIndex.set(unitId, (set = new Set()));
      set.add(creature.id);
    }
    this.active.add(creature.id);
  }

  /** Creature left the world (despawn/reload): drop all bookkeeping. */
  forget(creature: CreatureInstance): void {
    creature.casting = null;
    this.called.delete(creature.id);
    this.clearThreat(creature);
    this.active.delete(creature.id);
  }

  // ------------------------------------------------------- auras and spells

  /** The other creatures in the fight within `radius` of a point, on the layer of `by`, the nearest first. */
  foesNear(by: CreatureInstance, x: number, y: number, radius: number, except: ReadonlySet<number> = new Set()): CreatureInstance[] {
    return this.registry.queryRadius(by.map, x, y, radius)
      .filter((c) => c.id !== by.id && !except.has(c.id) && !c.remote && !c.owner && c.layerId === by.layerId && (c.state === AIState.COMBAT || c.state === AIState.FLEEING))
      .sort((a, b) => dist(a.x, a.y, x, y) - dist(b.x, b.y, x, y));
  }

  /** What is left of a jumping damage over time goes from the dead to the nearest in the fight, one without it before one that has it. */
  private passOnDots(creature: CreatureInstance, now: number): void {
    for (const dot of creature.auras.dots) {
      if (!dot.jump || dot.amountPerTick <= 0 || dot.expiresAt <= now) continue;
      const near = this.foesNear(creature, creature.x, creature.y, dot.jump);
      const next = near.find((c) => !c.auras.dots.some((d) => d.id === dot.id)) ?? near[0];
      if (next) this.giveDot(next, dot, now);
    }
  }

  /** Takes a caster's damage over time off a creature: all of it, or that of one spell. What it was. */
  takeDots(creature: CreatureInstance, casterId: string, spell = ""): CreatureDot[] {
    if (creature.remote) return [];
    const taken = takeDots(creature.auras, casterId, spell);
    if (taken.length) this.world.onAurasChanged(creature);
    return taken;
  }

  /** Ends what a spell uses up: the slows, the stun, or its caster's damage over time. */
  endStates(creature: CreatureInstance, casterId: string, ended: { slow: boolean; stun: boolean; dots: boolean }): void {
    if (creature.remote || !(ended.slow || ended.stun || ended.dots)) return;
    if (ended.slow) creature.auras.slows.length = 0;
    if (ended.stun) creature.auras.stunUntil = 0;
    if (ended.dots) takeDots(creature.auras, casterId);
    this.world.onAurasChanged(creature);
  }

  /** What a caster's spells left on a creature lasts longer (auras.ts). */
  extend(creature: CreatureInstance, casterId: string, what: string, spells: ReadonlySet<string>, ms: number, restart: boolean, now: number, only = ""): void {
    if (!creature.remote && extendAuras(creature.auras, casterId, what, spells, ms, restart, now, only)) this.world.onAurasChanged(creature);
  }

  /** A caster's damage over time on a creature has at least so long left. */
  holdDots(creature: CreatureInstance, casterId: string, ms: number, now: number): void {
    if (!creature.remote && holdDots(creature.auras, casterId, ms, now)) this.world.onAurasChanged(creature);
  }

  /** Whether a creature can be moved by a spell. */
  canBeMoved(creature: CreatureInstance): boolean {
    return !creature.remote && creature.state !== AIState.DEAD && !hasFlag(creature.auras.modifiers, "no_push", Date.now())
      && !((this.world.template(creature.templateId)?.flags ?? 0) & CreatureFlags.IMMUNE_PUSH);
  }

  /** Puts a creature somewhere at once. */
  place(creature: CreatureInstance, at: Point): void {
    stop(creature);
    this.registry.move(creature, at.x, at.y);
  }

  /** Shows on a creature that a spell holds it. */
  showTie(creature: CreatureInstance, spellName: string, durationMs: number, now: number): void {
    if (!creature.remote && showTie(creature.auras, spellName, durationMs, now)) this.world.onAurasChanged(creature);
  }

  /** Takes helpful effects off a creature. How many went. */
  dispel(creature: CreatureInstance, count: number, now: number = Date.now()): number {
    const gone = creature.remote ? 0 : dispel(creature.auras, count, now);
    if (gone) this.world.onAurasChanged(creature);
    return gone;
  }

  /** Puts a copy of a damage over time on a creature. */
  giveDot(creature: CreatureInstance, dot: CreatureDot, now: number): void {
    if (creature.remote || creature.state === AIState.DEAD || creature.state === AIState.EVADING) return;
    copyDot(creature.auras, dot);
    this.addThreat(creature, dot.casterId, 0, now);
    this.enterCombat(creature, now);
    this.world.onAurasChanged(creature);
  }

  /** Throws a creature `px` away from a point (less than 0: toward it), as far as it can stand. Whether it moved. */
  push(creature: CreatureInstance, from: Point, px: number): boolean {
    const grid = this.world.grid(creature.map);
    if (creature.remote || !grid || !px || hasFlag(creature.auras.modifiers, "no_push", Date.now())) return false;
    const far = dist(from.x, from.y, creature.x, creature.y);
    // One that stands on the point is thrown the way it faces away from.
    const away = far < 1 ? { x: 0, y: 1 } : { x: (creature.x - from.x) / far, y: (creature.y - from.y) / far };
    // (pulled, it stops beside them)
    const length = px > 0 ? px : Math.min(-px, Math.max(0, far - PULL_STOP_PX));
    const sign = Math.sign(px);
    let at: Point = { x: creature.x, y: creature.y };
    for (let gone = 0; gone < length;) {
      const by = Math.min(PUSH_STEP_PX, length - gone);
      const next = { x: at.x + away.x * by * sign, y: at.y + away.y * by * sign };
      if (!grid.isWalkable(next.x, next.y)) break;
      at = next;
      gone += by;
    }
    if (at.x === creature.x && at.y === creature.y) return false;
    stop(creature);
    this.registry.move(creature, at.x, at.y);
    return true;
  }

  /** What runs on a player's minion: the rest of it is not a creature's (minions.ts). */
  tickMinionAuras(creature: CreatureInstance, now: number): void {
    this.tickAuras(creature, now);
  }

  /** What hit a creature draws it: it has the threat of the hit, and the creature for `heldMs`. */
  drawnBy(creature: CreatureInstance, unitId: string, threat: number, heldMs: number, now: number): void {
    if (creature.remote || creature.state !== AIState.COMBAT) return;
    this.addThreat(creature, unitId, threat, now);
    if (heldMs <= 0) return;
    const before = creature.combat.threat.victimId;
    creature.combat.threat.taunt(unitId, now, heldMs);
    if (before !== unitId) this.world.onStateChanged(creature);
  }

  private tickAuras(creature: CreatureInstance, now: number): void {
    const auras = creature.auras;
    this.settleHealth(creature, now);
    if (auras.dots.length === 0) return;
    const before = auras.dots.length;
    const over: CreatureDot[] = [];
    const due = collectDotTicks(auras, now, (d) => (d.amountPerTick > 0 ? this.world.dotPace?.(creature, d.casterId) ?? 1 : 1), (100 * creature.health) / creature.maxHealth, (d) => over.push(d));
    for (const { dot, amount } of due) {
      if (creature.state === AIState.DEAD) return;
      if (amount > 0) {
        let dealt = 0;
        this.lingering(creature, dot.casterId, dot.laidAt ?? now, () => { dealt = this.damageCreature(creature, dot.casterId, amount * (this.world.periodicFactor?.(creature, dot.casterId) ?? 1) * momentOf(dot.later, dot.expiresAt - now, dot.durationMs ?? 0, !!creature.move, (100 * creature.health) / creature.maxHealth, creature.combat.threat.victimId !== null && creature.combat.threat.victimId !== dot.casterId), now); });
        if (dealt > 0) this.world.onPeriodic?.(creature, dot.casterId, dealt, dot.id);
        if (dealt > 0) this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId: dot.casterId, kind: "spell", amount: dealt });
      } else {
        this.healCreature(creature, -amount, dot.casterId);
      }
    }
    if (creature.state === AIState.DEAD) return;
    for (const dot of over) if (dot.amountPerTick > 0) this.world.onDotExpired?.(creature, dot.casterId, dot.id);
    if (auras.dots.length !== before) this.world.onAurasChanged(creature);
  }

  /** Its most health as what runs on it makes it. What it has goes with it, so that it is as hurt as before. */
  private settleHealth(creature: CreatureInstance, now: number): void {
    const had = creature.healthFactor ?? 1;
    if (had === 1 && creature.auras.modifiers.length === 0) return;
    const factor = Math.max(0.1, auraFactor(creature.auras, "health", now));
    if (factor === had || creature.state === AIState.DEAD) return;
    const share = creature.health / creature.maxHealth;
    creature.maxHealth = Math.max(1, Math.round((creature.maxHealth / had) * factor));
    creature.health = Math.max(1, Math.round(creature.maxHealth * share));
    creature.healthFactor = factor;
    this.world.onHealthChanged(creature);
  }

  /** Heals a minion. */
  healMinion(minion: CreatureInstance, amount: number, sourceId: string): void {
    if (minion.owner) this.healCreature(minion, amount, sourceId);
  }

  private healCreature(creature: CreatureInstance, amount: number, sourceId: string): void {
    if (creature.remote) return;
    if (creature.state === AIState.DEAD || amount <= 0) return;
    const healed = Math.min(creature.maxHealth - creature.health, Math.round(amount * auraFactor(creature.auras, "healing_taken", Date.now())));
    if (healed <= 0) return;
    creature.health += healed;
    this.world.onHealthChanged(creature);
    this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId, kind: "heal", amount: healed });
  }

  /** Stop a cast in progress. Returns true if one was cancelled. */
  cancelCast(creature: CreatureInstance, result: CastResult): boolean {
    if (creature.remote) return false;
    const cast = creature.casting;
    if (!cast) return false;
    creature.casting = null;
    this.world.onCastEnd(creature, cast.spellName, result);
    return true;
  }

  /** Interrupt effect: only interruptible casts, then lock out casting. */
  interruptCreature(creature: CreatureInstance, lockoutMs: number, now: number, spellName = ""): boolean {
    if (creature.remote) return false;
    if (!creature.casting?.interruptible) return false;
    this.cancelCast(creature, "interrupted");
    applyCastLockout(creature.auras, lockoutMs, now, spellName);
    this.world.onAurasChanged(creature);
    return true;
  }

  applySpellToCreature(creature: CreatureInstance, sourceId: string, spell: SpellData, now: number, casterStatOverride?: number): void {
    if (creature.remote) {
      const caster = this.world.getPlayer(sourceId);
      if (caster && Array.isArray(spell?.effects)) {
        this.world.forwardHit?.(creature, { attackerId: sourceId, amount: 0, threatMultiplier: 1, textKind: null, spell, casterStat: casterStatOverride ?? caster.statDamage ?? 0 });
      }
      return;
    }
    if (creature.state === AIState.EVADING || !Array.isArray(spell?.effects)) return;
    // The blow that killed it still shows: nothing else is put on a corpse.
    if (creature.state === AIState.DEAD) {
      let shown = false;
      for (const effect of spell.effects) if (effect?.type === "visual") shown = applyVisual(creature.auras, spell.name, (Number(effect.duration) || 0) * 1000, now) || shown;
      if (shown) this.world.onAurasChanged(creature);
      return;
    }
    const template = this.world.template(creature.templateId);
    if (!template) return;
    const immune = () => this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId, kind: "immune", amount: 0 });
    const casterStat = casterStatOverride ?? this.world.getPlayer(sourceId)?.statDamage ?? 0;
    let changed = false;
    // A change for the better that comes with harm is its caster's (spellpower.ts).
    const harmful = (Number(spell.damage) || 0) > 0 || spell.effects.some((e) => e?.type !== "modifier" ? HARMING.has(e?.type) : !e.who && modifierHarms(e.stat, e.value));
    const jump = Number(spell.effects.find((e) => e?.type === "jump_on_death")?.radius) || 0;
    for (const rawEffect of spell.effects) {
      const effect = withPeriodicBonus(rawEffect, casterStat);
      const durationMs = (Number(effect?.duration) || 0) * 1000;
      switch (effect?.type) {
        case "damage_over_time":
          changed = applyDot(creature.auras, spell.name, sourceId, effect, now, jump) || changed;
          break;
        case "modifier":
          if (effect.who || (harmful && !modifierHarms(effect.stat, effect.value))) break;
          if (effect.stat === "no_move") {
            if ((template.flags & CreatureFlags.IMMUNE_ROOT) !== 0) {
              immune();
              break;
            }
            stop(creature);
          }
          changed = applyModifier(creature.auras, spell.name, String(effect.stat ?? ""), Number(effect.value) || 0, durationMs, now, Number(effect.most) || 0) || changed;
          break;
        case "push": {
          if ((template.flags & CreatureFlags.IMMUNE_PUSH) !== 0) {
            immune();
            break;
          }
          // (away from the spell's target: only those the spell reaches from there are moved)
          const from = effect.from === "target" ? effect.at : this.world.getPlayer(sourceId);
          if (from && this.push(creature, from, Number(effect.value) || 0)) this.cancelCast(creature, "interrupted");
          break;
        }
        case "flee":
          // (what cannot be stunned cannot be scared)
          if ((template.flags & (CreatureFlags.IMMUNE_STUN | CreatureFlags.IMMUNE_ROOT)) !== 0) {
            immune();
            break;
          }
          this.scare(creature, template, sourceId, now, durationMs);
          break;
        case "heal_over_time":
          changed = applyDot(creature.auras, spell.name, sourceId, { ...effect, value: -Math.abs(Number(effect.value) || 0) }, now) || changed;
          break;
        case "stun":
          if (durationMs <= 0) break;
          if ((template.flags & CreatureFlags.IMMUNE_STUN) !== 0) {
            immune();
            break;
          }
          applyStun(creature.auras, durationMs, now, spell.name);
          this.cancelCast(creature, "interrupted");
          stop(creature);
          changed = true;
          break;
        case "slow":
          if (durationMs <= 0) break;
          if ((template.flags & CreatureFlags.IMMUNE_ROOT) !== 0) {
            immune();
            break;
          }
          applySlow(creature.auras, `slow:${spell.name}`, (Number(effect.value) || 1) * auraFactor(creature.auras, "slow_taken", now), durationMs, now, Number(effect.most) || 0);
          changed = true;
          break;
        case "visual":
          changed = applyVisual(creature.auras, spell.name, durationMs, now) || changed;
          break;
        case "interrupt":
          if (this.interruptCreature(creature, durationMs > 0 ? durationMs : DEFAULT_LOCKOUT_MS, now, spell.name)) {
            this.world.onCombatText({ creatureId: creature.id, targetId: creatureUnitId(creature.id), sourceId, kind: "interrupted", amount: 0 });
            this.world.onInterrupted?.(creature, sourceId, spell.name);
          }
          break;
        case "taunt":
          if (creature.owner) break;
          if ((template.flags & CreatureFlags.NO_TAUNT) !== 0) {
            immune();
            break;
          }
          this.addThreat(creature, sourceId, 0, now);
          creature.combat.threat.taunt(sourceId, now, durationMs > 0 ? durationMs : undefined, Number(effect.value) || 0);
          this.tag(creature, sourceId);
          this.enterCombat(creature, now);
          this.world.onStateChanged(creature);
          break;
        case "threat":
          creature.combat.threat.modify(sourceId, Math.max(0, 1 + (Number(effect.value) || 0) / 100));
          break;
      }
    }
    if (changed) this.world.onAurasChanged(creature);
  }

  /** Feign death: drop off every threat table unless a higher-level creature resists (10% per level). */
  feignDeath(playerId: string, playerLevel: number, now: number): number {
    let resisted = 0;
    for (const id of [...(this.unitIndex.get(playerId) ?? [])]) {
      const c = this.registry.get(id);
      if (!c) continue;
      const resistPct = Math.max(0, c.level - playerLevel) * 10;
      if (this.world.rng() * 100 < resistPct) {
        resisted++;
        continue;
      }
      this.removeThreat(c, playerId);
      if (c.state === AIState.COMBAT && c.combat.threat.isEmpty()) this.evade(c, now);
    }
    return resisted;
  }

  /** Scale a player's threat on every creature fighting them (e.g. -50 for Fade). */
  modifyThreatEverywhere(playerId: string, percentChange: number): void {
    const multiplier = Math.max(0, 1 + percentChange / 100);
    for (const id of this.unitIndex.get(playerId) ?? []) this.registry.get(id)?.combat.threat.modify(playerId, multiplier);
  }

  // --------------------------------------------------------------- abilities

  /** What it can use in the dungeon mode it is in. */
  private abilitiesOf(creature: CreatureInstance): CreatureAbility[] {
    return abilitiesIn(this.world.abilities(creature.templateId), creature.mode);
  }

  private tryCombatAbilities(creature: CreatureInstance, template: CreatureTemplate, victim: PlayerUnit, now: number): boolean {
    const abilities = this.abilitiesOf(creature);
    if (abilities.length === 0 || isCastLockedOut(creature.auras, now) || hasFlag(creature.auras.modifiers, "no_cast", now)) return false;
    const ready = readyAbilities(abilities, creature.abilityStates, {
      now,
      healthPct: (creature.health / creature.maxHealth) * 100,
      inCombat: true,
      victimCasting: victim.casting,
      foughtMs: now - creature.combat.startedAt,
    });
    return this.useFirstAbility(creature, template, ready, victim, now, true);
  }

  private tryOutOfCombatAbilities(creature: CreatureInstance, template: CreatureTemplate, now: number): void {
    const abilities = this.abilitiesOf(creature).filter((a) => a.trigger === "ooc_timer");
    if (abilities.length === 0 || isCastLockedOut(creature.auras, now)) return;
    for (const a of abilities) {
      if (!creature.abilityStates.has(a.id)) creature.abilityStates.set(a.id, { nextReadyAt: now, fired: false });
    }
    const ready = readyAbilities(abilities, creature.abilityStates, { now, healthPct: 100, inCombat: false, victimCasting: false });
    // Out of combat abilities are always instant.
    this.useFirstAbility(creature, template, ready, null, now, false);
  }

  private useFirstAbility(
    creature: CreatureInstance,
    template: CreatureTemplate,
    ready: CreatureAbility[],
    victim: PlayerUnit | null,
    now: number,
    allowCastTime: boolean
  ): boolean {
    const r = this.world.rng;
    const all = this.abilitiesOf(creature);
    for (const ability of ready) {
      const spell = this.world.spell(ability.spell_id);
      if (!spell || r() * 100 >= ability.chance_pct) {
        markUsed(ability, creature.abilityStates, now, r, creature.cooldownMult, all);
        continue;
      }
      const area = areaOf(ability);
      if (area) {
        if (this.sharedBlowNear(creature)) continue;
        const marks = this.markArea(creature, template, ability, spell, area, victim);
        if (!marks.length) continue;
        markUsed(ability, creature.abilityStates, now, r, creature.cooldownMult, all);
        this.beginAreaCast(creature, ability, spell, area, marks, now, allowCastTime);
        return true;
      }
      const target = this.pickAbilityTarget(creature, template, ability, spell, victim);
      if (!target) continue;
      // A slow swing at one who runs never lands: it waits until they stand.
      if (allowCastTime && Number(spell.cast_time) > 0 && target.kind === "player" && target.id === victim?.id && now - creature.combat.victimMovedAt < RUNNING_MS && this.abilityRangePx(ability, spell, template) <= meleeRangePx(template)) continue;
      markUsed(ability, creature.abilityStates, now, r, creature.cooldownMult, all);
      this.beginCast(creature, ability, spell, target, now, allowCastTime);
      return true;
    }
    return false;
  }

  /** Fire on_death / on_evade abilities instantly. */
  private fireEventAbilities(creature: CreatureInstance, trigger: AbilityTrigger, victimId: string | null, now: number): void {
    const template = this.world.template(creature.templateId);
    if (!template) return;
    const victim = victimId ? this.world.getPlayer(victimId) : null;
    for (const ability of this.abilitiesOf(creature)) {
      if (ability.trigger !== trigger || this.world.rng() * 100 >= ability.chance_pct) continue;
      const spell = this.world.spell(ability.spell_id);
      if (!spell) continue;
      const area = areaOf(ability);
      if (area) {
        const marks = this.markArea(creature, template, ability, spell, area, victim);
        if (marks.length) this.landArea(creature, ability, spell, area, marks, now);
        continue;
      }
      const target = this.pickAbilityTarget(creature, template, ability, spell, victim);
      if (target) this.resolveSpell(creature, spell, target, now, powerOf(ability));
    }
  }

  private abilityRangePx(ability: CreatureAbility, spell: SpellData, template: CreatureTemplate): number {
    if (ability.max_range > 0) return yards(ability.max_range);
    return Number(spell.range) > 0 ? Number(spell.range) : meleeRangePx(template);
  }

  pickAbilityTarget(
    creature: CreatureInstance,
    template: CreatureTemplate,
    ability: CreatureAbility,
    spell: SpellData,
    victim: PlayerUnit | null
  ): CastTarget | null {
    const full = this.abilityRangePx(ability, spell, template), melee = meleeRangePx(template);
    // (what makes its range shorter leaves it its reach)
    const range = full > melee ? Math.max(melee, full * auraFactor(creature.auras, "range", Date.now())) : full;
    const grid = this.world.grid(creature.map);
    const reachable = (p: PlayerUnit | null): p is PlayerUnit =>
      !!p && p.alive && p.map === creature.map && sameLayer(creature, p)
      && dist(creature.x, creature.y, p.x, p.y) <= range && (!grid || grid.lineOfSight(creature, p)) && this.world.canTarget?.(creature, p) !== false;
    const threatPlayers = () => [...creature.combat.threat.units()].map((id) => this.world.getPlayer(id)).filter(reachable);
    const pick = (list: PlayerUnit[]): CastTarget | null =>
      list.length ? { kind: "player", id: list[Math.floor(this.world.rng() * list.length)].id } : null;

    switch (ability.target_mode) {
      case "self":
        return { kind: "creature", id: String(creature.id) };
      case "random":
        return pick(threatPlayers());
      case "random_not_top":
        return pick(threatPlayers().filter((p) => p.id !== creature.combat.threat.victimId));
      case "farthest": {
        const list = threatPlayers().sort((a, b) => dist(creature.x, creature.y, b.x, b.y) - dist(creature.x, creature.y, a.x, a.y));
        return list.length ? { kind: "player", id: list[0].id } : null;
      }
      case "lowest_hp_ally": {
        let best: CreatureInstance | null = null;
        let bestPct = 1;
        for (const c of this.registry.queryRadius(creature.map, creature.x, creature.y, range)) {
          if (c.remote || c.owner || c.state === AIState.DEAD || c.layerId !== creature.layerId) continue;
          const pct = c.health / c.maxHealth;
          if (pct < bestPct) {
            best = c;
            bestPct = pct;
          }
        }
        return best ? { kind: "creature", id: String(best.id) } : null;
      }
      default:
        return reachable(victim) ? { kind: "player", id: victim.id } : null;
    }
  }

  private beginCast(creature: CreatureInstance, ability: CreatureAbility, spell: SpellData, target: CastTarget, now: number, allowCastTime: boolean): void {
    this.world.onCasts?.(creature);
    const castMs = allowCastTime ? Math.max(0, (Number(spell.cast_time) || 0) * 1000 * auraFactor(creature.auras, "cast_time", now)) : 0;
    const targetPos = this.targetPosition(target);
    if (targetPos) creature.dir = directionFor(targetPos.x - creature.x, targetPos.y - creature.y, creature.dir);
    if (castMs <= 0) {
      this.resolveSpell(creature, spell, target, now, powerOf(ability));
      this.besides(creature, ability, spell, now);
      return;
    }
    stop(creature);
    creature.casting = {
      abilityId: ability.id,
      spellId: ability.spell_id,
      spellName: spell.name,
      target,
      startedAt: now,
      endsAt: now + castMs,
      interruptible: ability.interruptible,
      ...(ability.warning ? { warning: ability.warning } : {}),
    };
    this.world.onCastStart(creature);
  }

  private targetPosition(target: CastTarget): { x: number; y: number } | null {
    if (target.kind === "player") return this.world.getPlayer(target.id);
    return this.registry.get(Number(target.id)) ?? null;
  }

  private progressCast(creature: CreatureInstance, template: CreatureTemplate, now: number): void {
    const cast = creature.casting!;
    const pos = this.targetPosition(cast.target);
    const targetAlive = cast.target.kind === "player"
      ? !!this.world.getPlayer(cast.target.id)?.alive
      : !!pos && this.registry.get(Number(cast.target.id))?.state !== AIState.DEAD;
    if (!pos || !targetAlive) {
      this.cancelCast(creature, "failed");
      return;
    }
    if (now < cast.endsAt) return;

    const spell = this.world.spell(cast.spellId);
    const ability = this.abilitiesOf(creature).find((a) => a.id === cast.abilityId);
    const range = spell && ability ? this.abilityRangePx(ability, spell, template) : 0;
    const grid = this.world.grid(creature.map);
    const inRange = dist(creature.x, creature.y, pos.x, pos.y) <= range * CAST_RANGE_TOLERANCE;
    const inSight = cast.target.kind === "creature" || !grid || grid.lineOfSight(creature, pos);
    if (!spell || !inRange || !inSight) {
      this.cancelCast(creature, "failed");
      return;
    }
    creature.casting = null;
    this.world.onCastEnd(creature, cast.spellName, "success");
    if (cast.area && ability) this.landArea(creature, ability, spell, cast.area.area, cast.area.marks, now);
    else {
      this.resolveSpell(creature, spell, cast.target, now, powerOf(ability));
      if (ability) this.besides(creature, ability, spell, now);
    }
  }

  // ----------------------------------------------------------- marked ground

  /** Where an ability's area will lie: at the creature, or at (for a cone or a line, towards) the players its target mode picks. None when there is no one to pick. */
  private markArea(creature: CreatureInstance, template: CreatureTemplate, ability: CreatureAbility, spell: SpellData, area: AbilityArea, victim: PlayerUnit | null): AreaMark[] {
    if (ability.target_mode === "self") return [{ x: creature.x, y: creature.y, angle: 0, follows: null }];
    const range = this.abilityRangePx(ability, spell, template);
    const away = (p: PlayerUnit) => dist(creature.x, creature.y, p.x, p.y);
    const near = [...creature.combat.threat.units()]
      .map((id) => this.world.getPlayer(id))
      .filter((p): p is PlayerUnit => !!p && p.alive && p.map === creature.map && sameLayer(creature, p) && away(p) <= range);
    const some = (list: PlayerUnit[]) => {
      const left = [...list], picked: PlayerUnit[] = [];
      while (left.length && picked.length < ability.area_count) picked.push(...left.splice(Math.floor(this.world.rng() * left.length), 1));
      return picked;
    };
    let chosen: PlayerUnit[];
    switch (ability.target_mode) {
      case "all": chosen = near; break;
      case "random": chosen = some(near); break;
      case "random_not_top": chosen = some(near.filter((p) => p.id !== creature.combat.threat.victimId)); break;
      case "farthest": chosen = near.sort((a, b) => away(b) - away(a)).slice(0, ability.area_count); break;
      default: chosen = near.filter((p) => p.id === victim?.id);
    }
    const aimed = isAimed(area.shape);
    return chosen.map((p) => ({
      x: aimed ? creature.x : p.x,
      y: aimed ? creature.y : p.y,
      angle: aimed ? Math.atan2(p.y - creature.y, p.x - creature.x) : 0,
      follows: ability.area_follows ? p.id : null,
    }));
  }

  /** Whether another in the same fight has a blow to share counting down. Everyone has to stand together for it, so a mark they must leave waits until it has landed. */
  private sharedBlowNear(creature: CreatureInstance): boolean {
    for (const other of this.registry.queryRadius(creature.map, creature.x, creature.y, yards(SHARED_BLOW_YARDS))) {
      if (other.id === creature.id || other.casting?.area?.area.shape !== "share") continue;
      for (const id of creature.combat.threat.units()) if (other.combat.threat.has(id)) return true;
    }
    return false;
  }

  private beginAreaCast(creature: CreatureInstance, ability: CreatureAbility, spell: SpellData, area: AbilityArea, marks: AreaMark[], now: number, allowCastTime: boolean): void {
    this.world.onCasts?.(creature);
    const castMs = allowCastTime ? Math.max(0, (Number(spell.cast_time) || 0) * 1000 * auraFactor(creature.auras, "cast_time", now)) : 0;
    if (isAimed(area.shape)) creature.dir = directionFor(Math.cos(marks[0].angle), Math.sin(marks[0].angle), creature.dir);
    if (castMs <= 0) return this.landArea(creature, ability, spell, area, marks, now);
    stop(creature);
    creature.casting = {
      abilityId: ability.id,
      spellId: ability.spell_id,
      spellName: spell.name,
      target: { kind: "creature", id: String(creature.id) },
      startedAt: now,
      endsAt: now + castMs,
      interruptible: ability.interruptible,
      area: { area, marks, warning: ability.warning },
    };
    this.world.onCastStart(creature);
  }

  /** The mark where it is now: with its player, when it follows one who is still there. */
  private markNow(creature: CreatureInstance, area: AbilityArea, mark: AreaMark): AreaMark {
    const p = mark.follows ? this.world.getPlayer(mark.follows) : null;
    if (!p || p.map !== creature.map) return mark;
    return isAimed(area.shape) ? { ...mark, angle: Math.atan2(p.y - creature.y, p.x - creature.x) } : { ...mark, x: p.x, y: p.y };
  }

  private standingIn(creature: CreatureInstance, area: AbilityArea, mark: AreaMark): PlayerUnit[] {
    const grid = this.world.grid(creature.map);
    return this.world
      .playersNear(creature.map, mark.x, mark.y, area.size + area.width)
      .filter((p) => p.alive && !p.gmHidden && !p.stealthed && sameLayer(creature, p) && !friendlyCreature(p.username, creature.side) && inArea(area, mark, p, grid));
  }

  /** Hits everyone on the marked ground, and leaves it burning when the ability says so. Marks that lie still hit no one twice; those that follow their players add up, so the players spread out. */
  private landArea(creature: CreatureInstance, ability: CreatureAbility, spell: SpellData, area: AbilityArea, marks: AreaMark[], now: number): void {
    this.besides(creature, ability, spell, now);
    const at = marks.map((mark) => this.markNow(creature, area, mark));
    const hit = new Set<string>();
    const effects = Array.isArray(spell.effects) ? spell.effects : [];
    for (const mark of at) {
      const inside = this.standingIn(creature, area, mark);
      const share = area.shape === "share" ? Math.max(1, inside.length) : 1;
      for (const p of inside) {
        if (!ability.area_follows && hit.has(p.id)) continue;
        hit.add(p.id);
        if (this.world.refusesSpell?.(p.id)) {
          this.hurt(creature, p, 0, now);
          continue;
        }
        this.hurt(creature, p, (ability.area_health_pct > 0 ? (p.maxHealth * ability.area_health_pct * markFactor(creature)) / 100 : this.spellDamage(creature, spell) * powerOf(ability)) / share, now);
        if (effects.length) this.world.applySpellEffectsToPlayer(creature, p.id, scaleSpellDamage(spell, powerOf(ability)));
      }
    }
    if (ability.area_lasts_ms <= 0 || creature.state === AIState.DEAD) return;
    for (const mark of at) {
      const ground: BurningGround = {
        ...mark, follows: null, id: ++this.lastGround, area, abilityId: ability.id, spellName: spell.name, tickPct: ability.area_tick_pct * markFactor(creature),
        tickMs: ability.area_tick_ms, nextTickAt: now + ability.area_tick_ms, endsAt: now + ability.area_lasts_ms,
      };
      (creature.burning ??= []).push(ground);
      this.world.onBurningGround?.(creature, ground, false);
    }
  }

  private lastGround = 0;

  private tickBurning(creature: CreatureInstance, now: number): void {
    const hit = new Set<string>();
    for (const ground of creature.burning ?? []) {
      if (now < ground.nextTickAt || now > ground.endsAt + ground.tickMs) continue;
      ground.nextTickAt += ground.tickMs;
      for (const p of this.standingIn(creature, ground.area, ground)) {
        // (pools that overlap do not add up)
        if (hit.has(p.id) || this.world.offGround?.(p.id)) continue;
        hit.add(p.id);
        this.hurt(creature, p, (p.maxHealth * ground.tickPct) / 100, now);
      }
      if (now < ground.endsAt) this.world.onBurningGround?.(creature, ground, false);
    }
    const over = creature.burning?.filter((ground) => now >= ground.endsAt) ?? [];
    if (!over.length) return;
    for (const ground of over) this.world.onBurningGround?.(creature, ground, true);
    creature.burning = creature.burning!.filter((ground) => now < ground.endsAt);
    if (!creature.burning.length) delete creature.burning;
  }

  /** The ground a creature left burning goes out with its fight. */
  private readonly called = new Map<number, number[]>();
  /** What an ability does beside its spell: it calls creatures into the fight, and it makes its user deal more until the fight ends. */
  private besides(creature: CreatureInstance, ability: CreatureAbility, spell: SpellData, now: number): void {
    if (creature.state === AIState.DEAD || creature.state === AIState.EVADING) return;
    if (ability.rage_pct !== undefined && ability.rage_pct !== 100) {
      creature.rage = ability.rage_pct / 100;
      this.showTie(creature, spell.name, RAGE_SIGN_MS, now);
    }
    if (!ability.summon_template_id || !(ability.summon_count > 0) || !this.world.callIn) return;
    const before = (this.called.get(creature.id) ?? []).filter((id) => { const c = this.registry.get(id); return !!c && c.state !== AIState.DEAD; });
    const count = Math.min(ability.summon_count, MAX_CALLED_ALIVE - before.length);
    if (count <= 0) return;
    const grid = this.world.grid(creature.map), turn = this.world.rng() * Math.PI * 2, spots: Array<{ x: number; y: number }> = [];
    for (let i = 0; i < count; i++) {
      const angle = turn + (i * Math.PI * 2) / count, at = { x: creature.x + Math.cos(angle) * CALLED_PX, y: creature.y + Math.sin(angle) * CALLED_PX };
      // (never behind a wall, where nobody could reach it)
      spots.push(!grid || (grid.isWalkable(at.x, at.y) && grid.lineOfSight(creature, at)) ? at : { x: creature.x, y: creature.y });
    }
    const made = this.world.callIn(creature, ability.summon_template_id, spots, (ability.summon_health_pct ?? 100) / 100);
    this.called.set(creature.id, [...before, ...made.map((c) => c.id)]);
    for (const c of made) this.joinFight(c, creature, now);
  }

  /** The fight is over: those it called leave, and its rage with them. */
  private endCalls(creature: CreatureInstance): void {
    delete creature.rage;
    const ids = this.called.get(creature.id);
    if (!ids) return;
    this.called.delete(creature.id);
    this.world.sendOff?.(ids);
  }

  private putOut(creature: CreatureInstance): void {
    for (const ground of creature.burning ?? []) this.world.onBurningGround?.(creature, ground, true);
    delete creature.burning;
  }

  private hurt(creature: CreatureInstance, p: PlayerUnit, amount: number, now: number): void {
    this.addThreat(creature, p.id, 0, now);
    this.world.markPlayerInCombat(p.id);
    if (amount > 0) this.world.damagePlayer(creature, p.id, Math.max(1, Math.round(amount)), "hit");
  }

  /** What a creature's spell deals or heals: its own amount, and between the two game settings more for each level above 1. */
  private levelBonus(creature: CreatureInstance): number {
    const low = Math.max(0, Number(setting("creatureSpellLevelMin")) || 0);
    const high = Math.max(low, Number(setting("creatureSpellLevelMax")) || 0);
    return Math.round((low + this.world.rng() * (high - low)) * (creature.level - 1));
  }

  private spellDamage(creature: CreatureInstance, spell: SpellData): number {
    const base = Number(spell.damage) || 0;
    return base > 0 ? (base + this.levelBonus(creature)) * spellFactor(creature) : 0;
  }

  /** Apply a creature spell: direct damage/heal (single target or AoE) plus effects, at `power` times its own strength. */
  resolveSpell(creature: CreatureInstance, spell: SpellData, target: CastTarget, now: number, power = 1): void {
    this.world.onSpellLaunch?.(creature, spell, target);

    const targetPos = this.targetPosition(target);
    const travelMs = targetPos && this.world.later
      ? projectileTravelMs(dist(creature.x, creature.y, targetPos.x, targetPos.y))
      : 0;
    if (travelMs > 0) {
      this.world.later!(travelMs, () => {
        if (creature.state === AIState.EVADING) return;
        this.applySpell(creature, spell, target, Date.now(), power);
      });
      return;
    }
    this.applySpell(creature, spell, target, now, power);
  }

  /** Lands a creature spell on its target(s). */
  private applySpell(creature: CreatureInstance, spell: SpellData, target: CastTarget, now: number, power: number): void {
    const r = this.world.rng;
    const base = Number(spell.damage) || 0;
    const radius = Number(spell.aoe_radius) || 0;
    const levelBonus = () => this.levelBonus(creature);
    const source = creatureUnitId(creature.id);
    const effects = Array.isArray(spell.effects) ? spell.effects : [];

    if (target.kind === "player") {
      const primary = this.world.getPlayer(target.id);
      if (!primary) return;
      const victims = radius > 0
        ? this.world
            .playersNear(creature.map, primary.x, primary.y, radius)
            // Hidden players are not splashed by a creature's AoE.
            .filter((p) => p.alive && !p.gmHidden && !p.stealthed && sameLayer(creature, p) && !friendlyCreature(p.username, creature.side))
        : [primary];
      for (const v of victims) {
        // Anyone the spell lands on, splashed or resisted, is in the fight with the creature.
        this.addThreat(creature, v.id, 0, now);
        this.world.markPlayerInCombat(v.id);
        if (r() * 100 < spellMissChance(creature.level, v.level) + missesMore(creature, now) || this.world.refusesSpell?.(v.id)) {
          this.world.onCombatText({ creatureId: creature.id, targetId: v.id, sourceId: source, kind: "resist", amount: 0 });
          continue;
        }
        // Avoidance and armor do against a creature's hit what they do against a player's.
        if (base > 0 && r() * 100 < v.dodgePct) {
          this.world.onCombatText({ creatureId: creature.id, targetId: v.id, sourceId: source, kind: "dodge", amount: 0 });
          continue;
        }
        if (base > 0) {
          const crit = r() * 100 < CREATURE_SPELL_CRIT_PCT;
          const amount = Math.max(1, Math.round((base + levelBonus()) * (crit ? SPELL_CRIT_MULTIPLIER : 1) * spellFactor(creature) * power * (1 - playerArmorReduction(v.armorPct))));
          this.world.damagePlayer(creature, v.id, amount, crit ? "crit" : "hit");
          const drain = Number(effects.find((e) => e?.type === "drain")?.value) || 0;
          if (drain > 0) this.healCreature(creature, (amount * drain) / 100, source);
        }
        if (effects.length) this.world.applySpellEffectsToPlayer(creature, v.id, scaleSpellDamage(spell, power));
      }
      return;
    }

    const primary = this.registry.get(Number(target.id));
    if (!primary || primary.state === AIState.DEAD) return;
    const allies = radius > 0
      ? this.registry.queryRadius(primary.map, primary.x, primary.y, radius).filter((c) => c.state !== AIState.DEAD && !c.owner && c.layerId === creature.layerId)
      : [primary];
    // Friendly effects only (heals over time, and particles); hostile effects are meant for players.
    const friendly = effects.filter((e) => e?.type === "heal_over_time" || e?.type === "visual");
    for (const ally of allies) {
      if (base < 0) this.healCreature(ally, Math.round((Math.abs(base) + levelBonus()) * power), source);
      if (friendly.length) this.applySpellToCreature(ally, source, { ...spell, effects: friendly }, now);
    }
  }
}
