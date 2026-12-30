import assetCache from "../../services/assetCache";
import log from "../../modules/logger";
import { serverFetch } from "../../modules/https_servers.ts";
import { editorPlaces, type EditorPlace } from "../editorplaces";
import lootTable from "../lootTable";
import { AREA_SHAPES, isAimed } from "./areas";
import { MAX_POOL_SPACING_YD, yards } from "./constants";
import type { NavGridCache } from "./navgrid";
import { asMode } from "../dungeons/modes";
import repository, { MAX_WARNING_LENGTH, MIN_AREA_TICK_MS, PATROL_PAUSE_MODES } from "./repository";
import type { CreatureAbility, CreaturePatrolPath, CreatureSpawn, CreatureSpawnPool, CreatureTemplate } from "./types";

export const EDITOR_PERMISSION = "tools.creature_editor";
export const EDITOR_WILDCARD = "tools.*";

const STANCES = new Set(["aggressive", "neutral", "passive"]);
const RANKS = new Set(["normal", "elite", "rare", "rare_elite", "boss"]);
const MOVEMENT_TYPES = new Set(["idle", "wander", "patrol"]);
const LAYER_POLICIES = new Set(["per_layer", "shared"]);
/** The largest area, and the most of them, one ability may mark. */
const MAX_AREA_YD = 200;
const MAX_AREA_COUNT = 40;
export const ABILITY_TRIGGERS = ["combat_timer", "hp_below", "on_aggro", "on_death", "on_evade", "target_casting", "ooc_timer", "fight_time"];
/** The most creatures one use of an ability calls. */
export const MAX_CALLED = 20;
export const ABILITY_TARGET_MODES = ["current", "random", "random_not_top", "farthest", "lowest_hp_ally", "self", "all"];

/** Admins and holders of tools.creature_editor / tools.* may use the editor. */
export function canUseEditor(player: any): boolean {
  if (!player) return false;
  if (player.isAdmin) return true;
  const permissions: string[] = Array.isArray(player.permissions) ? player.permissions : [];
  return permissions.some((p) => p === EDITOR_PERMISSION || p === EDITOR_WILDCARD || p === "server.*");
}

export interface EditorData {
  templates: CreatureTemplate[];
  abilities: CreatureAbility[];
  spawns: CreatureSpawn[];
  patrolPaths: CreaturePatrolPath[];
  linkGroups: Array<{ id: number; name: string }>;
  pools: CreatureSpawnPool[];
  spells: Array<{ id: number; name: string; icon: string | null }>;
  lootTables: Array<{ id: number; name: string }>;
  maps: string[];
  /** The maps with spawn points on them, so the list can be grouped by zone. */
  places: EditorPlace[];
  triggers: string[];
  targetModes: string[];
  areaShapes: readonly string[];
  /** Sprite sheets the asset server has, grouped by slot, with preview images. */
  spriteSheets: Record<string, SpriteSheetOption[]>;
  /** Icons the asset server has, for static creature sprites. */
  icons: SpriteSheetOption[];
}

export interface SpriteSheetOption {
  name: string;
  /** Preview image URL, or null when the sheet is template-only. */
  image: string | null;
  /** The asset server has an animation template under this name. */
  template?: boolean;
}

const iconPath = (name: string | null): string | null =>
  name ? `/icon?name=${encodeURIComponent(name.replace(/\.(png|jpg|jpeg|gif)$/i, ""))}` : null;

const spritePath = (name: string | null): string | null =>
  name ? `/sprite?name=${encodeURIComponent(name.replace(/\.(png|jpg|jpeg|gif)$/i, ""))}` : null;

/** Sprite sheets by slot, cached after the first successful fetch. */
let spriteSheetCache: Record<string, SpriteSheetOption[]> | null = null;

/** Ask the asset server which sprite sheets exist, so the editor can offer them per slot. */
export async function listSpriteSheets(force = false): Promise<Record<string, SpriteSheetOption[]>> {
  if (spriteSheetCache && !force) return spriteSheetCache;
  const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL;
  if (!assetServerUrl) return {};
  try {
    const response = await serverFetch(`${assetServerUrl}/sprite-sheets`);
    if (!response.ok) throw new Error(`status ${response.status}`);
    const body = (await response.json()) as { spriteSheets?: Array<{ name: string; slot?: string; icon?: string | null; hasTemplate?: boolean; hasImage?: boolean }> };
    const items = ((await assetCache.get("items")) || []) as Item[];
    const iconByItem = new Map(items.filter((i) => i?.name).map((i) => [i.name.toLowerCase(), iconPath(i.icon ?? null)]));

    const bySlot: Record<string, SpriteSheetOption[]> = {};
    for (const sheet of body?.spriteSheets ?? []) {
      if (!sheet?.name || sheet.hasImage === false) continue;
      const slot = sheet.slot || "other";
      const itemIcon = iconByItem.get(sheet.name.toLowerCase()) ?? null;
      (bySlot[slot] ??= []).push({
        name: sheet.name,
        image: itemIcon ?? iconPath(sheet.icon ?? null),
        template: sheet.hasTemplate === true,
      });
    }
    for (const sheets of Object.values(bySlot)) sheets.sort((a, b) => a.name.localeCompare(b.name));
    spriteSheetCache = bySlot;
    return bySlot;
  } catch (error) {
    // The editor still works with free-text sprite names when the asset server is unreachable.
    log.warn(`Could not list sprite sheets for the creature editor: ${(error as Error).message}`);
    return spriteSheetCache ?? {};
  }
}

/** Icons, cached after the first successful fetch. */
let iconCache: SpriteSheetOption[] | null = null;

/** Ask the asset server which icons exist, so static sprites can be picked visually. */
export async function listIcons(force = false): Promise<SpriteSheetOption[]> {
  if (iconCache && !force) return iconCache;
  const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL;
  if (!assetServerUrl) return [];
  try {
    const response = await serverFetch(`${assetServerUrl}/icons`);
    if (!response.ok) throw new Error(`status ${response.status}`);
    const body = (await response.json()) as { icons?: Array<{ name: string }> };
    iconCache = (body?.icons ?? [])
      .filter((i) => i?.name)
      .map((i) => ({ name: i.name, image: iconPath(i.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (iconCache.length === 0) {
      // An older asset server has no /icons route and redirects to its homepage.
      log.warn(`Asset server returned no icons for the editors (${assetServerUrl}/icons) - is it running the current build?`);
    }
    return iconCache;
  } catch (error) {
    log.warn(`Could not list icons for the creature editor: ${(error as Error).message}`);
    return iconCache ?? [];
  }
}

/** Sprites, cached after the first successful fetch. */
let spriteCache: SpriteSheetOption[] | null = null;

export async function listSprites(force = false): Promise<SpriteSheetOption[]> {
  if (spriteCache && !force) return spriteCache;
  const assetServerUrl = process.env.ASSET_SERVER_INTERNAL_URL || process.env.ASSET_SERVER_URL;
  if (!assetServerUrl) return [];
  try {
    const response = await serverFetch(`${assetServerUrl}/sprites`);
    if (!response.ok) throw new Error(`status ${response.status}`);
    const body = (await response.json()) as { sprites?: Array<{ name: string }> };
    spriteCache = (body?.sprites ?? [])
      .filter((s) => s?.name)
      .map((s) => ({ name: s.name, image: spritePath(s.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));
    if (spriteCache.length === 0) {
      // An older asset server has no /sprites route and redirects to its homepage.
      log.warn(`Asset server returned no sprites for the editors (${assetServerUrl}/sprites) - is it running the current build?`);
    }
    return spriteCache;
  } catch (error) {
    log.warn(`Could not list sprites for the spell editor: ${(error as Error).message}`);
    return spriteCache ?? [];
  }
}

/** Everything the editor window needs in one payload. */
export async function buildEditorData(): Promise<EditorData> {
  const [templates, abilities, spawns, patrolPaths, linkGroups, pools] = await Promise.all([
    repository.listTemplates(),
    repository.listAbilities(),
    repository.listSpawns(),
    repository.listPatrolPaths(),
    repository.listLinkGroups(),
    repository.listSpawnPools(),
  ]);
  const spells = (((await assetCache.get("spells")) || []) as SpellData[])
    .filter((s) => s?.id != null)
    .map((s) => ({ id: Number(s.id), name: s.name, icon: spritePath((s as any).icon ?? null) }))
    .sort((a, b) => a.name.localeCompare(b.name));
  let lootTables: Array<{ id: number; name: string }> = [];
  try {
    lootTables = ((await lootTable.list()) as any[]).map((t) => ({ id: Number(t.id), name: String(t.name) }));
  } catch {
    lootTables = [];
  }
  const maps = (((await assetCache.get("mapProperties")) || []) as any[])
    .map((m) => String(m?.name ?? "").replace(".json", ""))
    .filter(Boolean)
    .sort();

  const [spriteSheets, icons, places] = await Promise.all([listSpriteSheets(), listIcons(), editorPlaces(spawns.map((s) => s.map))]);

  return { templates, abilities, spawns, patrolPaths, linkGroups, pools, spells, lootTables, maps, places, triggers: ABILITY_TRIGGERS, targetModes: ABILITY_TARGET_MODES, areaShapes: AREA_SHAPES, spriteSheets, icons };
}

const num = (v: any) => Number(v);
const isInt = (v: any) => Number.isFinite(num(v));

export interface ValidationContext {
  templateIds: Set<number>;
  spellIds: Set<number>;
  lootTableIds: Set<number>;
  pathIds: Map<number, string>;
  linkGroupIds: Set<number>;
  poolIds: Set<number>;
  maps: Set<string>;
  navGrids: NavGridCache;
}

export function validateTemplate(input: any, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  const name = String(input?.name ?? "").trim();
  if (!name) errors.push("Name is required.");
  if (name.length > 255) errors.push("Name must be 255 characters or fewer.");
  if (!isInt(input?.level_min) || num(input.level_min) < 1) errors.push("Minimum level must be at least 1.");
  if (num(input?.level_max) < num(input?.level_min)) errors.push("Maximum level cannot be below minimum level.");
  if (!STANCES.has(String(input?.stance))) errors.push("Stance must be aggressive, neutral or passive.");
  if (!RANKS.has(String(input?.rank))) errors.push("Rank is not valid.");
  if (num(input?.health_base) < 1) errors.push("Base health must be at least 1.");
  if (num(input?.scale) <= 0) errors.push("Scale must be greater than 0.");
  if (num(input?.flee_at_hp_pct) < 0 || num(input?.flee_at_hp_pct) > 100) errors.push("Flee health must be between 0 and 100.");
  if (num(input?.gold_max) < num(input?.gold_min)) errors.push("Maximum money cannot be below minimum money.");
  const spriteType = String(input?.sprite_type ?? "none");
  if (!["animated", "static", "none"].includes(spriteType)) errors.push("Sprite type must be animated, static or none.");
  else if (spriteType !== "none" && !String(input?.sprite ?? "").trim()) errors.push("A sprite name is required unless the sprite type is none.");
  for (const [key, label] of [["loot_table_id", "Loot table"], ["heroic_loot_table_id", "Heroic loot table"], ["mythic_loot_table_id", "Mythic loot table"]] as const) {
    const id = input?.[key];
    if (id !== null && id !== undefined && id !== "" && !ctx.lootTableIds.has(num(id))) errors.push(`${label} does not exist.`);
  }
  return errors;
}

export function validateAbility(input: any, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  if (!ctx.templateIds.has(num(input?.template_id))) errors.push("Creature template does not exist.");
  if (!ctx.spellIds.has(num(input?.spell_id))) errors.push("Spell does not exist.");
  if (input?.min_mode !== undefined && !asMode(input.min_mode)) errors.push("Dungeon mode must be normal, heroic or mythic.");
  if (!ABILITY_TRIGGERS.includes(String(input?.trigger))) errors.push("Trigger is not valid.");
  if (!ABILITY_TARGET_MODES.includes(String(input?.target_mode))) errors.push("Target mode is not valid.");
  if (num(input?.cooldown_max_ms) < num(input?.cooldown_min_ms)) errors.push("Maximum cooldown cannot be below minimum cooldown.");
  if (num(input?.initial_cd_max_ms) < num(input?.initial_cd_min_ms)) errors.push("Maximum initial delay cannot be below minimum.");
  if (num(input?.chance_pct) < 0 || num(input?.chance_pct) > 100) errors.push("Chance must be between 0 and 100.");
  if (!(num(input?.damage_pct ?? 100) >= 0 && num(input?.damage_pct ?? 100) <= 10000)) errors.push("Damage must be between 0 and 10000 percent.");
  if (String(input?.trigger) === "hp_below" && (num(input?.trigger_value) <= 0 || num(input?.trigger_value) > 100)) {
    errors.push("Health threshold must be between 1 and 100.");
  }
  if (String(input?.trigger) === "fight_time" && !(num(input?.trigger_value) > 0)) errors.push("Fight time must be above 0 seconds.");
  const from = num(input?.health_from ?? 100), to = num(input?.health_to ?? 0), calls = num(input?.summon_count ?? 0), called = input?.summon_template_id;
  if (!(from > 0 && from <= 100)) errors.push("Phase start must be between 1 and 100 percent.");
  if (!(to >= 0 && to < from)) errors.push("Phase end must be below the phase's start.");
  if (called && !ctx.templateIds.has(num(called))) errors.push("Called creature does not exist.");
  if (!(calls >= 0 && calls <= MAX_CALLED)) errors.push(`Called creatures must be between 0 and ${MAX_CALLED}.`);
  if (called && calls === 0) errors.push("Called creatures must be at least 1 when a creature is picked.");
  if (!(num(input?.summon_health_pct ?? 100) > 0 && num(input?.summon_health_pct ?? 100) <= 10000)) errors.push("Health of called creatures must be between 1 and 10000 percent.");
  if (!(num(input?.rage_pct ?? 100) >= 0 && num(input?.rage_pct ?? 100) <= 10000)) errors.push("Own damage must be between 0 and 10000 percent.");
  const shape = String(input?.area_shape ?? "");
  if (shape && !AREA_SHAPES.includes(shape as any)) errors.push("Area shape is not valid.");
  if (!shape && String(input?.target_mode) === "all") errors.push("Target mode \"all\" needs an area.");
  if (shape) {
    const size = num(input?.area_size), width = num(input?.area_width ?? 0), count = num(input?.area_count ?? 1);
    if (String(input?.target_mode) === "lowest_hp_ally") errors.push("Target mode must pick players, or the creature itself, for an area.");
    if (isAimed(shape as any) && String(input?.target_mode) === "self") errors.push("Target mode must pick a player for a cone or a line.");
    if (!(size > 0) || size > MAX_AREA_YD) errors.push(`Area size must be between 1 and ${MAX_AREA_YD} yards.`);
    if (shape === "ring" && !(width > 0 && width < size)) errors.push("Area width must be above 0 and below the size for a ring: it is the safe middle.");
    if (shape === "cone" && !(width > 0 && width <= 360)) errors.push("Area width must be between 1 and 360 degrees for a cone.");
    if (shape === "line" && !(width > 0)) errors.push("Area width must be above 0 for a line.");
    if (!(count >= 1 && count <= MAX_AREA_COUNT)) errors.push(`Area count must be between 1 and ${MAX_AREA_COUNT}.`);
    for (const [key, label] of [["area_health_pct", "Area damage"], ["area_tick_pct", "Burning damage"]] as const) if (!(num(input?.[key] ?? 0) >= 0 && num(input?.[key] ?? 0) <= 1000)) errors.push(`${label} must be between 0 and 1000 percent.`);
    if (!(num(input?.area_lasts_ms ?? 0) >= 0)) errors.push("Burning time cannot be below 0.");
    if (num(input?.area_lasts_ms ?? 0) > 0 && !(num(input?.area_tick_ms) >= MIN_AREA_TICK_MS)) errors.push(`Burning interval must be at least ${MIN_AREA_TICK_MS} ms.`);
  }
  if (String(input?.warning ?? "").length > MAX_WARNING_LENGTH) errors.push(`Warning must be at most ${MAX_WARNING_LENGTH} letters.`);
  return errors;
}

export interface AbilitySetPlan {
  errors: string[];
  /** Abilities to write, in order, all bound to the template. id 0 = insert. */
  upserts: any[];
  /** Existing abilities of the template that are no longer in the set. */
  deleteIds: number[];
}

export function planAbilitySet(
  templateId: number,
  incoming: unknown,
  existing: Array<{ id: number; template_id: number }>,
  ctx: ValidationContext,
  spellName: (spellId: number) => string | undefined
): AbilitySetPlan {
  if (!ctx.templateIds.has(templateId)) return { errors: ["Creature template does not exist."], upserts: [], deleteIds: [] };
  const list: any[] = Array.isArray(incoming) ? incoming : [];
  const own = new Set(existing.filter((a) => a.template_id === templateId).map((a) => a.id));

  const errors: string[] = [];
  list.forEach((ability, i) => {
    const name = spellName(num(ability?.spell_id)) ?? "no spell";
    for (const error of validateAbility({ ...ability, template_id: templateId }, ctx)) {
      errors.push(`Ability ${i + 1} (${name}): ${error}`);
    }
  });
  if (errors.length) return { errors, upserts: [], deleteIds: [] };

  const upserts = list.map((ability) => ({
    ...ability,
    template_id: templateId,
    id: own.has(num(ability?.id)) ? num(ability.id) : 0,
  }));
  const kept = new Set(upserts.map((a) => a.id).filter(Boolean));
  const deleteIds = [...own].filter((id) => !kept.has(id));
  return { errors: [], upserts, deleteIds };
}

export function validateSpawn(input: any, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  const map = String(input?.map ?? "").replace(".json", "");
  if (!ctx.templateIds.has(num(input?.template_id))) errors.push("Creature template does not exist.");
  if (!ctx.maps.has(map)) errors.push(`Map "${map}" does not exist.`);
  if (!isInt(input?.x) || !isInt(input?.y)) errors.push("Position must be numeric.");
  if (!LAYER_POLICIES.has(String(input?.layer_policy))) errors.push("Layer policy is not valid.");
  if (!MOVEMENT_TYPES.has(String(input?.movement_type))) errors.push("Movement type is not valid.");
  if (num(input?.respawn_max_s) < num(input?.respawn_min_s)) errors.push("Maximum respawn cannot be below minimum respawn.");
  if (String(input?.movement_type) === "wander" && num(input?.wander_radius) <= 0) errors.push("Wander movement needs a wander radius.");

  const pathId = input?.patrol_path_id;
  if (pathId !== null && pathId !== undefined && pathId !== "") {
    const pathMap = ctx.pathIds.get(num(pathId));
    if (pathMap === undefined) errors.push("Patrol path does not exist.");
    else if (pathMap !== map) errors.push("Patrol path belongs to a different map.");
  } else if (String(input?.movement_type) === "patrol") {
    errors.push("Patrol movement needs a patrol path.");
  }
  if (input?.link_group_id && !ctx.linkGroupIds.has(num(input.link_group_id))) errors.push("Link group does not exist.");
  if (input?.pool_id && !ctx.poolIds.has(num(input.pool_id))) errors.push("Spawn pool does not exist.");

  const grid = ctx.navGrids.get(map);
  if (grid && isInt(input?.x) && isInt(input?.y) && !grid.isWalkable(num(input.x), num(input.y))) {
    errors.push("That position is inside collision.");
  }
  return errors;
}

export function validatePatrolPath(input: any, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  const map = String(input?.map ?? "").replace(".json", "");
  if (!ctx.maps.has(map)) errors.push(`Map "${map}" does not exist.`);
  let points = Array.isArray(input?.points) ? input.points : [];
  if (points.length === 0 && input?.points_json !== undefined && input?.points_json !== null && input?.points_json !== "") {
    if (Array.isArray(input.points_json)) points = input.points_json;
    else if (typeof input.points_json === "string") {
      try {
        const parsed = JSON.parse(input.points_json);
        if (Array.isArray(parsed)) points = parsed;
      } catch {
        // Falls through to the length check below.
      }
    }
  }
  if (points.length < 2) errors.push("A patrol path needs at least two points.");
  if (input?.pause_mode !== undefined && !PATROL_PAUSE_MODES.includes(input.pause_mode)) errors.push("Pause mode must be continuous or pause.");
  const badMs = (v: any) => v !== undefined && (!Number.isInteger(num(v)) || num(v) < 0);
  if (badMs(input?.pause_ms)) errors.push("Pause length must be a whole number of milliseconds, 0 or more.");
  if (badMs(input?.end_pause_ms)) errors.push("End pause must be a whole number of milliseconds, 0 or more.");
  const grid = ctx.navGrids.get(map);
  points.forEach((p: any, i: number) => {
    if (!isInt(p?.x) || !isInt(p?.y)) errors.push(`Point ${i + 1} has an invalid position.`);
    else if (grid && !grid.isWalkable(num(p.x), num(p.y))) errors.push(`Point ${i + 1} is inside collision.`);
  });
  return errors;
}

export function validatePool(input: any, ctx: ValidationContext): string[] {
  const errors: string[] = [];
  if (num(input?.max_active) < 1) errors.push("Max active must be at least 1.");
  if (num(input?.rare_chance_pct) < 0 || num(input?.rare_chance_pct) > 100) errors.push("Rare chance must be between 0 and 100.");
  const spacing = input?.spacing;
  if (spacing !== undefined && spacing !== null && spacing !== "" && (!Number.isFinite(Number(spacing)) || Number(spacing) < 0 || Number(spacing) > MAX_POOL_SPACING_YD)) {
    errors.push(`Spacing must be between 0 and ${MAX_POOL_SPACING_YD} yards.`);
  }
  const rare = input?.rare_template_id;
  if (rare !== null && rare !== undefined && rare !== "" && !ctx.templateIds.has(num(rare))) errors.push("Rare template does not exist.");
  return errors;
}

export function validateLinkGroup(input: any): string[] {
  return String(input?.name ?? "").trim() ? [] : ["Link group name is required."];
}

/** Aggro/leash/assist circles the client draws, in pixels. */
export function debugRadii(template: CreatureTemplate, viewerLevel: number, creatureLevel: number, spawn: CreatureSpawn | undefined) {
  const base = template.aggro_radius_override ?? 20;
  const aggroYd = Math.min(45, Math.max(5, base + (creatureLevel - viewerLevel)));
  return {
    aggro: yards(aggroYd),
    assist: yards(template.assist_radius),
    callForHelp: yards(template.call_for_help_radius),
    leash: yards(template.leash_override ?? 60),
    wander: yards(spawn?.wander_radius ?? 0),
  };
}
