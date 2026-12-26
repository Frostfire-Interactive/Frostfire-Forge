import log from "../modules/logger";
import assetCache from "../services/assetCache";
import { getIconUrl, getSpriteUrl } from "../modules/spriteSheetManager";
import permissions from "./permissions";
import classes, { classesReady, STAT_COLUMNS, type CharacterClass, type ClassItem, type ClassSpell } from "./classes";
import { isColor, styleOf, TRANSPARENCY_MAX } from "./bodylook";
import { effectErrors, PASSIVE_TYPES, shapeEffect, TALENT_TYPES, type EffectTypeRule } from "./effectrules";
import { listSprites } from "./creatures/editor";
import { particleList } from "./spelleditor";
import { firstRank } from "./spellranks";
import subclasses, { subclassesReady, type PassiveRule, type Subclass, type SubclassResource } from "./subclasses";
import { shapeTree, TALENT_COLUMNS, TALENT_GATES, TALENT_NAME, TALENT_OPTIONS, TALENT_RANKS, TALENT_ROWS, TALENT_RULES, TALENT_SPELLS, TALENT_TEXT, treeErrors, type TalentTree } from "./talenttree";

/** The tool's own permission and the wildcards over it, as the other editors have theirs. */
export const EDITOR_PERMISSIONS = ["tools.class_editor", "tools.*", "server.admin", "server.*"];
export const DENIED = "You don't have permission to use the class editor.";

/** Column size of classes.name. */
export const NAME_MAX = 45;
export const DESCRIPTION_MAX = 500;
/** The most spells one class learns, and the highest level one can be learned at. */
export const SPELLS_MAX = 50, LEVEL_MAX = 1000;
/** The most starter items one class has, and the most of one item. */
export const ITEMS_MAX = 50, QUANTITY_MAX = 9999;
/** The most subclasses of one class and rules of one passive, and the column sizes of a subclass. */
export const SUBCLASSES_MAX = 20, PASSIVES_MAX = 10, ROLE_MAX = 45, PASSIVE_TEXT_MAX = 500;
/** The most of a resource, and the longest one can last outside combat. */
export const RESOURCE_MAX = 1000, DECAY_MAX = 3600;

/** Limits of a stat, as the editor is sent and held to them. */
export interface NumberRule { label: string; min: number; max: number; hint: string }
export const NUMBER_FIELDS: Record<(typeof STAT_COLUMNS)[number], NumberRule> = {
  max_health: { label: "Health", min: 1, max: 100000, hint: "The health a new character starts with, and its most at level 1." },
  max_stamina: { label: "Stamina", min: 0, max: 100000, hint: "The stamina a new character starts with, and its most at level 1." },
  stat_damage: { label: "Damage", min: 0, max: 10000, hint: "Added to the damage of every hit and every damaging spell." },
  stat_healing: { label: "Healing", min: 0, max: 10000, hint: "Added to every healing spell. Damage adds nothing to heals." },
  stat_armor: { label: "Armor", min: 0, max: 10000, hint: "Takes away from the damage the character is dealt." },
  stat_critical_chance: { label: "Critical chance", min: 0, max: 100, hint: "Percent chance that a hit is critical." },
  stat_critical_damage: { label: "Critical damage", min: 0, max: 1000, hint: "Percent added to the damage of a critical hit." },
  stat_avoidance: { label: "Avoidance", min: 0, max: 100, hint: "Percent chance that a hit misses the character." },
};

const lower = (s: unknown): string => String(s ?? "").toLowerCase();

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

// ----------------------------------------------------------------- reading

/** A spell as the picker shows it. */
export interface SpellOption { name: string; icon: string | null; description: string; type: string | null }

async function spellOptions(): Promise<SpellOption[]> {
  const list = await assetCache.get("spells");
  return (Array.isArray(list) ? (list as SpellData[]) : [])
    .filter((s) => s?.name)
    .map((s) => ({ name: String(s.name), icon: getSpriteUrl((s as any).icon ?? null), description: String(s.description ?? ""), type: (s as any).type ?? null }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

/** An item as the picker shows it. */
export interface ItemOption { name: string; icon: string | null; description: string; quality: string }

async function itemOptions(): Promise<ItemOption[]> {
  const list = await assetCache.get("items");
  return (Array.isArray(list) ? (list as any[]) : [])
    .filter((i) => typeof i?.name === "string" && i.name)
    .map((i) => ({ name: String(i.name), icon: getIconUrl(i.icon ?? null), description: String(i.description ?? ""), quality: String(i.quality || "common") }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export interface ClassEditorData {
  classes: CharacterClass[];
  spells: SpellOption[];
  items: ItemOption[];
  numbers: Record<string, NumberRule>;
  nameMax: number;
  descriptionMax: number;
  spellsMax: number;
  levelMax: number;
  itemsMax: number;
  quantityMax: number;
  subclasses: Subclass[];
  /** The roles in use, to pick from; any text is one. */
  roles: string[];
  particles: string[];
  passiveTypes: EffectTypeRule[];
  passivesMax: number;
  subclassesMax: number;
  roleMax: number;
  resourceMax: number;
  passiveTextMax: number;
  talentTypes: EffectTypeRule[];
  talentLimits: { rows: number; columns: number; ranks: number; options: number; gates: number; rules: number; spells: number; name: number; text: number };
  /** Pictures a talent can have. */
  icons: { name: string; icon: string | null }[];
  /** False when the classes table could not be made at start: nothing can be saved. */
  ready: boolean;
}

async function particleNames(): Promise<string[]> {
  const list = await assetCache.get("particles");
  return (Array.isArray(list) ? (list as any[]) : []).map((p) => String(p?.name ?? "")).filter(Boolean).sort((a, b) => a.localeCompare(b));
}

export async function buildEditorData(): Promise<ClassEditorData> {
  const under = await subclasses.list();
  return {
    classes: await classes.list(),
    spells: await spellOptions(),
    items: await itemOptions(),
    numbers: NUMBER_FIELDS,
    nameMax: NAME_MAX,
    descriptionMax: DESCRIPTION_MAX,
    spellsMax: SPELLS_MAX,
    levelMax: LEVEL_MAX,
    itemsMax: ITEMS_MAX,
    quantityMax: QUANTITY_MAX,
    subclasses: under,
    roles: [...new Set(under.map((s) => s.role).filter(Boolean))].sort(),
    particles: await particleNames(),
    passiveTypes: PASSIVE_TYPES,
    passivesMax: PASSIVES_MAX,
    subclassesMax: SUBCLASSES_MAX,
    roleMax: ROLE_MAX,
    resourceMax: RESOURCE_MAX,
    passiveTextMax: PASSIVE_TEXT_MAX,
    talentTypes: TALENT_TYPES,
    talentLimits: { rows: TALENT_ROWS, columns: TALENT_COLUMNS, ranks: TALENT_RANKS, options: TALENT_OPTIONS, gates: TALENT_GATES, rules: TALENT_RULES, spells: TALENT_SPELLS, name: TALENT_NAME, text: TALENT_TEXT },
    icons: (await listSprites()).map((i) => ({ name: i.name, icon: getSpriteUrl(i.name) })),
    ready: classesReady(),
  };
}

// -------------------------------------------------------------- validation

export interface FieldError { field: string; message: string }

type Add = (field: string, message: string) => void;

function checkText(value: unknown, field: string, label: string, max: number, add: Add): void {
  if (value != null && typeof value !== "string") add(field, `${label} must be text.`);
  else if (String(value ?? "").length > max) add(field, `${label} must be ${max} characters or fewer.`);
}

function checkSpells(value: unknown, of: string, spellNames: Set<string>, add: Add): void {
  if (!Array.isArray(value)) return add("spells", "Spells must be a list.");
  if (value.length > SPELLS_MAX) add("spells", `A ${of} learns ${SPELLS_MAX} spells at most.`);
  const seen = new Set<string>();
  value.forEach((entry: any, i: number) => {
    const spell = typeof entry?.spell === "string" ? entry.spell : "";
    const level = entry?.level;
    if (!spell) add(`spells.${i}`, "Pick a spell.");
    else if (!spellNames.has(spell)) add(`spells.${i}`, `${spell} is not a spell (any more).`);
    else if (seen.has(lower(spell))) add(`spells.${i}`, `${spell} is in the list twice.`);
    else if (typeof level !== "number" || !Number.isInteger(level) || level < 1 || level > LEVEL_MAX) add(`spells.${i}`, `The level must be a whole number from 1 to ${LEVEL_MAX}.`);
    seen.add(lower(spell));
  });
}

/** `kept`: the look as saved, whose particles may be gone. */
function checkLook(value: unknown, particles: readonly string[], kept: string, add: Add): void {
  const known = new Set([...particles, ...particleList(kept)].map(lower));
  for (const name of particleList(value)) if (!known.has(lower(name))) add("look", `Particle "${name}" does not exist.`);
}

/** The name of a look, and how it changes the character. An editor opened before they existed sends none. */
function checkStyle(style: any, add: Add): void {
  if (style === undefined || style === null) return;
  checkText(style.name, "look_style.name", "Buff name", NAME_MAX, add);
  for (const key of ["color", "edge", "flames", "flames_light", "flames_light2", "eyes"]) if (style[key] && !isColor(style[key])) add(`look_style.${key}`, "Pick a color. One looks like #3b82f6.");
  for (const [key, label, max] of [["strength", "Strength of the color", 100], ["transparency", "Transparency", TRANSPARENCY_MAX], ["edge_strength", "Strength of the edge", 100],
    ["flames_strength", "Strength of the flames", 100], ["eyes_strength", "Strength of the eyes", 100]] as const) {
    const value = Number(style[key] ?? 0);
    if (!Number.isInteger(value) || value < 0 || value > max) add(`look_style.${key}`, `${label} must be a whole number from 0 to ${max}.`);
  }
}

/** What is wrong with a class sent by the editor, by field ("spells.3" for the fourth spell, "items.0" for the first item). */
export function validateClass(data: any, ctx: { others: CharacterClass[]; spellNames: Set<string>; itemNames: Set<string>; particles?: string[]; look?: string; subclassIds?: Set<number> }): FieldError[] {
  const errors: FieldError[] = [];
  const add = (field: string, message: string) => { if (!errors.some((e) => e.field === field)) errors.push({ field, message }); };

  const name = typeof data?.name === "string" ? data.name.trim() : "";
  if (!name) add("name", "Name is required.");
  else if (name.length > NAME_MAX) add("name", `Name must be ${NAME_MAX} characters or fewer.`);
  else if (ctx.others.some((c) => lower(c.name) === lower(name))) add("name", "A class with that name already exists.");

  checkText(data?.description, "description", "Description", DESCRIPTION_MAX, add);
  checkLook(data?.look, ctx.particles ?? [], ctx.look ?? "", add);
  checkStyle(data?.look_style, add);

  for (const [key, rule] of Object.entries(NUMBER_FIELDS)) {
    const value = data?.[key];
    if (typeof value !== "number" || !Number.isFinite(value) || !Number.isInteger(value)) add(key, `${rule.label} must be a whole number.`);
    else if (value < rule.min || value > rule.max) add(key, `${rule.label} must be between ${rule.min} and ${rule.max}.`);
  }

  checkSpells(data?.spells, "class", ctx.spellNames, add);
  if (data?.default_subclass && !ctx.subclassIds?.has(Number(data.default_subclass))) add("default_subclass", "That subclass no longer exists. Pick another one, or none.");

  // a class saved before starter items existed sends none
  const items = data?.items === undefined ? [] : Array.isArray(data.items) ? data.items : null;
  if (!items) add("items", "Starter items must be a list.");
  else {
    if (items.length > ITEMS_MAX) add("items", `A class starts with ${ITEMS_MAX} items at most.`);
    const seen = new Set<string>();
    items.forEach((entry: any, i: number) => {
      const item = typeof entry?.item === "string" ? entry.item : "";
      const quantity = entry?.quantity;
      if (!item) add(`items.${i}`, "Pick an item.");
      else if (!ctx.itemNames.has(item)) add(`items.${i}`, `${item} is not an item (any more).`);
      else if (seen.has(lower(item))) add(`items.${i}`, `${item} is in the list twice.`);
      else if (typeof quantity !== "number" || !Number.isInteger(quantity) || quantity < 1 || quantity > QUANTITY_MAX) add(`items.${i}`, `The quantity must be a whole number from 1 to ${QUANTITY_MAX}.`);
      seen.add(lower(item));
    });
  }
  return errors;
}

/** What is wrong with a subclass sent by the editor, by field ("resource.max", "passives.0.value"). */
export function validateSubclass(data: any, ctx: { others: Subclass[]; spellNames: Set<string>; particles: string[]; look?: string; icons?: string[]; talents?: TalentTree }): FieldError[] {
  const errors: FieldError[] = [];
  const add: Add = (field, message) => { if (!errors.some((e) => e.field === field)) errors.push({ field, message }); };

  const name = typeof data?.name === "string" ? data.name.trim() : "";
  if (!name) add("name", "Name is required.");
  else if (name.length > NAME_MAX) add("name", `Name must be ${NAME_MAX} characters or fewer.`);
  else if (ctx.others.some((s) => lower(s.name) === lower(name))) add("name", "The class already has a subclass with that name.");
  checkText(data?.role, "role", "Role", ROLE_MAX, add);
  checkText(data?.description, "description", "Description", DESCRIPTION_MAX, add);
  checkText(data?.passive_name, "passive_name", "Passive name", NAME_MAX, add);
  checkText(data?.passive_text, "passive_text", "Passive description", PASSIVE_TEXT_MAX, add);
  checkLook(data?.look, ctx.particles, ctx.look ?? "", add);
  checkStyle(data?.look_style, add);
  checkSpells(data?.spells, "subclass", ctx.spellNames, add);

  const passives = data?.passives ?? [];
  if (!Array.isArray(passives)) add("passives", "The passive's rules must be a list.");
  else {
    if (passives.length > PASSIVES_MAX) add("passives", `A passive has ${PASSIVES_MAX} rules at most.`);
    for (const e of effectErrors(PASSIVE_TYPES, passives, "passives", { of: "passive" })) add(e.field, e.message);
  }

  // (an editor opened before there were talents sends none)
  if (data?.talents) for (const e of treeErrors(data.talents, { spellNames: ctx.spellNames, icons: ctx.icons ?? [], kept: ctx.talents })) add(e.field, e.message);

  const resource = data?.resource;
  if (resource !== null && resource !== undefined) {
    const label = typeof resource?.name === "string" ? resource.name.trim() : "";
    if (!label) add("resource.name", "The resource needs a name.");
    else if (label.length > NAME_MAX) add("resource.name", `The name must be ${NAME_MAX} characters or fewer.`);
    if (!Number.isInteger(resource?.max) || resource.max < 1 || resource.max > RESOURCE_MAX) add("resource.max", `The most must be a whole number from 1 to ${RESOURCE_MAX}.`);
    if (!/^#[0-9a-f]{6}$/i.test(String(resource?.color ?? ""))) add("resource.color", "Pick a color.");
    const decay = resource?.decaySeconds ?? 0;
    if (typeof decay !== "number" || !(decay >= 0 && decay <= DECAY_MAX)) add("resource.decaySeconds", `The time must be between 0 and ${DECAY_MAX} seconds.`);
  }
  return errors;
}

// ----------------------------------------------------------------- changes

interface Outcome { errors: string[]; fields?: Record<string, string>; name?: string; notes?: string[]; changed?: boolean }
const refuse = (...errors: string[]): Outcome => ({ errors });
function invalid(errors: FieldError[]): Outcome {
  const fields: Record<string, string> = {};
  for (const error of errors) fields[error.field] ??= error.message;
  return { errors: errors.map((e) => e.message), fields };
}

const GONE = "That class no longer exists. It may have been deleted by someone else.";

async function saveClass(admin: any, data: any): Promise<Outcome> {
  if (!classesReady()) return refuse("The classes table could not be made when the server started, so nothing can be saved. The server log says why.");
  const all = await classes.list();
  const id = data?.id === null || data?.id === undefined ? null : Number(data.id);
  if (id !== null && !all.some((c) => c.id === id)) return refuse(GONE);

  const spellNames = new Set((await spellOptions()).map((s) => s.name));
  const itemNames = new Set((await itemOptions()).map((i) => i.name));
  const particles = await particleNames();
  const errors = validateClass(data, { others: all.filter((c) => c.id !== id), spellNames, itemNames, particles, look: all.find((c) => c.id === id)?.look, subclassIds: new Set((await subclasses.of(id)).map((s) => s.id)) });
  if (errors.length) return invalid(errors);

  const spells: ClassSpell[] = (data.spells as any[]).map((e) => ({ spell: String(e.spell), level: Number(e.level) }));
  const items: ClassItem[] = ((data.items ?? []) as any[]).map((e) => ({ item: String(e.item), quantity: Number(e.quantity) }));
  const row = {
    id,
    name: String(data.name).trim(),
    description: String(data.description ?? "").trim(),
    ...(Object.fromEntries(STAT_COLUMNS.map((k) => [k, Number(data[k])])) as Record<(typeof STAT_COLUMNS)[number], number>),
    spells: spells.sort((a, b) => a.level - b.level || a.spell.localeCompare(b.spell)),
    items,
    // (an editor opened before looks existed sends none)
    look: data.look === undefined ? all.find((c) => c.id === id)?.look ?? "" : particleList(data.look).join(","),
    look_style: styleOf(data.look_style === undefined ? all.find((c) => c.id === id)?.look_style : data.look_style),
    default_subclass: data.default_subclass === undefined ? all.find((c) => c.id === id)?.default_subclass ?? null : Number(data.default_subclass) || null,
  };
  const saved = await classes.save(row);
  if (!saved) return refuse("The server did not keep the class.");
  log.info(`[CLASS EDITOR] ${admin.username} ${id === null ? "created" : "saved"} class ${saved.name}`);
  return {
    errors: [],
    name: saved.name,
    changed: true,
    notes: [
      id === null
        ? "New characters can choose it on the character page from now on."
        : "New characters of it start with these stats and items. Characters already made keep theirs, and learn the spells at their levels as they reach them (the ones already passed at their next login).",
    ],
  };
}

/** A tree as it is written down: rules about a spell name its first rank, as casting does. */
async function treeToSave(sent: unknown): Promise<TalentTree> {
  const tree = shapeTree(sent), all = ((await assetCache.get("spells")) as SpellData[] | null) || [];
  for (const node of tree.nodes) for (const option of node.options) for (const rule of option.rules) if (rule.spell) rule.spell = firstRank(all, rule.spell)?.name ?? rule.spell;
  return tree;
}

const NO_SUBCLASS = "That subclass no longer exists. It may have been deleted by someone else.";

async function saveSubclass(admin: any, data: any): Promise<Outcome> {
  if (!subclassesReady()) return refuse("The subclasses table could not be made when the server started, so nothing can be saved. The server log says why.");
  const owner = await classes.get(data?.class_id);
  if (!owner) return refuse(GONE);
  const siblings = await subclasses.of(owner.id);
  const id = data?.id === null || data?.id === undefined ? null : Number(data.id);
  const stored = siblings.find((s) => s.id === id);
  if (id !== null && !stored) return refuse(NO_SUBCLASS);
  if (id === null && siblings.length >= SUBCLASSES_MAX) return refuse(`A class has ${SUBCLASSES_MAX} subclasses at most.`);

  const errors = validateSubclass(data, {
    others: siblings.filter((s) => s.id !== id), spellNames: new Set((await spellOptions()).map((s) => s.name)), particles: await particleNames(), look: stored?.look,
    icons: (await listSprites()).map((i) => i.name), talents: stored?.talents,
  });
  if (errors.length) return invalid(errors);

  const text = (value: unknown) => String(value ?? "").trim();
  const resource: SubclassResource | null = data.resource
    ? { name: text(data.resource.name), max: data.resource.max, color: String(data.resource.color), decaySeconds: Number(data.resource.decaySeconds) || 0 }
    : null;
  const saved = await subclasses.save({
    id, class_id: owner.id, name: text(data.name), role: text(data.role), description: text(data.description),
    passive_name: text(data.passive_name), passive_text: text(data.passive_text),
    passives: ((data.passives ?? []) as any[]).map((rule) => shapeEffect<PassiveRule>(PASSIVE_TYPES, rule)),
    resource,
    spells: (data.spells as any[]).map((e) => ({ spell: String(e.spell), level: Number(e.level) })).sort((a, b) => a.level - b.level || a.spell.localeCompare(b.spell)),
    look: particleList(data.look).join(","),
    look_style: styleOf(data.look_style === undefined ? stored?.look_style : data.look_style),
    talents: data.talents ? await treeToSave(data.talents) : stored?.talents,
  });
  if (!saved) return refuse("The server did not keep the subclass.");
  log.info(`[CLASS EDITOR] ${admin.username} ${id === null ? "created" : "saved"} subclass ${saved.name} of ${owner.name}`);
  return { errors: [], name: saved.name, changed: true, notes: id === null ? [] : ["Its characters learn spells added for levels they have passed at their next login."] };
}

async function deleteSubclass(admin: any, data: any): Promise<Outcome> {
  const row = await subclasses.get(data?.id);
  if (!row) return refuse(NO_SUBCLASS);
  await subclasses.remove(row.id);
  const owner = await classes.get(row.class_id);
  if (owner?.default_subclass === row.id) await classes.save({ ...owner, default_subclass: null });
  if (await subclasses.get(row.id)) return refuse(`The server did not delete ${row.name}.`);
  log.info(`[CLASS EDITOR] ${admin.username} deleted subclass ${row.name}`);
  return { errors: [], name: row.name, changed: true, notes: [(await classes.get(row.class_id))?.default_subclass ? "Its characters have the default subclass of the class now, and can activate another." : "Its characters have no subclass now, and are asked to choose again."] };
}

async function deleteClass(admin: any, data: any): Promise<Outcome> {
  const id = Number(data?.id);
  const row = Number.isInteger(id) ? await classes.get(id) : null;
  if (!row) return refuse(GONE);
  for (const under of await subclasses.of(row.id)) await subclasses.remove(under.id);
  await classes.remove(row.id);
  if (await classes.get(row.id)) return refuse(`The server did not delete ${row.name}.`);
  log.info(`[CLASS EDITOR] ${admin.username} deleted class ${row.name}`);
  const left = (await classes.list()).length;
  return {
    errors: [], name: row.name, changed: true,
    notes: left === 0 ? ["There are no classes left: new accounts go straight into the game again, without a character page."] : [],
  };
}

/** Changes run one at a time: each is a check followed by a write. */
let changes: Promise<unknown> = Promise.resolve();
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = changes.then(work, work);
  changes = run.catch(() => {});
  return run;
}

export interface ActionResult {
  kind: "result";
  ok: boolean;
  errors: string[];
  fields?: Record<string, string>;
  name?: string;
  notes: string[];
  denied?: boolean;
  changed?: boolean;
  data: ClassEditorData | null;
}
export type EditorResult = { kind: "data"; data: ClassEditorData } | ActionResult;

function change(type: string, work: () => Promise<Outcome>): Promise<ActionResult> {
  return oneAtATime(async () => {
    let outcome: Outcome;
    try {
      outcome = await work();
    } catch (error) {
      log.error(`Class editor ${type} failed: ${error}`);
      outcome = refuse(`The server could not do that: ${(error as Error)?.message ?? error}`);
    }
    return {
      kind: "result", ok: outcome.errors.length === 0, errors: outcome.errors, fields: outcome.fields, name: outcome.name,
      notes: outcome.notes ?? [], changed: outcome.changed, data: await buildEditorData(),
    };
  });
}

/** Dispatch for every CLASS_EDITOR_* packet. Permission is checked here, on each one. */
export async function handleEditorPacket(admin: any, type: string, data: any): Promise<EditorResult> {
  if (!(await canUseEditor(admin))) return { kind: "result", ok: false, errors: [DENIED], notes: [], denied: true, data: null };
  switch (type) {
    case "CLASS_EDITOR_LIST":
      return { kind: "data", data: await buildEditorData() };
    case "CLASS_EDITOR_SAVE":
      return change(type, () => saveClass(admin, data));
    case "CLASS_EDITOR_DELETE":
      return change(type, () => deleteClass(admin, data));
    case "CLASS_EDITOR_SAVE_SUBCLASS":
      return change(type, () => saveSubclass(admin, data));
    case "CLASS_EDITOR_DELETE_SUBCLASS":
      return change(type, () => deleteSubclass(admin, data));
    default:
      return change(type, async () => refuse(`Unknown class editor action: ${type}`));
  }
}
