// The profession editor: recipes (what each takes and makes, where it is made, whether it must be learned), the options of
// the item a recipe makes (sellable, binding), the recipe item that teaches a recipe to be learned, and the crafting
// stations placed on the map the admin stands on. The professions, activities, rule sets, gathering areas and kinds of
// station it also edits are saved by the files in editors/.
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { getIconUrl } from "../modules/spriteSheetManager";
import assetCache from "../services/assetCache";
import { CRAFT_MS_MAX, MATERIALS_MAX, QUANTITY_MAX, TOOLS_MAX, forgetRecipes, forgetStations, readRecipe, recipeById, recipes, stationsOn, storeRecipe, type Recipe, type StationSpot } from "./crafting";
import { BINDINGS, bindingOf, isSellable, type Binding } from "./itembinding";
import { saveItem } from "./itemeditor";
import { deleteProfession, professionViews, saveProfession, type ProfessionView } from "./editors/professionrecords";
import type { Outcome } from "./editors/records";
import { addActivity, activityViews, deleteActivity, removeActivity, resetActivity, saveActivity, splitActivity, type ActivityView } from "./editors/activityrecords";
import { AREA_LIMITS, deleteArea, saveArea, tryArea, type AreaInput } from "./editors/arearecords";
import { deleteRule, ruleViews, saveRule, type RuleView, type ZonedMap } from "./editors/rulerecords";
import { characterAnimations, characterSprites, type AnimationChoice } from "./activities/animations";
import { BLANK, LIMITS as ACTIVITY_LIMITS, TEXT_KEYS } from "./activities/model";
import { RULE_LIMITS } from "./activities/rulesets";
import { deleteStationKind, saveStationKind, stationKindViews, type StationKindView } from "./editors/stationrecords";
import { allAreas, areasReady, DEFAULT_SIZE } from "./gathering/areas";
import type { GatherArea } from "./gathering/types";
import permissions from "./permissions";
import { primaryMax } from "./professions";
import { DEFAULT_GAINS, DEFAULT_RANKS, SKILL_LIMITS, type Gains, type Rank } from "./skillrules";
import { STATION_LIMITS, stationKind } from "./stationkinds";

/** The tool's own permission and the wildcards over it, as the other editors have theirs. */
export const EDITOR_PERMISSIONS = ["tools.profession_editor", "tools.*", "server.admin", "server.*"];
export const DENIED = "You don't have permission to use the profession editor.";
/** The furthest from the corner of a map (px) a station is put: as far as a mailbox. */
export const COORDINATE_MAX = 1_000_000;

const lower = (value: unknown) => String(value ?? "").toLowerCase();
const mapName = (map: unknown) => String(map ?? "").replaceAll(".json", "");

// -------------------------------------------------------------- permission

/** Admins, and anyone holding the tool's permission: the stored permissions, asked on every packet. */
export async function canUseEditor(admin: any): Promise<boolean> {
  if (!admin?.username || admin.isGuest) return false;
  if (admin.isAdmin) return true;
  const held = String((await permissions.get(admin.username)) || "").split(",").map((p) => p.trim()).filter(Boolean);
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

/** Whether a player could have the editor open, from the permissions copied at login: who is told to reload. */
export function mayHaveEditorOpen(player: any): boolean {
  if (player?.isAdmin) return true;
  const held: string[] = Array.isArray(player?.permissions) ? player.permissions : [];
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

// ------------------------------------------------------------------ the data

/** A recipe as the editor shows it: with the options of the item it makes and the items that teach it. */
export type RecipeView = Recipe & { result_sellable: boolean; result_binding: Binding; recipe_items: string[] };

export interface EditorData {
  /** The map the admin is on: the one whose stations the editor places. */
  here: string;
  recipes: RecipeView[];
  /** The stations on the map the admin is on. */
  stations: StationSpot[];
  /** The kinds of station there are, each with the maps it stands on. */
  stationKinds: StationKindView[];
  professions: ProfessionView[];
  activities: ActivityView[];
  rules: RuleView[];
  /** The gathering areas of every map. */
  areas: GatherArea[];
  /** Areas can be saved: their table is there. */
  readyAreas: boolean;
  /** The animations a step can play, and the character to show them on. */
  animations: AnimationChoice[];
  character: Awaited<ReturnType<typeof characterSprites>>;
  /** The name of every item, to pick materials, results and recipe items from. */
  items: string[];
  /** The icon of every item that has one, by its name. */
  itemIcons: Record<string, string>;
  /** The items that do not sell, or bind: every other item sells and does not bind. */
  itemOptions: { name: string; sellable: boolean; binding: Binding }[];
  /** Every creature, to pick those a rule set on dead ones is for. */
  creatures: CreatureChoice[];
  /** The consumables that could teach a recipe (not the home item). */
  consumables: string[];
  /** The sprites and icons of the asset server, to pick a station's look and a profession's icon from. */
  sprites: Picture[];
  icons: Picture[];
  /** How many primary professions a player can have: a game setting, shown by the professions. */
  primaryMax: number;
  /** What a new profession is filled in with. */
  defaults: { ranks: Rank[]; gains: Gains; areaSize: number };
  /** What each text of an activity says when it is left empty, in the order they are shown. */
  activityTexts: Array<{ key: string; text: string }>;
  limits: {
    materialsMax: number; quantityMax: number; coordinateMax: number; toolsMax: number; craftMsMax: number; ranksMax: number;
    stationSizeMin: number; stationSizeMax: number;
    activity: typeof ACTIVITY_LIMITS; rule: typeof RULE_LIMITS; area: typeof AREA_LIMITS;
  };
}

/** A picture of the asset server to pick: its name, and where it is served. */
export interface Picture { name: string; image: string | null }

/** A creature to pick: its type, and the levels it can have. */
export interface CreatureChoice { id: number; name: string; type: string; from: number; to: number }

/** What the server knows of the world, given by whoever calls: the receiver. */
export interface EditorWorld {
  /** The map the admin is on. */
  here: string;
  /** Whether there is such a map. */
  isMap(map: string): Promise<boolean>;
  npcs(): Promise<Npc[]>;
  creatures(): Promise<CreatureChoice[]>;
  /** Every map, with its zones. */
  maps(): Promise<ZonedMap[]>;
  sprites(): Promise<Picture[]>;
  icons(): Promise<Picture[]>;
  /** Where the nodes of an area would stand at once, or null when its map has no collision data. */
  preview(map: string, area: AreaInput): Promise<Array<{ x: number; y: number }> | null>;
}

export type EditorAnswer =
  | { kind: "data"; data: EditorData }
  | { kind: "preview"; spots: Array<{ x: number; y: number }>; wanted: number; note: string | null }
  | {
    kind: "result"; ok: boolean; errors: string[]; notes: string[]; denied?: boolean; data: EditorData | null;
    /** Which fields are wrong, by their path. */
    fields?: Record<string, string>;
    /** What was saved. */
    id?: number | null;
    /** What an activity plays by changed: the areas are read again and players are sent the marked tiles, here and on every other game server. */
    played?: boolean;
    /** Something saved or deleted: every other open editor is told. */
    recipesChanged?: boolean;
    /** The maps whose stations changed: everyone on them is sent them again, and the other editors are told. */
    changedMaps?: string[];
    /** A profession was deleted, and the skill of everyone who had it: other game servers drop what they hold of it. */
    skillsGone?: boolean;
  };

const items = async () => ((await assetCache.get("items")) as Item[]) || [];
const teachers = (all: Item[], id: number) => all.filter((item) => item.type === "consumable" && Number(item.teaches_recipe) === id);

export async function buildEditorData(world: EditorWorld): Promise<EditorData> {
  const all = await items();
  const here = mapName(world.here);
  return {
    here,
    recipes: (await recipes()).map((recipe) => {
      const result = all.find((item) => lower(item.name) === lower(recipe.result_item));
      return {
        ...recipe,
        result_sellable: isSellable(result ?? {}),
        result_binding: bindingOf(result ?? {}),
        recipe_items: teachers(all, recipe.id).map((item) => item.name),
      };
    }),
    stations: await stationsOn(here),
    stationKinds: await stationKindViews(),
    professions: await professionViews(await world.npcs()),
    activities: await activityViews(),
    rules: await ruleViews(await world.maps()),
    areas: (await allAreas()).sort((a, b) => a.map.localeCompare(b.map) || a.id - b.id),
    readyAreas: areasReady(),
    animations: await characterAnimations(),
    character: await characterSprites(),
    items: all.map((item) => item.name).sort((a, b) => a.localeCompare(b)),
    itemIcons: Object.fromEntries(all.flatMap((item) => { const url = getIconUrl(item.icon ?? null); return url ? [[item.name, url]] : []; })),
    itemOptions: all.map((item) => ({ name: item.name, sellable: isSellable(item), binding: bindingOf(item) })).filter((item) => !item.sellable || item.binding !== "none"),
    creatures: (await world.creatures()).sort((a, b) => a.name.localeCompare(b.name) || a.id - b.id),
    consumables: all.filter((item) => item.type === "consumable" && !item.teleports_home).map((item) => item.name).sort((a, b) => a.localeCompare(b)),
    sprites: await world.sprites(),
    icons: await world.icons(),
    primaryMax: primaryMax(),
    defaults: { ranks: DEFAULT_RANKS, gains: DEFAULT_GAINS, areaSize: DEFAULT_SIZE },
    activityTexts: TEXT_KEYS.map((key) => ({ key, text: BLANK.texts[key] })),
    limits: {
      materialsMax: MATERIALS_MAX, quantityMax: QUANTITY_MAX, coordinateMax: COORDINATE_MAX, toolsMax: TOOLS_MAX, craftMsMax: CRAFT_MS_MAX,
      ranksMax: SKILL_LIMITS.ranks, stationSizeMin: STATION_LIMITS.sizeMin, stationSizeMax: STATION_LIMITS.sizeMax,
      activity: ACTIVITY_LIMITS, rule: RULE_LIMITS, area: AREA_LIMITS,
    },
  };
}

// ---------------------------------------------------------------- stations

/** The stations an editor sent for a map, each a whole number of px, or why they are refused. */
export async function readStationSpots(raw: unknown): Promise<{ ok: true; spots: StationSpot[] } | { ok: false; message: string }> {
  if (!Array.isArray(raw)) return { ok: false, message: "No stations were sent." };
  const spots: StationSpot[] = [];
  for (const spot of raw) {
    const kind = await stationKind(spot?.station);
    if (!kind) return { ok: false, message: "That is not a crafting station." };
    const x = Math.round(Number(spot?.x));
    const y = Math.round(Number(spot?.y));
    if (spot?.x === null || spot?.y === null || !Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x > COORDINATE_MAX || y > COORDINATE_MAX) {
      return { ok: false, message: `X and Y must be whole numbers from 0 to ${COORDINATE_MAX}.` };
    }
    if (spots.some((other) => other.x === x && other.y === y)) return { ok: false, message: "Another station stands on the same spot." };
    spots.push({ x, y, station: kind.id });
  }
  return { ok: true, spots };
}

// ------------------------------------------------------------------ editor

/** Saves the options of the item a recipe makes, when the editor sent them and they changed. */
async function saveResultOptions(result: Item, data: any): Promise<void> {
  const sellable = data?.result_sellable === undefined ? isSellable(result) : data.result_sellable !== false && data.result_sellable !== 0;
  const binding: Binding = data?.result_binding === undefined ? bindingOf(result) : data.result_binding;
  if (sellable === isSellable(result) && binding === bindingOf(result)) return;
  await saveItem({ ...result, sellable, binding, soulbound: binding === "soulbound" }, result.name);
}

/** Gives a recipe to be learned the item that teaches it: the one picked, or else "Recipe: {name}" made once. */
async function saveRecipeItem(recipe: Recipe, picked: Item | null): Promise<string[]> {
  if (picked) {
    if (Number(picked.teaches_recipe) !== recipe.id) await saveItem({ ...picked, teaches_recipe: recipe.id }, picked.name);
    return [];
  }
  const all = await items();
  if (teachers(all, recipe.id).length > 0) return [];
  const name = `Recipe: ${recipe.name}`;
  if (all.some((item) => lower(item.name) === lower(name))) return [`An item is already called ${name}. Pick a recipe item to teach it.`];
  await saveItem({ name, type: "consumable", quality: "common", description: `Teaches ${recipe.name}.`, sell_price: 1, teaches_recipe: recipe.id }, null);
  return [`Made the item ${name}, which teaches it.`];
}

/** The saves and deletes of the other records, by the end of their packet's name. */
const namesOf = async () => (await items()).map((item) => item.name);

const RECORDS: Record<string, { what: string; run: (data: any, by: string, world: EditorWorld) => Promise<Outcome> }> = {
  SAVE_PROFESSION: { what: "The profession could not be saved.", run: (data, by) => saveProfession(data, by) },
  DELETE_PROFESSION: { what: "The profession could not be deleted.", run: async (data, _by, world) => deleteProfession(data?.id, await world.npcs()) },
  SAVE_ACTIVITY: { what: "The activity could not be saved.", run: async (data, by) => saveActivity(data, by, await namesOf()) },
  RESET_ACTIVITY: { what: "The activity could not be put back.", run: (data, by) => resetActivity(data?.id, by) },
  DELETE_ACTIVITY: { what: "The activity could not be deleted.", run: (data) => deleteActivity(data?.id) },
  ADD_ACTIVITY: { what: "The activity could not be added.", run: (data, by) => addActivity(data, by) },
  REMOVE_ACTIVITY: { what: "The activity could not be taken out.", run: (data, by) => removeActivity(data, by) },
  SPLIT_ACTIVITY: { what: "The activity could not be copied.", run: (data, by) => splitActivity(data, by) },
  SAVE_RULE: { what: "The rule set could not be saved.", run: async (data, by, world) => saveRule(data, by, await namesOf(), await world.maps(), await world.creatures()) },
  DELETE_RULE: { what: "The rule set could not be deleted.", run: async (data, _by, world) => deleteRule(data?.id, await world.maps()) },
  SAVE_AREA: { what: "The area could not be saved.", run: async (data, _by, world) => saveArea(data, world.here, await namesOf()) },
  DELETE_AREA: { what: "The area could not be deleted.", run: (data) => deleteArea(data?.id) },
  SAVE_STATION_KIND: { what: "The station could not be saved.", run: (data, by) => saveStationKind(data, by) },
  DELETE_STATION_KIND: { what: "The station could not be deleted.", run: (data) => deleteStationKind(data?.id) },
};

/** One packet of the editor, after its permission is checked. */
export async function handleEditorPacket(admin: any, type: string, data: any, world: EditorWorld): Promise<EditorAnswer> {
  if (!(await canUseEditor(admin))) return { kind: "result", ok: false, errors: [DENIED], notes: [], denied: true, data: null };
  if (type === "PROFESSION_EDITOR_LIST") return { kind: "data", data: await buildEditorData(world) };
  const refused = async (errors: string[], fields?: Record<string, string>): Promise<EditorAnswer> => ({ kind: "result", ok: false, errors, ...(fields && { fields }), notes: [], data: await buildEditorData(world) });
  if (type === "PROFESSION_EDITOR_PREVIEW_AREA") {
    const tried = await tryArea(data, world.here, await namesOf(), world.preview);
    return tried.ok ? { kind: "preview", spots: tried.spots, wanted: tried.wanted, note: tried.note } : refused([tried.message], tried.fields);
  }
  const done = async (notes: string[], changed: { recipesChanged?: boolean; changedMaps?: string[]; skillsGone?: boolean; id?: number | null; played?: boolean }): Promise<EditorAnswer> =>
    ({ kind: "result", ok: true, errors: [], notes, data: await buildEditorData(world), ...changed });

  if (type === "PROFESSION_EDITOR_SAVE_RECIPE") {
    const id = data?.id === undefined || data?.id === null || data?.id === "" ? null : Number(data.id);
    if (id !== null && !(await recipeById(id))) return refused(["That recipe does not exist."]);
    const read = await readRecipe(data);
    if (!read.ok) return refused([read.message]);
    const recipe = read.recipe;
    if ((await recipes()).some((other) => other.id !== id && lower(other.name) === lower(recipe.name))) return refused([`Another recipe is called ${recipe.name}.`]);
    if (data?.result_binding !== undefined && !BINDINGS.includes(data.result_binding)) return refused(["Binding is not valid."]);
    const all = await items();
    const pickedName = String(data?.recipe_item ?? "").trim();
    const taught = recipe.learned_by === "item";
    const picked = taught && pickedName ? all.find((item) => lower(item.name) === lower(pickedName)) ?? null : null;
    if (taught && pickedName) {
      if (!picked) return refused([`There is no item named ${pickedName}.`]);
      if (picked.type !== "consumable" || picked.teleports_home) return refused(["The recipe item must be a consumable."]);
    }

    let savedId: number | null = null;
    try {
      savedId = await storeRecipe(id, recipe, admin.username);
    } catch (error) {
      log.error(`[Crafting] The recipe ${recipe.name} could not be saved: ${error}`);
    }
    const saved = savedId === null ? null : await recipeById(savedId);
    if (!saved) return refused(["The recipe could not be saved."]);

    const notes: string[] = [];
    try {
      const result = (await items()).find((item) => lower(item.name) === lower(recipe.result_item));
      if (result) await saveResultOptions(result, data);
      if (taught) notes.push(...(await saveRecipeItem(saved, picked)));
    } catch (error) {
      log.error(`[Crafting] The items of the recipe ${saved.name} could not be saved: ${error}`);
      notes.push("The recipe was saved, but its items could not be.");
    }
    log.info(`[Crafting] ${admin.username} saved the recipe ${saved.name}.`);
    return done(notes, { recipesChanged: true });
  }

  if (type === "PROFESSION_EDITOR_DELETE_RECIPE") {
    const recipe = await recipeById(data?.id);
    if (!recipe) return refused(["That recipe does not exist."]);
    try {
      await query("DELETE FROM crafting_known WHERE recipe_id = ?", [recipe.id]);
      await query("DELETE FROM crafting_recipes WHERE id = ?", [recipe.id]);
    } catch (error) {
      log.error(`[Crafting] The recipe ${recipe.name} could not be deleted: ${error}`);
      return refused(["The recipe could not be deleted."]);
    } finally {
      await forgetRecipes();
    }
    log.info(`[Crafting] ${admin.username} deleted the recipe ${recipe.name}.`);
    return done([], { recipesChanged: true });
  }

  if (type === "PROFESSION_EDITOR_SAVE_STATIONS") {
    const map = mapName(data?.map);
    if (!map) return refused(["Pick a map."]);
    if (!(await world.isMap(map))) return refused([`There is no map called ${map}.`]);
    const read = await readStationSpots(data?.stations);
    if (!read.ok) return refused([read.message]);
    const spots = JSON.stringify(read.spots);
    try {
      await query("INSERT INTO crafting_station_spots (map, spots) VALUES (?, ?) ON DUPLICATE KEY UPDATE spots = ?", [map, spots, spots]);
    } catch (error) {
      log.error(`[Crafting] The stations of ${map} could not be saved: ${error}`);
      return refused(["The stations could not be saved."]);
    } finally {
      await forgetStations();
    }
    log.info(`[Crafting] ${admin.username} placed ${read.spots.length} station(s) on ${map}.`);
    return done(read.spots.length === 0 ? ["It has no station now."] : [], { changedMaps: [map] });
  }

  const action = type.replace("PROFESSION_EDITOR_", "");
  const record = RECORDS[action];
  if (!record) return refused([`Unknown request ${type}.`]);
  let outcome: Outcome;
  try {
    outcome = await record.run(data, admin.username, world);
  } catch (error) {
    log.error(`[Crafting] ${record.what} ${error}`);
    return refused([record.what]);
  }
  if (!outcome.ok) return refused([outcome.message], outcome.fields);
  log.info(`[Crafting] ${admin.username}: ${action} ${data?.name ?? data?.label ?? data?.item ?? data?.id ?? data?.activity_id ?? data?.from}.`);
  return done(outcome.notes ?? [], { recipesChanged: true, changedMaps: outcome.maps ?? [], ...(outcome.id !== undefined && { id: outcome.id }), ...(outcome.played && { played: true }), ...(action === "DELETE_PROFESSION" ? { skillsGone: true } : {}) });
}
