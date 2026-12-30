import { bareName as bare } from "../dungeons/copykey";
import { scaledMaxHealth } from "../dungeons/rules";
import type { CopyScale } from "../dungeons/modes";
import { createAuras } from "./auras";
import { rng, type Rng } from "./constants";
import { computeMaxHealth, pickTemplateId, rollLevel } from "./spawner";
import { createCombatState } from "./threat";
import { AIState, type CreatureInstance, type CreatureSpawn, type CreatureSpawnPool, type CreatureTemplate } from "./types";

/** A creature as it stands where it is put, before anything makes it more than its template says. Not tied to a spawn slot: it never respawns. */
export function standing(t: CreatureTemplate, level: number, at: { id: number; map: string; x: number; y: number; dir: CreatureInstance["dir"]; now: number; wait?: number; health?: number }): CreatureInstance {
  const maxHealth = scaledMaxHealth(computeMaxHealth(t, level), at.health ?? 1);
  return {
    id: at.id, templateId: t.id, spawnId: 0, poolId: null, map: at.map, layerId: null,
    x: at.x, y: at.y, dir: at.dir, homeX: at.x, homeY: at.y,
    level, health: maxHealth, maxHealth,
    state: AIState.IDLE, spawnedAt: at.now, move: null, waitUntil: at.now + (at.wait ?? 0), patrolIndex: 0, patrolForward: true,
    sentX: at.x, sentY: at.y, sentDir: at.dir, sentMoving: false,
    combat: createCombatState(), auras: createAuras(), casting: null, abilityStates: new Map(),
  };
}

/** The part of a copy's scaling that is for a creature: a boss's where there is one. */
const scaleOf = (t: CreatureTemplate, mult: CopyScale): { health: number; damage: number; spells?: number } => (t.rank === "boss" ? mult.boss ?? mult : mult);

/** What a copy's scaling makes of a creature beside its health. */
function strengthOf(t: CreatureTemplate, mult: CopyScale): Partial<CreatureInstance> {
  const own = scaleOf(t, mult);
  return {
    damageMult: own.damage,
    ...(mult.mode && mult.mode !== "normal" ? {
      mode: mult.mode, spellMult: own.spells ?? own.damage, mechanicMult: mult.mechanics ?? 1, cooldownMult: mult.cooldowns ?? 1, ...(t.rank === "boss" ? { moneyMult: mult.bossMoney ?? 1 } : {}), gearReset: mult.gearReset ?? "none",
    } : {}),
  };
}

/** Creatures another calls into its fight: of its level, and as strong as those of its copy are, with `health` of their health. */
export function calledInstances(by: CreatureInstance, t: CreatureTemplate, spots: Array<{ x: number; y: number }>, mult: CopyScale | undefined, nextId: () => number, now: number, health = 1): CreatureInstance[] {
  return spots.map((at) => ({
    ...standing(t, by.level, { id: nextId(), map: by.map, x: at.x, y: at.y, dir: by.dir as CreatureInstance["dir"], now, health: (mult ? scaleOf(t, mult).health : 1) * health }),
    layerId: by.layerId, calledBy: by.id, ...(by.side === undefined ? {} : { side: by.side }), ...(mult ? strengthOf(t, mult) : {}),
  }));
}

/** The template map's spawns as live creatures of one copy, scaled by the mode. Not tied to a spawn slot: they never respawn. */
export function copyInstances(
  spawns: CreatureSpawn[],
  templates: Map<number, CreatureTemplate>,
  template: string,
  key: string,
  mult: CopyScale,
  nextId: () => number,
  opts: { pools?: Map<number, CreatureSpawnPool>; r?: Rng; now?: number } = {},
): CreatureInstance[] {
  const r = opts.r ?? rng;
  const now = opts.now ?? Date.now();
  const rareSeen = new Set<number>();
  const out: CreatureInstance[] = [];
  for (const spawn of spawns) {
    if (bare(spawn.map) !== bare(template)) continue;
    const pool = spawn.pool_id !== null ? opts.pools?.get(spawn.pool_id) : undefined;
    const t = templates.get(pickTemplateId(spawn, pool, pool ? rareSeen.has(pool.id) : false, r)) ?? templates.get(spawn.template_id);
    if (!t) continue;
    if (pool && t.id === pool.rare_template_id) rareSeen.add(pool.id);
    const level = mult.level || rollLevel(t, r);
    out.push({
      ...standing(t, level, { id: nextId(), map: key, x: spawn.x, y: spawn.y, dir: spawn.direction, now, wait: Math.floor(r() * 3000), health: scaleOf(t, mult).health }),
      copySpawnId: spawn.id,
      ...strengthOf(t, mult),
    });
  }
  return out;
}

/** A copy of the spell with its damage-over-time amounts multiplied; a spell's direct damage is scaled where it lands. */
export function scaleSpellDamage<T extends { effects?: Array<{ type: string; value: number }> }>(spell: T, mult: number): T {
  if (mult === 1 || !Array.isArray(spell.effects)) return spell;
  return {
    ...spell,
    effects: spell.effects.map((e) => (e?.type === "damage_over_time" ? { ...e, value: Math.round(Number(e.value) * mult * 100) / 100 } : e)),
  };
}

export function bossCount(instances: CreatureInstance[], templates: Map<number, CreatureTemplate>): number {
  let n = 0;
  for (const c of instances) if (templates.get(c.templateId)?.rank === "boss") n++;
  return n;
}

/** A boss of a dungeon, for its world map: where it stands (map px), whether it is dead, and the sprites its head is drawn from. */
export interface BossSpot { name: string; x: number; y: number; dead: boolean; sprite: { type: string; head: unknown; helmet: unknown; body: unknown } | null }

/** What a creature's head is drawn from, by its sprite's layers. */
export const headSprite = (t: CreatureTemplate, layers: any): BossSpot["sprite"] =>
  layers ? { type: t.sprite_type, head: layers.head ?? null, helmet: layers.helmet ?? null, body: t.sprite_type === "static" ? layers.body ?? null : null } : null;

/** What stands on a map: the lowest and the highest level of its creatures, and the spawns of its bosses. */
export interface MapCreatures { levels: [number, number]; bosses: CreatureSpawn[] }

/** What stands on each map, by the map's bare name. */
export function creaturesByMap(spawns: Iterable<CreatureSpawn>, templates: ReadonlyMap<number, CreatureTemplate>): Map<string, MapCreatures> {
  const maps = new Map<string, MapCreatures>();
  for (const spawn of spawns) {
    const template = templates.get(spawn.template_id);
    if (!template) continue;
    const map = bare(spawn.map);
    let here = maps.get(map);
    if (!here) maps.set(map, (here = { levels: [template.level_min, template.level_max], bosses: [] }));
    here.levels[0] = Math.min(here.levels[0], template.level_min);
    here.levels[1] = Math.max(here.levels[1], template.level_max);
    if (template.rank === "boss") here.bosses.push(spawn);
  }
  return maps;
}

/**
 * The bosses of a dungeon's map. `inside` are the creatures of the copy the map is shown for: a boss that is not among
 * them, or lies dead, is dead. Without it (the map itself, not a copy) all of them live.
 */
export function bossSpots(spawns: CreatureSpawn[], templates: Map<number, CreatureTemplate>, map: string, inside: Iterable<CreatureInstance> | null, layersOf: (templateId: number) => any): BossSpot[] {
  const living = inside && new Set([...inside].filter((c) => c.state !== AIState.DEAD).map((c) => c.copySpawnId));
  return spawns.flatMap((spawn) => {
    const t = bare(spawn.map) === bare(map) ? templates.get(spawn.template_id) : undefined;
    if (t?.rank !== "boss") return [];
    return [{
      name: t.name, x: spawn.x, y: spawn.y, dead: living !== null && !living.has(spawn.id),
      sprite: headSprite(t, layersOf(t.id)),
    }];
  });
}
