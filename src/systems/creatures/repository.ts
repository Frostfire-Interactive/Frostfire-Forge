import query from "../../controllers/sqldatabase";
import log from "../../modules/logger";
import assetCache from "../../services/assetCache";
import { DEFAULT_POOL_SPACING_YD, MAX_POOL_SPACING_YD } from "./constants";
import { AREA_SHAPES } from "./areas";
import { asMode } from "../dungeons/modes";
import { addColumn, type Ask, type Engine } from "../craftingtables";
import type {
  CreatureAbility,
  CreatureLinkGroup,
  CreatureMovementType,
  CreaturePatrolPath,
  CreaturePatrolPauseMode,
  CreaturePatrolPoint,
  CreatureRank,
  CreatureSpawn,
  CreatureSpawnPool,
  CreatureSpriteType,
  CreatureStance,
  CreatureTemplate,
  LayerPolicy,
} from "./types";

export const CACHE_KEYS = {
  templates: "creatureTemplates",
  abilities: "creatureAbilities",
  spawns: "creatureSpawns",
  patrolPaths: "creaturePatrolPaths",
  linkGroups: "creatureLinkGroups",
  pools: "creatureSpawnPools",
} as const;

/** Burning ground ticks no faster than this. */
export const MIN_AREA_TICK_MS = 250;
export const MAX_WARNING_LENGTH = 160;

const STANCES: CreatureStance[] = ["aggressive", "neutral", "passive"];
const RANKS: CreatureRank[] = ["normal", "elite", "rare", "rare_elite", "boss"];
const MOVEMENT_TYPES: CreatureMovementType[] = ["idle", "wander", "patrol"];
const LAYER_POLICIES: LayerPolicy[] = ["per_layer", "shared"];
const SPRITE_TYPES: CreatureSpriteType[] = ["animated", "static", "none"];
export const PATROL_PAUSE_MODES: CreaturePatrolPauseMode[] = ["continuous", "pause"];
export const DEFAULT_PATROL_PAUSE_MS = 2000;

const num = (v: any, fallback: number): number => {
  const n = Number(v);
  return Number.isFinite(n) ? n : fallback;
};
const nullableNum = (v: any): number | null =>
  v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v);
const bool = (v: any): boolean => v === true || v === 1 || v === "1" || v === "true";
const oneOf = <T extends string>(v: any, allowed: T[], fallback: T): T =>
  allowed.includes(v) ? (v as T) : fallback;
const json = <T>(v: any, fallback: T): T => {
  if (v === null || v === undefined || v === "") return fallback;
  if (typeof v !== "string") return v as T;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
};

export function normalizeTemplate(row: any): CreatureTemplate {
  const levelMin = Math.max(1, num(row.level_min, 1));
  return {
    id: num(row.id, 0),
    name: String(row.name ?? "Unknown"),
    subname: row.subname ? String(row.subname) : null,
    level_min: levelMin,
    level_max: Math.max(levelMin, num(row.level_max, levelMin)),
    rank: oneOf(row.rank, RANKS, "normal"),
    creature_type: String(row.creature_type ?? "beast"),
    stance: oneOf(row.stance, STANCES, "aggressive"),
    health_base: Math.max(1, num(row.health_base, 50)),
    health_per_level: Math.max(0, num(row.health_per_level, 10)),
    armor: Math.max(0, num(row.armor, 0)),
    resist: json<Record<string, number>>(row.resist_json, {}),
    damage_min: Math.max(0, num(row.damage_min, 1)),
    damage_max: Math.max(0, num(row.damage_max, 3)),
    attack_speed_ms: Math.max(100, num(row.attack_speed_ms, 2000)),
    ranged: bool(row.ranged),
    move_speed_walk: Math.max(0, num(row.move_speed_walk, 2.5)),
    move_speed_run: Math.max(0, num(row.move_speed_run, 7)),
    can_move: row.can_move === undefined ? true : bool(row.can_move),
    aggro_radius_override: nullableNum(row.aggro_radius_override),
    assist_radius: Math.max(0, num(row.assist_radius, 10)),
    call_for_help_radius: Math.max(0, num(row.call_for_help_radius, 15)),
    flee_at_hp_pct: Math.min(100, Math.max(0, num(row.flee_at_hp_pct, 0))),
    flee_duration_ms: Math.max(0, num(row.flee_duration_ms, 4000)),
    leash_override: nullableNum(row.leash_override),
    regen_ooc: row.regen_ooc === undefined ? true : bool(row.regen_ooc),
    xp_mult: Math.max(0, num(row.xp_mult, 1)),
    loot_table_id: nullableNum(row.loot_table_id),
    heroic_loot_table_id: nullableNum(row.heroic_loot_table_id),
    mythic_loot_table_id: nullableNum(row.mythic_loot_table_id),
    gold_min: Math.max(0, num(row.gold_min, 0)),
    gold_max: Math.max(0, num(row.gold_max, 0)),
    sprite_type: oneOf(row.sprite_type, SPRITE_TYPES, row.sprite ? "animated" : "none"),
    sprite: row.sprite ? String(row.sprite) : null,
    sprite_head: row.sprite_head ? String(row.sprite_head) : null,
    sprite_helmet: row.sprite_helmet ? String(row.sprite_helmet) : null,
    sprite_shoulderguards: row.sprite_shoulderguards ? String(row.sprite_shoulderguards) : null,
    sprite_neck: row.sprite_neck ? String(row.sprite_neck) : null,
    sprite_hands: row.sprite_hands ? String(row.sprite_hands) : null,
    sprite_chest: row.sprite_chest ? String(row.sprite_chest) : null,
    sprite_feet: row.sprite_feet ? String(row.sprite_feet) : null,
    sprite_legs: row.sprite_legs ? String(row.sprite_legs) : null,
    sprite_weapon: row.sprite_weapon ? String(row.sprite_weapon) : null,
    sprite_off_hand_weapon: row.sprite_off_hand_weapon ? String(row.sprite_off_hand_weapon) : null,
    sprite_belt: row.sprite_belt ? String(row.sprite_belt) : null,
    sprite_cape: row.sprite_cape ? String(row.sprite_cape) : null,
    sprite_wristguards: row.sprite_wristguards ? String(row.sprite_wristguards) : null,
    scale: Math.max(0.1, num(row.scale, 1)),
    flags: Math.max(0, Math.trunc(num(row.flags, 0))),
  };
}

/** The columns of an ability's strength, area, phase and adds, added to a table made before abilities had them. */
const AREA_COLUMNS: Array<[name: string, mysql: string, sqlite: string]> = [
  ["damage_pct", "DECIMAL(7,2) NOT NULL DEFAULT 100", "REAL NOT NULL DEFAULT 100"],
  ["area_shape", "VARCHAR(20) NOT NULL DEFAULT ''", "TEXT NOT NULL DEFAULT ''"],
  ["area_size", "DECIMAL(6,2) NOT NULL DEFAULT 0", "REAL NOT NULL DEFAULT 0"],
  ["area_width", "DECIMAL(6,2) NOT NULL DEFAULT 0", "REAL NOT NULL DEFAULT 0"],
  ["area_count", "INT NOT NULL DEFAULT 1", "INTEGER NOT NULL DEFAULT 1"],
  ["area_follows", "TINYINT(1) NOT NULL DEFAULT 0", "INTEGER NOT NULL DEFAULT 0"],
  ["area_health_pct", "DECIMAL(6,2) NOT NULL DEFAULT 0", "REAL NOT NULL DEFAULT 0"],
  ["area_lasts_ms", "INT NOT NULL DEFAULT 0", "INTEGER NOT NULL DEFAULT 0"],
  ["area_tick_ms", "INT NOT NULL DEFAULT 1000", "INTEGER NOT NULL DEFAULT 1000"],
  ["area_tick_pct", "DECIMAL(6,2) NOT NULL DEFAULT 0", "REAL NOT NULL DEFAULT 0"],
  ["warning", "VARCHAR(160) NOT NULL DEFAULT ''", "TEXT NOT NULL DEFAULT ''"],
  ["health_from", "DECIMAL(5,2) NOT NULL DEFAULT 100", "REAL NOT NULL DEFAULT 100"],
  ["health_to", "DECIMAL(5,2) NOT NULL DEFAULT 0", "REAL NOT NULL DEFAULT 0"],
  ["summon_template_id", "INT NULL", "INTEGER NULL"],
  ["summon_count", "INT NOT NULL DEFAULT 0", "INTEGER NOT NULL DEFAULT 0"],
  ["summon_health_pct", "DECIMAL(7,2) NOT NULL DEFAULT 100", "REAL NOT NULL DEFAULT 100"],
  ["rage_pct", "DECIMAL(7,2) NOT NULL DEFAULT 100", "REAL NOT NULL DEFAULT 100"],
];

export async function ensureAreaColumns(ask: Ask = query, engine: Engine = process.env.DATABASE_ENGINE === "sqlite" ? "sqlite" : "mysql"): Promise<void> {
  try {
    for (const [name, mysql, sqlite] of AREA_COLUMNS) await addColumn(ask, engine, "creature_abilities", name, engine === "sqlite" ? sqlite : mysql);
  } catch (error) {
    log.error(`[Creatures] the area columns of creature_abilities are not in place, so abilities cannot be saved until they are: ${error}`);
  }
}

export function normalizeAbility(row: any): CreatureAbility {
  return {
    id: num(row.id, 0),
    template_id: num(row.template_id, 0),
    spell_id: num(row.spell_id, 0),
    min_mode: asMode(row.min_mode) ?? "normal",
    trigger: String(row.trigger ?? "combat_timer"),
    trigger_value: num(row.trigger_value, 0),
    initial_cd_min_ms: Math.max(0, num(row.initial_cd_min_ms, 0)),
    initial_cd_max_ms: Math.max(0, num(row.initial_cd_max_ms, 0)),
    cooldown_min_ms: Math.max(0, num(row.cooldown_min_ms, 10000)),
    cooldown_max_ms: Math.max(0, num(row.cooldown_max_ms, 10000)),
    chance_pct: Math.min(100, Math.max(0, num(row.chance_pct, 100))),
    target_mode: String(row.target_mode ?? "current"),
    max_range: Math.max(0, num(row.max_range, 30)),
    interruptible: row.interruptible === undefined ? true : bool(row.interruptible),
    priority: num(row.priority, 0),
    damage_pct: Math.max(0, num(row.damage_pct, 100)),
    area_shape: AREA_SHAPES.includes(row.area_shape) ? row.area_shape : "",
    area_size: Math.max(0, num(row.area_size, 0)),
    area_width: Math.max(0, num(row.area_width, 0)),
    area_count: Math.max(1, Math.trunc(num(row.area_count, 1))),
    area_follows: bool(row.area_follows),
    area_health_pct: Math.max(0, num(row.area_health_pct, 0)),
    area_lasts_ms: Math.max(0, num(row.area_lasts_ms, 0)),
    area_tick_ms: Math.max(MIN_AREA_TICK_MS, num(row.area_tick_ms, 1000)),
    area_tick_pct: Math.max(0, num(row.area_tick_pct, 0)),
    warning: String(row.warning ?? "").slice(0, MAX_WARNING_LENGTH),
    health_from: Math.min(100, Math.max(0, num(row.health_from, 100))),
    health_to: Math.min(100, Math.max(0, num(row.health_to, 0))),
    summon_template_id: nullableNum(row.summon_template_id) || null,
    summon_count: Math.max(0, Math.trunc(num(row.summon_count, 0))),
    summon_health_pct: Math.max(0, num(row.summon_health_pct, 100)),
    rage_pct: Math.max(0, num(row.rage_pct, 100)),
  };
}

export function normalizeSpawn(row: any): CreatureSpawn {
  const respawnMin = Math.max(0, num(row.respawn_min_s, 300));
  return {
    id: num(row.id, 0),
    template_id: num(row.template_id, 0),
    map: String(row.map ?? "").replaceAll(".json", ""),
    x: num(row.x, 0),
    y: num(row.y, 0),
    direction: String(row.direction ?? "down"),
    layer_policy: oneOf(row.layer_policy, LAYER_POLICIES, "per_layer"),
    respawn_min_s: respawnMin,
    respawn_max_s: Math.max(respawnMin, num(row.respawn_max_s, respawnMin)),
    wander_radius: Math.max(0, num(row.wander_radius, 0)),
    movement_type: oneOf(row.movement_type, MOVEMENT_TYPES, "idle"),
    patrol_path_id: nullableNum(row.patrol_path_id),
    link_group_id: nullableNum(row.link_group_id),
    pool_id: nullableNum(row.pool_id),
  };
}

export function normalizePatrolPath(row: any): CreaturePatrolPath {
  const raw = Array.isArray(row?.points) ? row.points : json<any[]>(row.points_json, []);
  const points: CreaturePatrolPoint[] = Array.isArray(raw)
    ? raw
        .filter((p) => p && Number.isFinite(Number(p.x)) && Number.isFinite(Number(p.y)))
        .map((p) => ({ x: Number(p.x), y: Number(p.y), wait_ms: Math.max(0, num(p.wait_ms, 0)) }))
    : [];
  return {
    id: num(row.id, 0),
    map: String(row.map ?? "").replaceAll(".json", ""),
    loop: bool(row.loop),
    pause_mode: oneOf(row.pause_mode, PATROL_PAUSE_MODES, "continuous"),
    pause_ms: Math.max(0, num(row.pause_ms, DEFAULT_PATROL_PAUSE_MS)),
    end_pause_ms: Math.max(0, num(row.end_pause_ms, 0)),
    points,
  };
}

export function normalizeSpawnPool(row: any): CreatureSpawnPool {
  return {
    id: num(row.id, 0),
    max_active: Math.max(1, num(row.max_active, 1)),
    rare_chance_pct: Math.min(100, Math.max(0, num(row.rare_chance_pct, 0))),
    rare_template_id: nullableNum(row.rare_template_id),
    spacing: Math.min(MAX_POOL_SPACING_YD, Math.max(0, num(row.spacing, DEFAULT_POOL_SPACING_YD))),
  };
}

export function normalizeLinkGroup(row: any): CreatureLinkGroup {
  return { id: num(row.id, 0), name: String(row.name ?? "") };
}


// ------------------------------------------------------------------- writes

/** Column lists kept in one place so insert and update stay in step. */
const TEMPLATE_COLUMNS = [
  "name", "subname", "level_min", "level_max", "rank", "creature_type", "stance", "health_base", "health_per_level",
  "armor", "resist_json", "damage_min", "damage_max", "attack_speed_ms", "ranged", "move_speed_walk", "move_speed_run", "can_move",
  "aggro_radius_override", "assist_radius", "call_for_help_radius", "flee_at_hp_pct", "flee_duration_ms",
  "leash_override", "regen_ooc", "xp_mult", "loot_table_id", "heroic_loot_table_id", "mythic_loot_table_id", "gold_min", "gold_max", "sprite_type", "sprite", "sprite_head", "sprite_helmet", "sprite_shoulderguards", "sprite_neck", "sprite_hands", "sprite_chest", "sprite_feet", "sprite_legs", "sprite_weapon", "sprite_off_hand_weapon", "sprite_belt", "sprite_cape", "sprite_wristguards", "scale", "flags",
] as const;

const ABILITY_COLUMNS = [
  "template_id", "spell_id", "min_mode", "trigger", "trigger_value", "initial_cd_min_ms", "initial_cd_max_ms",
  "cooldown_min_ms", "cooldown_max_ms", "chance_pct", "target_mode", "max_range", "interruptible", "priority", "damage_pct",
  "area_shape", "area_size", "area_width", "area_count", "area_follows", "area_health_pct", "area_lasts_ms", "area_tick_ms", "area_tick_pct", "warning",
  "health_from", "health_to", "summon_template_id", "summon_count", "summon_health_pct", "rage_pct",
] as const;

const SPAWN_COLUMNS = [
  "template_id", "map", "x", "y", "direction", "layer_policy", "respawn_min_s", "respawn_max_s",
  "wander_radius", "movement_type", "patrol_path_id", "link_group_id", "pool_id",
] as const;

const PATH_COLUMNS = ["map", "loop", "pause_mode", "pause_ms", "end_pause_ms", "points_json"] as const;
const POOL_COLUMNS = ["max_active", "rare_chance_pct", "rare_template_id", "spacing"] as const;

/** Reserved words differ per engine; quote every column the same way. */
const quote = (column: string) => (process.env.DATABASE_ENGINE === "sqlite" ? `"${column}"` : `\`${column}\``);

function templateValues(t: CreatureTemplate): any[] {
  return [
    t.name, t.subname, t.level_min, t.level_max, t.rank, t.creature_type, t.stance, t.health_base, t.health_per_level,
    t.armor, JSON.stringify(t.resist || {}), t.damage_min, t.damage_max, t.attack_speed_ms, t.ranged ? 1 : 0,
    t.move_speed_walk, t.move_speed_run, t.can_move ? 1 : 0, t.aggro_radius_override, t.assist_radius, t.call_for_help_radius,
    t.flee_at_hp_pct, t.flee_duration_ms, t.leash_override, t.regen_ooc ? 1 : 0, t.xp_mult, t.loot_table_id, t.heroic_loot_table_id ?? null, t.mythic_loot_table_id ?? null,
    t.gold_min, t.gold_max, t.sprite_type, t.sprite, t.sprite_head, t.sprite_helmet, t.sprite_shoulderguards, t.sprite_neck, t.sprite_hands, t.sprite_chest, t.sprite_feet, t.sprite_legs, t.sprite_weapon, t.sprite_off_hand_weapon, t.sprite_belt, t.sprite_cape, t.sprite_wristguards, t.scale, t.flags,
  ];
}

function abilityValues(a: CreatureAbility): any[] {
  return [
    a.template_id, a.spell_id, a.min_mode ?? "normal", a.trigger, a.trigger_value, a.initial_cd_min_ms, a.initial_cd_max_ms,
    a.cooldown_min_ms, a.cooldown_max_ms, a.chance_pct, a.target_mode, a.max_range, a.interruptible ? 1 : 0, a.priority, a.damage_pct ?? 100,
    a.area_shape, a.area_size, a.area_width, a.area_count, a.area_follows ? 1 : 0, a.area_health_pct, a.area_lasts_ms, a.area_tick_ms, a.area_tick_pct, a.warning,
    a.health_from ?? 100, a.health_to ?? 0, a.summon_template_id ?? null, a.summon_count ?? 0, a.summon_health_pct ?? 100, a.rage_pct ?? 100,
  ];
}

function spawnValues(s: CreatureSpawn): any[] {
  return [
    s.template_id, s.map, Math.round(s.x), Math.round(s.y), s.direction, s.layer_policy, s.respawn_min_s,
    s.respawn_max_s, s.wander_radius, s.movement_type, s.patrol_path_id, s.link_group_id, s.pool_id,
  ];
}

/** Insert when id is missing, update otherwise. Returns the row id. */
async function upsert(table: string, columns: readonly string[], values: any[], id: number | null): Promise<number> {
  if (id && id > 0) {
    const assignments = columns.map((c) => `${quote(c)} = ?`).join(", ");
    await write(`UPDATE ${table} SET ${assignments} WHERE id = ?`, [...values, id]);
    return id;
  }
  const placeholders = columns.map(() => "?").join(", ");
  const result = (await write(
    `INSERT INTO ${table} (${columns.map(quote).join(", ")}) VALUES (${placeholders})`,
    values
  )) as any;
  return Number(result?.lastInsertRowid ?? result?.insertId ?? 0);
}

/** Every row of `table`, or null when it cannot be read. */
async function read(table: string): Promise<any[] | null> {
  try {
    const rows = await query<any>(`SELECT * FROM ${table}`);
    return Array.isArray(rows) ? rows : [];
  } catch (error) {
    log.warn(`Could not read ${table} (run the database setup script): ${error}`);
    return null;
  }
}

/** Each creature table: the key its rows are held under, and how a row of it is held. */
const TABLES = {
  templates: { table: "creature_templates", normalize: normalizeTemplate },
  abilities: { table: "creature_abilities", normalize: normalizeAbility },
  spawns: { table: "creature_spawns", normalize: normalizeSpawn },
  patrolPaths: { table: "creature_patrol_paths", normalize: normalizePatrolPath },
  linkGroups: { table: "creature_link_groups", normalize: normalizeLinkGroup },
  pools: { table: "creature_spawn_pools", normalize: normalizeSpawnPool },
} as const;
type TableKey = keyof typeof TABLES;

let loaded = false;

async function list<T>(key: TableKey): Promise<T[]> {
  if (loaded) {
    const held = await assetCache.get(CACHE_KEYS[key]);
    if (Array.isArray(held)) return [...held] as T[];
  }
  return ((await read(TABLES[key].table)) ?? []).map(TABLES[key].normalize as (row: any) => T);
}

async function write(sql: string, values: any[]): Promise<any> {
  try {
    return await query(sql, values);
  } catch (error) {
    if (loaded) {
      for (const key of Object.keys(TABLES) as TableKey[]) {
        const rows = await read(TABLES[key].table);
        if (rows === null) loaded = false;
        else await assetCache.set(CACHE_KEYS[key], rows.map(TABLES[key].normalize as (row: any) => unknown));
      }
    }
    throw error;
  }
}

const repository = {
  async listTemplates(): Promise<CreatureTemplate[]> {
    return list<CreatureTemplate>("templates");
  },
  async listAbilities(): Promise<CreatureAbility[]> {
    return list<CreatureAbility>("abilities");
  },
  async listSpawns(): Promise<CreatureSpawn[]> {
    return list<CreatureSpawn>("spawns");
  },
  async listPatrolPaths(): Promise<CreaturePatrolPath[]> {
    return list<CreaturePatrolPath>("patrolPaths");
  },
  async listLinkGroups(): Promise<CreatureLinkGroup[]> {
    return list<CreatureLinkGroup>("linkGroups");
  },
  async listSpawnPools(): Promise<CreatureSpawnPool[]> {
    return list<CreatureSpawnPool>("pools");
  },


  async saveTemplate(input: any): Promise<number> {
    const template = normalizeTemplate(input);
    return upsert("creature_templates", TEMPLATE_COLUMNS, templateValues(template), template.id || null);
  },
  async deleteTemplate(id: number): Promise<void> {
    await write("DELETE FROM creature_abilities WHERE template_id = ?", [id]);
    await write("DELETE FROM creature_spawns WHERE template_id = ?", [id]);
    await write("DELETE FROM creature_templates WHERE id = ?", [id]);
  },

  async saveAbility(input: any): Promise<number> {
    const ability = normalizeAbility(input);
    return upsert("creature_abilities", ABILITY_COLUMNS, abilityValues(ability), ability.id || null);
  },
  async deleteAbility(id: number): Promise<void> {
    await write("DELETE FROM creature_abilities WHERE id = ?", [id]);
  },

  async saveSpawn(input: any): Promise<number> {
    const spawn = normalizeSpawn(input);
    return upsert("creature_spawns", SPAWN_COLUMNS, spawnValues(spawn), spawn.id || null);
  },
  async deleteSpawn(id: number): Promise<void> {
    await write("DELETE FROM creature_spawns WHERE id = ?", [id]);
  },

  async savePatrolPath(input: any): Promise<number> {
    const path = normalizePatrolPath(input);
    return upsert("creature_patrol_paths", PATH_COLUMNS, [path.map, path.loop ? 1 : 0, path.pause_mode, path.pause_ms, path.end_pause_ms, JSON.stringify(path.points)], path.id || null);
  },
  async deletePatrolPath(id: number): Promise<void> {
    await write("UPDATE creature_spawns SET patrol_path_id = NULL WHERE patrol_path_id = ?", [id]);
    await write("DELETE FROM creature_patrol_paths WHERE id = ?", [id]);
  },

  async saveLinkGroup(input: any): Promise<number> {
    const name = String(input?.name ?? "").slice(0, 255);
    const id = Number(input?.id) || 0;
    return upsert("creature_link_groups", ["name"], [name], id || null);
  },
  async deleteLinkGroup(id: number): Promise<void> {
    await write("UPDATE creature_spawns SET link_group_id = NULL WHERE link_group_id = ?", [id]);
    await write("DELETE FROM creature_link_groups WHERE id = ?", [id]);
  },

  async saveSpawnPool(input: any): Promise<number> {
    const pool = normalizeSpawnPool(input);
    return upsert("creature_spawn_pools", POOL_COLUMNS, [pool.max_active, pool.rare_chance_pct, pool.rare_template_id, pool.spacing], pool.id || null);
  },
  async deleteSpawnPool(id: number): Promise<void> {
    await write("UPDATE creature_spawns SET pool_id = NULL WHERE pool_id = ?", [id]);
    await write("DELETE FROM creature_spawn_pools WHERE id = ?", [id]);
  },

  async loadIntoCache(): Promise<void> {
    const keys = Object.keys(TABLES) as TableKey[];
    const rows = await Promise.all(keys.map((key) => read(TABLES[key].table)));
    for (const [i, key] of keys.entries()) {
      await assetCache.add(CACHE_KEYS[key], (rows[i] ?? []).map(TABLES[key].normalize as (row: any) => unknown));
    }
    loaded = rows.every((read) => read !== null);
  },
};

export default repository;
