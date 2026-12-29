// Crafting: recipes made at stations placed on the maps (a forge, an anvil, ...) or anywhere. A recipe takes materials
// and makes an item. It may belong to a profession, and then needs skill and can raise it; how it is learned is its own:
// everyone knows it, or it comes at a skill, from a trainer or from a recipe item. A craft takes the materials, gives the
// item, raises the skill and gives the experience in one transaction, or does nothing.
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { getIconUrl } from "../modules/spriteSheetManager";
import assetCache from "../services/assetCache";
import { atomically, type Batch } from "../services/batch";
import { rowCache, tableCache } from "../services/datacache";
import playerCache from "../services/playermanager";
import { ORIGINALS, fill, type Activity, type CastStep, type TextKey, type TimingStep, type Words } from "./activities/model";
import { timeWords, waitLeft } from "./activities/waits";
import { RULE_LIMITS } from "./activities/rulesets";
import { activityById } from "./activities/store";
import bags from "./bags";
import { characterIdOf, needCharacterId } from "./characterids";
import { Events } from "./events";
import { setting } from "./gamesettings/store";
import inventory, { wearable } from "./inventory";
import { spareIn, spareOf } from "./spare";
import { Refused, professionById, raise, skillIn, type Profession } from "./professions";
import { capOf, colorAt, readGains, type Color, type Gains } from "./skillrules";
import { makeCraftingTables } from "./craftingtables";
import { stationKind, stationKinds, stationLabel, type StationType } from "./stationkinds";
import { gainXp, type XpOutcome } from "./xpgain";
import { atLevelLimit } from "./xpshown";

export { stationLabel, type StationType };

export const MATERIALS_MAX = 8;
export const QUANTITY_MAX = 999;
export const CRAFT_COUNT_MAX = 100;
export const NAME_MAX = 64;
export const TOOLS_MAX = 4;
/** The longest one craft may take (ms): only guards against nonsense. */
export const CRAFT_MS_MAX = 60_000;
const COST_MAX = 1_000_000_000;

/** How a recipe is learned: everyone knows it, at its skill in its profession, from a trainer, or from a recipe item. */
export const LEARNED_BY = ["known", "skill", "trainer", "item"] as const;
export type LearnedBy = (typeof LEARNED_BY)[number];

export interface Material {
  item: string;
  quantity: number;
}

export interface Recipe {
  id: number;
  name: string;
  /** The kind of station it is made at, or empty: anywhere. */
  station: StationType;
  materials: Material[];
  result_item: string;
  result_quantity: number;
  /** The profession it belongs to, or null: then it needs no skill and gives none. */
  profession_id: number | null;
  /** The skill needed to learn it and to make it. */
  required_skill: number;
  learned_by: LearnedBy;
  /** What a trainer asks for it (copper). */
  train_cost: number;
  /** Its own skill gain by color, or null for its profession's. */
  colors: Gains | null;
  /** Items a player must hold to make it. They are not used up, and a worn one counts. */
  tools: string[];
  /** How long one craft takes (ms): 0 for at once. */
  craft_ms: number;
  /** Character experience for each craft, and whether it stops once the recipe is gray to the player. */
  xp: number;
  xp_gray: boolean;
  /** How it is made, or null: as crafting is to begin with. */
  activity_id: number | null;
}

/** A skill gained: what it now is. */
export type SkillGain = { profession: string; skill: number };
export type CraftAnswer = { ok: true; made: number; item: string; skill: SkillGain | null; xp: XpOutcome | null } | { ok: false; message: string };

/** A recipe a player knows, as they are shown it: what they hold of each material, its color at their skill, and how what it makes looks. */
/** `materials` and `craft_ms` are all that a craft takes: what its activity uses up and its other bars too. `level`: the least it needs. */
export type OfferedRecipe = Recipe & { level: number; underLevel: boolean; have: number[]; missingTools: string[]; canMake: boolean; color: Color | null; profession: string | null; iconUrl: string | null; quality: string };

const lite = () => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
const lower = (value: unknown) => String(value ?? "").toLowerCase();
/** A station in a text: "a Forge", "an Anvil". */
const called = (label: string) => `${/^[aeiou]/i.test(label) ? "an" : "a"} ${label}`;

/** Makes the crafting tables. False when they could not be made: crafting is off until they are. */
export async function ensureCraftingSchema(): Promise<boolean> {
  try {
    await makeCraftingTables(query, lite() ? "sqlite" : "mysql");
    try {
      await query(`INSERT ${lite() ? "OR IGNORE" : "IGNORE"} INTO permission_types (name) VALUES ('tools.profession_editor')`);
    } catch {
      // no permission_types table: nothing lists them
    }
    return true;
  } catch (error) {
    log.warn(`[Crafting] The crafting tables could not be made, so nothing can be crafted: ${error}`);
    return false;
  }
}

const listIn = (text: unknown): any[] | null => {
  try {
    const parsed = JSON.parse(String(text ?? "[]"));
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return null;
  }
};

function recipeFromRow(row: any): Recipe | null {
  const materials = listIn(row.materials);
  if (!materials) return null;
  let colors: Gains | null = null;
  if (row.colors) {
    try {
      const read = readGains(JSON.parse(String(row.colors)));
      if (read.ok) colors = read.gains;
    } catch {
      // unreadable: the profession's
    }
  }
  return {
    id: Number(row.id),
    name: String(row.name),
    station: String(row.station ?? ""),
    materials: materials.map((m: any) => ({ item: String(m?.item ?? ""), quantity: Math.trunc(Number(m?.quantity) || 0) })),
    result_item: String(row.result_item),
    result_quantity: Math.trunc(Number(row.result_quantity) || 1),
    profession_id: Number(row.profession_id) || null,
    required_skill: Math.trunc(Number(row.required_skill) || 0),
    learned_by: LEARNED_BY.includes(row.learned_by) ? row.learned_by : "known",
    train_cost: Math.trunc(Number(row.train_cost) || 0),
    colors,
    tools: (listIn(row.tools) ?? []).map(String),
    craft_ms: Math.trunc(Number(row.craft_ms) || 0),
    xp: Math.trunc(Number(row.xp) || 0),
    xp_gray: Boolean(Number(row.xp_gray ?? 1)),
    activity_id: Number(row.activity_id) || null,
  };
}

const COLUMNS = ["name", "station", "materials", "result_item", "result_quantity", "profession_id", "required_skill", "learned_by", "train_cost", "colors", "tools", "craft_ms", "xp", "xp_gray", "activity_id"] as const;

const recipeRows = tableCache<Recipe>("crafting_recipes", async () => {
  const found = ((await query(`SELECT id, ${COLUMNS.join(", ")} FROM crafting_recipes`)) as any[]) || [];
  return found.map(recipeFromRow).filter((recipe): recipe is Recipe => recipe !== null);
});

/** Every recipe, by name. The same list for everyone until one is changed: only to be read. */
export const recipes = recipeRows.view((list) => [...list].sort((a, b) => a.name.localeCompare(b.name)));

/** Reads the recipes again: after the editor saved or deleted one. */
export async function forgetRecipes(): Promise<void> {
  await recipeRows.drop();
}

export async function recipeById(id: unknown): Promise<Recipe | null> {
  return Number.isInteger(Number(id)) ? recipeRows.find((recipe) => recipe.id === Number(id)) : null;
}

/** Writes a recipe the editor sent (see readRecipe), a new one with `id` null. Answers its id, or null when it was not kept. */
export async function storeRecipe(id: number | null, recipe: Omit<Recipe, "id">, by: string): Promise<number | null> {
  const values = [
    recipe.name, recipe.station, JSON.stringify(recipe.materials), recipe.result_item, recipe.result_quantity, recipe.profession_id, recipe.required_skill,
    recipe.learned_by, recipe.train_cost, recipe.colors ? JSON.stringify(recipe.colors) : null, JSON.stringify(recipe.tools), recipe.craft_ms, recipe.xp, Number(recipe.xp_gray), recipe.activity_id ?? null, Date.now(), by,
  ];
  const columns = [...COLUMNS, "updated_at", "updated_by"];
  try {
    if (id === null) await query(`INSERT INTO crafting_recipes (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, values);
    else await query(`UPDATE crafting_recipes SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`, [...values, id]);
  } finally {
    await forgetRecipes();
  }
  return id ?? (await recipes()).find((other) => lower(other.name) === lower(recipe.name))?.id ?? null;
}

const items = async () => ((await assetCache.get("items")) as Item[]) || [];

/** A recipe as the editor sends it, checked: the recipe to save (items by their own spelling), or why not. */
export async function readRecipe(raw: any): Promise<{ ok: true; recipe: Omit<Recipe, "id"> } | { ok: false; message: string }> {
  const refuse = (message: string) => ({ ok: false as const, message });
  const name = String(raw?.name ?? "").trim();
  if (!name) return refuse("A recipe needs a name.");
  if (name.length > NAME_MAX) return refuse(`A recipe's name is ${NAME_MAX} characters at most.`);
  const station = String(raw?.station ?? "");
  if (station && !(await stationKind(station))) return refuse("That is not a crafting station.");
  const hasProfession = raw?.profession_id !== null && raw?.profession_id !== undefined && raw?.profession_id !== "";
  const profession = hasProfession ? await professionById(raw.profession_id) : null;
  if (hasProfession && !profession) return refuse("That profession does not exist.");
  if (!station && !profession) return refuse("A recipe made anywhere needs a profession.");
  // None: it is made as crafting is to begin with.
  const activity = raw?.activity_id ? await activityById(raw.activity_id) : null;
  if (raw?.activity_id && !activity) return refuse("That activity does not exist.");
  if (activity && activity.where !== "station") return refuse(`${activity.name} is not done at stations.`);
  if (activity && profession && !profession.activities.includes(activity.id)) return refuse(`${profession.name} does not have ${activity.name}.`);
  const learnedBy = raw?.learned_by as LearnedBy;
  if (!LEARNED_BY.includes(learnedBy)) return refuse("Pick how the recipe is learned.");
  if (!profession && learnedBy === "trainer") return refuse("A recipe learned from a trainer needs a profession.");
  if (!profession && learnedBy === "skill") return refuse("A recipe known at a skill level needs a profession.");
  if (profession && learnedBy === "known") return refuse("Everyone knows it only works without a profession.");
  const skill = profession ? Number(raw?.required_skill ?? 0) : 0;
  if (!Number.isInteger(skill) || skill < 0) return refuse("The required skill is not a whole number.");
  if (profession) {
    const reach = capOf(profession.ranks, profession.ranks.length);
    if (skill > reach) return refuse(`${profession.name} only reaches ${reach} skill.`);
  }
  const cost = learnedBy === "trainer" ? Number(raw?.train_cost ?? 0) : 0;
  if (!Number.isInteger(cost) || cost < 0 || cost > COST_MAX) return refuse("What a trainer asks is not an amount of coin.");
  let colors: Gains | null = null;
  if (profession && raw?.colors) {
    const read = readGains(raw.colors);
    if (!read.ok) return refuse(read.message);
    colors = read.gains;
  }
  const craftMs = Number(raw?.craft_ms ?? 0);
  if (!Number.isInteger(craftMs) || craftMs < 0 || craftMs > CRAFT_MS_MAX) return refuse(`A craft takes 0 to ${CRAFT_MS_MAX / 1000} seconds.`);
  const xp = Number(raw?.xp ?? 0);
  if (!Number.isInteger(xp) || xp < 0 || xp > RULE_LIMITS.xp) return refuse(`Experience is a whole number from 0 to ${RULE_LIMITS.xp}.`);
  const given = Array.isArray(raw?.materials) ? raw.materials : [];
  if (given.length < 1 || given.length > MATERIALS_MAX) return refuse(`A recipe needs 1 to ${MATERIALS_MAX} materials.`);
  const known = await items();
  const itemNamed = (value: unknown) => known.find((item) => lower(item.name) === lower(String(value ?? "").trim()));
  const materials: Material[] = [];
  for (const entry of given) {
    const item = itemNamed(entry?.item);
    if (!item) return refuse(`There is no item named ${String(entry?.item ?? "").trim()}.`);
    const quantity = Number(entry?.quantity);
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_MAX) return refuse(`Each material is 1 to ${QUANTITY_MAX}.`);
    if (materials.some((m) => lower(m.item) === lower(item.name))) return refuse(`${item.name} is in the recipe twice.`);
    materials.push({ item: item.name, quantity });
  }
  const tools: string[] = [];
  const givenTools = Array.isArray(raw?.tools) ? raw.tools : [];
  if (givenTools.length > TOOLS_MAX) return refuse(`A recipe needs at most ${TOOLS_MAX} tools.`);
  for (const given of givenTools) {
    const item = itemNamed(given);
    if (!item) return refuse(`There is no item named ${String(given ?? "").trim()}.`);
    if (tools.includes(item.name)) return refuse(`${item.name} is in the tools twice.`);
    tools.push(item.name);
  }
  const result = itemNamed(raw?.result_item);
  if (!result) return refuse(`There is no item named ${String(raw?.result_item ?? "").trim()}.`);
  const resultQuantity = Number(raw?.result_quantity);
  if (!Number.isInteger(resultQuantity) || resultQuantity < 1 || resultQuantity > QUANTITY_MAX) return refuse(`A recipe makes 1 to ${QUANTITY_MAX}.`);
  return {
    ok: true,
    recipe: {
      name, station, materials, result_item: result.name, result_quantity: resultQuantity,
      profession_id: profession?.id ?? null, required_skill: skill, learned_by: learnedBy, train_cost: cost, colors, tools, craft_ms: craftMs, xp, xp_gray: raw?.xp_gray !== false,
      activity_id: activity?.id ?? null,
    },
  };
}

// The recipes each character has learned (ids), held under their name.
const learnedRows = rowCache<number[]>("crafting_known", async (username) => {
  const characterId = await characterIdOf(String(username));
  if (characterId === null) return [];
  const found = ((await query("SELECT recipe_id FROM crafting_known WHERE character_id = ?", [characterId])) as any[]) || [];
  return found.map((row) => Number(row.recipe_id));
}, { perPlayer: true });

const { name: _crafting, ...plain } = ORIGINALS.crafting;

/** How a recipe is made. One that names no activity is made as crafting is to begin with. */
export async function craftActivity(recipe: Pick<Recipe, "activity_id">): Promise<Activity> {
  const own = recipe.activity_id === null ? null : await activityById(recipe.activity_id);
  return own ?? { ...plain, id: 0, name: ORIGINALS.crafting.name, builtin: "crafting" };
}

/** The bars of making a recipe once: cast bars that take no time are left out. */
export const craftSteps = (activity: Activity, recipe: Pick<Recipe, "name" | "craft_ms">): Array<CastStep | TimingStep> =>
  activity.steps.flatMap((step): Array<CastStep | TimingStep> => {
    if (step.kind === "line") return [];
    const text = fill(step.text, { recipe: recipe.name, verb: activity.verb });
    if (step.kind === "timing") return [{ ...step, text }];
    const ms = step.recipe_time ? recipe.craft_ms : step.ms;
    return ms > 0 ? [{ ...step, text, ms }] : [];
  });

const textOf = (activity: Pick<Activity, "texts" | "verb">, key: TextKey, words: Words = {}) => fill(activity.texts[key], { verb: activity.verb, ...words });

/** What one craft takes: the materials, and what the activity uses up. */
function takenBy(recipe: Recipe, activity: Activity): Material[] {
  const taken = new Map(recipe.materials.map(({ item, quantity }) => [lower(item), { item, quantity }]));
  for (const { item, quantity } of activity.uses) taken.set(lower(item), { item, quantity: quantity + (taken.get(lower(item))?.quantity ?? 0) });
  return [...taken.values()];
}

/** Why a player's professions keep them from a recipe (to learn it, or to make it), or null when they do not. */
export async function cannotLearn(username: string, recipe: Pick<Recipe, "profession_id" | "required_skill">, activity: Pick<Activity, "texts" | "verb"> = ORIGINALS.crafting): Promise<string | null> {
  if (recipe.profession_id === null) return null;
  const profession = await professionById(recipe.profession_id);
  if (!profession) return "The profession of that recipe no longer exists.";
  const skill = await skillIn(username, profession.id);
  if (skill === null) return textOf(activity, "profession", { profession: profession.name });
  return skill < recipe.required_skill ? textOf(activity, "skill", { profession: profession.name, skill: recipe.required_skill }) : null;
}

/** Whether a player knows a recipe: one everyone knows, one that comes at their skill, or one they learned and still have the profession for. */
export async function knows(username: string, recipe: Pick<Recipe, "id" | "learned_by" | "profession_id" | "required_skill">): Promise<boolean> {
  if (recipe.learned_by === "known") return true;
  const skill = await skillIn(username, recipe.profession_id);
  if (recipe.learned_by === "skill") return skill !== null && skill >= recipe.required_skill;
  if (recipe.profession_id !== null && skill === null) return false;
  return ((await learnedRows.get(lower(username))) ?? []).includes(recipe.id);
}

/** Notes, in a batch, that a player has learned a recipe. */
export async function learn(batch: Batch, username: string, recipeId: number): Promise<void> {
  const name = lower(username);
  const characterId = await needCharacterId(name);
  batch.add({ sql: `INSERT ${lite() ? "OR IGNORE" : "IGNORE"} INTO crafting_known (character_id, recipe_id) VALUES (?, ?)`, values: [characterId, recipeId] });
  batch.kept(() => learnedRows.drop(name));
}

/** Recipes a player knows, as they are shown them. */
async function offered(username: string, wanted: (recipe: Recipe) => boolean): Promise<OfferedRecipe[]> {
  const held = new Map<string, Promise<number>>();
  const heldOf = (item: string) => {
    if (!held.has(item)) held.set(item, spareOf(username, item));
    return held.get(item)!;
  };
  const list: OfferedRecipe[] = [], level = levelOf(username);
  const definitions = new Map((await items()).map((item) => [lower(item.name), item]));
  for (const recipe of await recipes()) {
    if (!wanted(recipe) || !(await knows(username, recipe))) continue;
    const profession = await professionById(recipe.profession_id);
    const activity = await craftActivity(recipe), materials = takenBy(recipe, activity), underLevel = activity.level > level;
    const have = await Promise.all(materials.map((m) => heldOf(m.item)));
    const missingTools = await lacking(username, recipe);
    const skill = profession ? (await skillIn(username, profession.id)) ?? 0 : 0;
    const result = definitions.get(lower(recipe.result_item));
    list.push({
      ...recipe, materials, craft_ms: craftSteps(activity, recipe).reduce((sum, step) => sum + (step.kind === "cast" ? step.ms : 0), 0), level: activity.level, underLevel, have, missingTools,
      canMake: !underLevel && missingTools.length === 0 && skill >= recipe.required_skill && materials.every((m, i) => have[i]! >= m.quantity),
      color: profession ? colorAt(recipe.colors ?? profession.gains, recipe.required_skill, skill) : null,
      profession: profession?.name ?? null,
      iconUrl: getIconUrl(result?.icon ?? null), quality: result?.quality ?? "common",
    });
  }
  return list;
}

/** The tools of a recipe a player does not hold. */
async function lacking(username: string, recipe: Recipe): Promise<string[]> {
  const held = await Promise.all(recipe.tools.map(async (tool) => ((await inventory.find(username, { name: tool, quantity: 0 })) ?? []).length > 0));
  return recipe.tools.filter((_, at) => !held[at]);
}

/** The recipes a player knows that are made at `station`. */
export const recipesAt = (username: string, station: StationType): Promise<OfferedRecipe[]> => offered(username, (recipe) => recipe.station === station);

/** Every recipe a player knows. */
export const knownRecipes = (username: string): Promise<OfferedRecipe[]> => offered(username, () => true);

/** How many free slots of the bags making `quantity` of `item` takes: a slot a copy for worn equipment. */
async function slotsFor(username: string, item: Item, quantity: number): Promise<number> {
  if (wearable(item)) return quantity;
  const held = (await inventory.find(username, { name: item.name, quantity: 0 })) ?? [];
  return held.length > 0 ? 0 : 1;
}

type Ready = { recipe: Recipe; result: Item; profession: Profession | null; activity: Activity };
const levelOf = (name: string) => Number(playerCache.getByUsername(name)?.stats?.level) || 1;

/** Whether a player can make `times` of a recipe at `station` now (empty for a recipe made anywhere), or why not. Their reach is the caller's to ask. */
export async function cannotCraft(username: string, recipeId: unknown, station: unknown, times = 1, plays?: Activity): Promise<({ ok: true } & Ready) | { ok: false; message: string }> {
  const name = lower(username);
  const refuse = (message: string) => ({ ok: false as const, message });
  const recipe = await recipeById(recipeId);
  if (!recipe) return refuse(ORIGINALS.crafting.texts.gone);
  const activity = plays ?? (await craftActivity(recipe));
  const wait = waitLeft(name, activity.id);
  if (wait) return refuse(textOf(activity, "waiting", { time: timeWords(wait) }));
  if (recipe.station && recipe.station !== station) return refuse(textOf(activity, "place", { station: called(await stationLabel(recipe.station)) }));
  const unskilled = await cannotLearn(name, recipe, activity);
  if (unskilled) return refuse(unskilled);
  if (!(await knows(name, recipe))) return refuse(textOf(activity, "unknown"));
  if (activity.level > levelOf(name)) return refuse(textOf(activity, "level", { level: activity.level }));
  const result = (await items()).find((i) => lower(i.name) === lower(recipe.result_item));
  if (!result) return refuse("That recipe makes nothing there is.");
  const [tool] = await lacking(name, recipe);
  if (tool) return refuse(textOf(activity, "tool", { tool }));
  for (const { item, quantity } of takenBy(recipe, activity)) {
    if ((await spareOf(name, item)) < quantity * times) return refuse(textOf(activity, "uses", { item }));
  }
  // Room is looked at before the batch, as a vendor does (no slot a used-up material frees is counted).
  const carried = ((await inventory.get(name)) as any[]) ?? [];
  if (carried.length + (await slotsFor(name, result, recipe.result_quantity * times)) > (await bags.capacity(name))) return refuse(textOf(activity, "full"));
  return { ok: true, activity, recipe, result, profession: await professionById(recipe.profession_id) };
}

/**
 * Makes `count` of a recipe at `station`: the materials taken, the item given and the skill gained in one transaction, or
 * nothing. Each of the count has its own try for skill, by `roll` (0 up to 1) when one is given.
 */
export async function craft(username: string, recipeId: unknown, count: unknown, station: unknown, roll?: number, plays?: Activity): Promise<CraftAnswer> {
  const name = lower(username);
  const times = Number(count);
  if (!Number.isInteger(times) || times < 1 || times > CRAFT_COUNT_MAX) return { ok: false, message: "That is not an amount." };
  const ready = await cannotCraft(name, recipeId, station, times, plays);
  if (!ready.ok) return ready;
  const { recipe, result, profession, activity } = ready;
  const made = recipe.result_quantity * times;
  let skill: SkillGain | null = null;
  let xp: XpOutcome | null = null;
  const level = levelOf(name);
  const gains = profession && (recipe.colors ?? profession.gains);

  try {
    await atomically([name], async (batch) => {
      for (const tool of recipe.tools) if (!(await inventory.heldIn(batch, name, tool))) throw new Refused(textOf(activity, "tool", { tool }));
      for (const { item, quantity } of takenBy(recipe, activity)) {
        const need = quantity * times;
        if ((await spareIn(batch, name, item)) < need) throw new Refused(textOf(activity, "uses", { item }));
        await inventory.remove(name, { name: item, quantity: need }, batch);
      }
      await inventory.add(name, { name: result.name, quantity: made }, batch);
      // what was gray before the craft gives nothing for any of the count
      const gray = recipe.xp_gray && gains && colorAt(gains, recipe.required_skill, (await skillIn(name, profession!.id)) ?? 0) === "gray";
      if (gains) {
        for (let i = 0; i < times; i++) skill = (await raise(batch, name, profession!.id, gains, recipe.required_skill, roll)) ?? skill;
      }
      if (!gray && !atLevelLimit(level)) xp = await gainXp(name, recipe.xp * times, level, batch);
    });
  } catch (error) {
    if (error instanceof Refused) return { ok: false, message: error.message };
    log.error(`[Crafting] ${name} could not make ${recipe.name}: ${error}`);
    return { ok: false, message: textOf(activity, "failed") };
  }
  listener.emit(Events.ITEM_CRAFTED, { username: name, recipe: recipe.name, item: result.name, quantity: made, profession: profession?.name ?? null });
  listener.emit(Events.ACTIVITY_COMPLETED, { player: playerCache.getByUsername(name) ?? { username: name }, activity: activity.name, profession: profession?.name ?? null, items: [{ item: result.name, quantity: made }] });
  return { ok: true, made, item: result.name, skill, xp };
}

// ------------------------------------------------------------------ stations

/** A crafting station placed on a map (px). */
export interface StationSpot {
  x: number;
  y: number;
  station: StationType;
}

const mapKey = (map: unknown) => String(map ?? "").replaceAll(".json", "");

/** A map's station spots as stored, read: anything that cannot be read is left out. */
export function readSpots(raw: unknown): StationSpot[] {
  let list: unknown = raw;
  if (typeof raw === "string") {
    try {
      list = JSON.parse(raw);
    } catch {
      return [];
    }
  }
  if (!Array.isArray(list)) return [];
  return list
    .filter((spot: any) => Number.isFinite(spot?.x) && Number.isFinite(spot?.y) && typeof spot?.station === "string" && spot.station !== "")
    .map((spot: any) => ({ x: Math.round(spot.x), y: Math.round(spot.y), station: spot.station }));
}

const spotRows = tableCache<{ map: string; spots: StationSpot[] }>("crafting_station_spots", async () => {
  const found = ((await query("SELECT map, spots FROM crafting_station_spots")) as any[]) || [];
  return found.map((row) => ({ map: mapKey(row.map), spots: readSpots(row.spots) }));
});

/** The stations placed on a map, but for those of a kind there is no more. */
export async function stationsOn(map: unknown): Promise<StationSpot[]> {
  const name = mapKey(map);
  if (!name) return [];
  const spots = (await spotRows.find((row) => row.map === name))?.spots ?? [];
  const known = new Set((await stationKinds()).map((kind) => kind.id));
  return spots.filter((spot) => known.has(spot.station));
}

/** The maps a kind of station stands on. */
export async function mapsWithStation(station: StationType): Promise<string[]> {
  return (await spotRows.filter((row) => row.spots.some((spot) => spot.station === station))).map((row) => row.map).sort();
}

/** Reads the stations again: after the editor placed some. */
export async function forgetStations(): Promise<void> {
  await spotRows.drop();
}

/** How far (px) from a station a player may stand and still use it: the craftStationRange game setting. */
export const stationRange = (): number => setting("craftStationRange");

/** Why a player cannot use a station of the kind `station` now, or null when they can. */
export async function cannotUseStation(who: any, stations: StationSpot[], station: unknown, activity: Pick<Activity, "texts" | "verb"> = ORIGINALS.crafting): Promise<string | null> {
  const kind = await stationKind(station);
  if (!kind) return "That is not a crafting station.";
  if (who?.isDead || who?.isGhost) return textOf(activity, "dead");
  const position = who?.location?.position;
  const [x, y] = typeof position === "string" ? position.split(",").map(Number) : [Number(position?.x), Number(position?.y)];
  const near = stations.some((spot) => spot.station === kind.id && Math.hypot(spot.x - x, spot.y - y) <= stationRange());
  if (near) return null;
  return textOf(activity, "far", { station: called(kind.label) });
}
