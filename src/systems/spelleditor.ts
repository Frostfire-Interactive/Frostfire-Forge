import query from "../controllers/sqldatabase";
import assetCache from "../services/assetCache";
import playerCache from "../services/playermanager";
import log from "../modules/logger";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import { packetManager } from "../socket/packet_manager";
import { refreshAuthSpells } from "../socket/authentication_pool";
import { onPeerNews, tellPeers } from "../cluster/peernews";
import { rowCache, tableCache } from "../services/datacache";
import permissions from "./permissions";
import spells from "./spells";
import { firstRank, ranksDown } from "./spellranks";
import classes from "./classes";
import { type EffectTypeRule, EFFECT_TYPES, effectErrors, FLAG_VALUES, isOn, numberError, shapeEffect, toNumber } from "./effectrules";
import { spellParticleList } from "./spellparticles";
import { listSprites, type SpriteSheetOption } from "./creatures/editor";
import { CACHE_KEYS as CREATURES } from "./creatures/repository";

/** The tool's own permission and the wildcards over it, as the item, quest and creature editors have theirs. */
export const EDITOR_PERMISSIONS = ["tools.spell_editor", "tools.*", "server.admin", "server.*"];
export const DENIED = "You don't have permission to use the spell editor.";

/** Results per search. An empty search lists every spell: there are few of them. */
export const SEARCH_LIMIT = 200;
/** The only spell category the game knows; nothing reads the column. */
export const SPELL_TYPES = ["spell"];
export { EFFECT_TYPES, type EffectFieldRule, type EffectTypeRule } from "./effectrules";

export const MAX_EFFECTS = 10;
export const NAME_MAX = 64;
/** Column sizes of the spells table. */
export const DESCRIPTION_MAX = 255;
export const ICON_MAX = 255;
export const PARTICLES_MAX = 500;

const PLUGIN_SPELL = "This spell comes from a plugin and lives in memory only: it cannot be saved here. Duplicate it to make a copy in the database.";

/** Letters, digits, spaces, underscores, hyphens and apostrophes. */
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9 _'-]*$/;
const ICON_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9 _.-]*$/;

const lower = (s: unknown): string => String(s ?? "").toLowerCase();

function hasUnsafeText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 92 || (code < 32 && code !== 10)) return true;
  }
  return false;
}

/** Particle names that cannot sit in a comma-separated list or in the effects JSON as they are. */
const isUnsafeParticle = (name: string): boolean => hasUnsafeText(name) || /[",\n]/.test(name);

// -------------------------------------------------------------- permission

export async function canUseEditor(admin: any): Promise<boolean> {
  if (!admin?.username || admin.isGuest) return false;
  if (admin.isAdmin) return true;
  const held = String((await permissions.get(admin.username)) || "").split(",").map((p) => p.trim()).filter(Boolean);
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

export function mayHaveEditorOpen(player: any): boolean {
  if (player?.isAdmin) return true;
  const held: string[] = Array.isArray(player?.permissions) ? player.permissions : [];
  return held.some((p) => EDITOR_PERMISSIONS.includes(p));
}

// ------------------------------------------------------------- field rules

export interface NumberRule {
  label: string;
  min: number;
  max: number;
  /** Decimal places kept; 0 for whole numbers. */
  decimals: number;
}

/** Limits for the numeric columns. Only cast_time holds fractions. */
export const NUMBER_FIELDS: Record<string, NumberRule> = {
  damage: { label: "Damage", min: -100000, max: 100000, decimals: 0 },
  mana: { label: "Mana cost", min: 0, max: 1000, decimals: 0 },
  range: { label: "Range", min: 0, max: 5000, decimals: 0 },
  cast_time: { label: "Cast time", min: 0, max: 60, decimals: 2 },
  cooldown: { label: "Cooldown", min: 0, max: 86400, decimals: 0 },
  aoe_radius: { label: "Area radius", min: 0, max: 2000, decimals: 0 },
  ground_duration: { label: "Ground duration", min: 0, max: 600, decimals: 0 },
  charge_distance: { label: "Charge distance", min: 0, max: 2000, decimals: 0 },
  player_strength: { label: "Strength against players", min: 0, max: 1000, decimals: 0 },
};

const FLAG_FIELDS: Record<string, string> = {
  can_move: "Cast while moving",
  ground_aoe: "Ground targeted",
  is_thrown: "Thrown",
  teleport_behind: "Teleport behind",
};

/** Damage and healing over time are kept as one timer per spell on a target. */
const PERIODIC_TYPES = ["damage_over_time", "heal_over_time"];

// ------------------------------------------------------------- normalizing

const flag = (value: unknown): number => (isOn(value) ? 1 : 0);
/** In percent. A spell that says nothing about it is as strong against players as against creatures. */
const strengthAgainstPlayers = (value: unknown): number => (value === null || value === undefined || value === "" ? 100 : toNumber(value));

/** The names in a comma-separated list (or an array of names), trimmed, without blanks or repeats. */
export function particleList(value: unknown): string[] {
  const parts = Array.isArray(value) ? value : String(value ?? "").split(",");
  const names: string[] = [];
  for (const part of parts) {
    const name = String(part ?? "").trim();
    if (name && !names.some((n) => lower(n) === lower(name))) names.push(name);
  }
  return names;
}

/** A particle list as the columns hold it, each name spelled as the particle is. Unknown names are kept as sent. */
function particleColumn(value: unknown, known: string[]): string | null {
  const names = particleList(value).map((name) => known.find((k) => lower(k) === lower(name)) ?? name);
  return names.length > 0 ? names.join(",") : null;
}

/** One effect with only the fields its type uses, in the order the README lists them. */
export function normalizeEffect(input: any, known: string[] = []): SpellEffect {
  return shapeEffect<SpellEffect>(EFFECT_TYPES, input, (value) => particleColumn(value, known));
}

export type SpellRow = Omit<SpellData, "id" | "sprite">;

/** Shapes editor input into a row, dropping anything the table does not hold. */
export function normalizeSpell(input: any, known: string[] = []): SpellRow {
  const groundAoe = flag(input?.ground_aoe);
  const radius = toNumber(input?.aoe_radius);
  return {
    name: String(input?.name ?? "").trim(),
    damage: toNumber(input?.damage),
    mana: toNumber(input?.mana),
    range: toNumber(input?.range),
    type: SPELL_TYPES[0],
    cast_time: toNumber(input?.cast_time),
    cooldown: toNumber(input?.cooldown),
    can_move: flag(input?.can_move),
    description: String(input?.description ?? "").trim(),
    icon: input?.icon ? String(input.icon).trim() : null,
    effects: (Array.isArray(input?.effects) ? input.effects : []).map((effect: any) => normalizeEffect(effect, known)),
    particles: particleColumn(input?.particles, known),
    aoe_radius: radius > 0 ? radius : null,
    ground_aoe: groundAoe,
    // An area can stay: where a ground-targeted spell lands, or where its caster stood.
    ground_duration: groundAoe || radius > 0 ? toNumber(input?.ground_duration) : 0,
    is_thrown: groundAoe ? flag(input?.is_thrown) : 0,
    charge_distance: toNumber(input?.charge_distance),
    teleport_behind: flag(input?.teleport_behind),
    replaces: String(input?.replaces ?? "").trim() || null,
    player_strength: strengthAgainstPlayers(input?.player_strength),
  };
}

// --------------------------------------------------------------- validation

/** A problem with one field. `field` is the key the editor shows it under, e.g. "damage" or "effects.0.value". */
export interface FieldError {
  field: string;
  message: string;
}

export interface ValidationContext {
  /** Lower-cased names of every cached spell. */
  existingNames: Set<string>;
  /** Name of the spell being edited, or null for a new one. */
  originalName: string | null;
  /** Particles that exist. */
  particles: string[];
  /** Sprites the asset server has (a spell's icon is a sprite, as the hotbar draws it); empty when it could not be asked. */
  icons: string[];
  /** Every spell, for the ranks one can be of another. */
  spells: Array<Pick<SpellData, "id" | "name" | "replaces">>;
  /** Every creature's name, for a spell that calls some. */
  creatures?: readonly string[];
  /** The stored spell being edited, so what it already uses stays allowed. */
  stored?: SpellData | null;
}

function particleErrors(value: unknown, field: string, ctx: ValidationContext, max: number): FieldError[] {
  const errors: FieldError[] = [];
  const names = particleList(value);
  for (const name of names) {
    if (!ctx.particles.some((k) => lower(k) === lower(name))) errors.push({ field, message: `Particle "${name}" does not exist.` });
  }
  if (names.join(",").length > max) errors.push({ field, message: `Too many particles: the list must fit in ${max} characters.` });
  return errors;
}

export function validateEffects(input: unknown, ctx: ValidationContext): FieldError[] {
  if (input === null || input === undefined) return [];
  if (!Array.isArray(input)) return [{ field: "effects", message: "Effects must be a list." }];
  const errors: FieldError[] = [];
  if (input.length > MAX_EFFECTS) errors.push({ field: "effects", message: `A spell can have at most ${MAX_EFFECTS} effects.` });

  errors.push(...effectErrors(EFFECT_TYPES, input, "effects", {
    of: "spell",
    particles: (value, field) => particleErrors(value, field, ctx, PARTICLES_MAX),
    spellExists: (name) => ctx.spells.some((s) => s.name === name),
    creatureExists: (name) => !!ctx.creatures?.some((c) => lower(c) === lower(name)),
  }));
  // The game keeps one timer per spell on a target.
  const timed = input.findLastIndex((e: any) => PERIODIC_TYPES.includes(e?.type));
  if (new Set(input.map((e: any) => e?.type).filter((type: any) => PERIODIC_TYPES.includes(type))).size > 1) {
    errors.push({ field: `effects.${timed}.type`, message: "A spell cannot both damage and heal over time: they share one timer and the second replaces the first." });
  }
  return errors;
}

export function validateSpell(input: any, ctx: ValidationContext): FieldError[] {
  const errors: FieldError[] = [];
  const add = (field: string, message: string) => errors.push({ field, message });
  const spell = normalizeSpell(input, ctx.particles);

  if (ctx.originalName !== null) {
    // Players, hotbars and creatures refer to a spell that exists: it keeps its name.
    if (spell.name !== ctx.originalName.trim()) add("name", "A spell's name cannot be changed. Duplicate it to make a renamed copy.");
  } else if (!spell.name) add("name", "Name is required.");
  else if (spell.name.length > NAME_MAX) add("name", `Name must be ${NAME_MAX} characters or fewer.`);
  else if (!NAME_PATTERN.test(spell.name)) add("name", "Name can hold letters, digits, spaces, underscores, hyphens and apostrophes.");
  else if (ctx.existingNames.has(lower(spell.name))) add("name", "A spell with that name already exists.");

  if (input?.type !== undefined && input?.type !== null && input.type !== "" && !SPELL_TYPES.includes(String(input.type)) && input.type !== ctx.stored?.type) {
    add("type", "Type is not valid.");
  }

  for (const [key, rule] of Object.entries(NUMBER_FIELDS)) {
    const message = numberError(input?.[key], rule);
    if (message) add(key, message);
  }
  for (const [key, label] of Object.entries(FLAG_FIELDS)) {
    if (!FLAG_VALUES.includes(input?.[key])) add(key, `${label} must be on or off.`);
  }

  if (spell.description.length > DESCRIPTION_MAX) add("description", `Description must be ${DESCRIPTION_MAX} characters or fewer.`);
  if (hasUnsafeText(spell.description)) add("description", "Description cannot hold backslashes or control characters.");

  if (spell.icon !== null) {
    if (spell.icon.length > ICON_MAX || !ICON_PATTERN.test(spell.icon)) add("icon", "Icon is not a valid asset name.");
    else if (ctx.icons.length > 0 && !ctx.icons.includes(spell.icon) && spell.icon !== ctx.stored?.icon) add("icon", "That icon is not on the asset server.");
  }

  if (spell.replaces) {
    const before = ctx.spells.find((s) => lower(s.name) === lower(spell.replaces));
    const other = ctx.spells.find((s) => lower(s.replaces) === lower(spell.replaces) && lower(s.name) !== lower(spell.name));
    if (!before) add("replaces", `The spell "${spell.replaces}" does not exist.`);
    else if (ranksDown(ctx.spells, before.name).some((s) => lower(s.name) === lower(spell.name))) add("replaces", "A spell cannot replace itself or a higher rank of itself.");
    else if (other) add("replaces", `${other.name} already replaces ${before.name}: a spell has one next rank.`);
  }

  errors.push(...particleErrors(input?.particles, "particles", ctx, PARTICLES_MAX));
  errors.push(...validateEffects(input?.effects, ctx));

  const clean = !errors.some((e) => e.field === "damage" || e.field === "aoe_radius" || e.field.startsWith("effects"));
  // The server refuses to cast a spell that does nothing (SPELL_FAILED "no_effects").
  if (clean && spell.damage === 0 && spell.effects.length === 0) {
    add("damage", "A spell with no damage, no healing and no effects cannot be cast: give it one of them.");
  }
  if (clean && spell.ground_aoe === 1 && spell.aoe_radius === null) {
    add("aoe_radius", "A ground-targeted spell needs an area radius: with none it hits nothing.");
  }

  // Last line of defence for the escaping described at hasUnsafeText: nothing written may hold a backslash.
  if (errors.length === 0 && values(spell).some((v) => typeof v === "string" && v.includes("\\"))) {
    add("name", "The spell holds a backslash, which cannot be stored.");
  }
  return errors;
}

// ------------------------------------------------------------------ storage

const COLUMNS = [
  "name", "damage", "mana", "`range`", "type", "cast_time", "cooldown", "can_move", "description", "icon",
  "effects", "particles", "aoe_radius", "ground_aoe", "ground_duration", "is_thrown", "charge_distance", "teleport_behind", "replaces", "player_strength",
];

function values(spell: SpellRow): Array<string | number | null> {
  return [
    spell.name, spell.damage, spell.mana, spell.range, spell.type, spell.cast_time, spell.cooldown, spell.can_move,
    spell.description, spell.icon, JSON.stringify(spell.effects), spell.particles, spell.aoe_radius, spell.ground_aoe,
    spell.ground_duration, spell.is_thrown, spell.charge_distance, spell.teleport_behind, spell.replaces ?? null, spell.player_strength ?? 100,
  ];
}

async function cachedSpells(): Promise<SpellData[]> {
  const list = await assetCache.get("spells");
  return Array.isArray(list) ? (list as SpellData[]) : [];
}

/** Particles a spell can name. Names the lists cannot hold as they are (a comma, a quote) are left out. */
async function particleNames(): Promise<string[]> {
  const list = await assetCache.get("particles");
  return (Array.isArray(list) ? list : [])
    .map((p: any) => String(p?.name ?? ""))
    .filter((name) => name && !isUnsafeParticle(name))
    .sort((a, b) => a.localeCompare(b));
}

// The rows a WHERE on a name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: unknown, b: unknown) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? lower(a) === lower(b) : String(a) === String(b);

/** A row of the spells table, as far as the editor's checks need it. */
type StoredSpell = { id: number; name: string };

const storedSpells = tableCache<StoredSpell>("stored_spells", async () => {
  const rows = ((await query("SELECT id, name FROM spells ORDER BY id")) || []) as any[];
  return rows.map((row) => ({ id: Number(row.id), name: String(row.name) }));
});

/** The stored rows of a name, lowest id first, as the database would find them. */
async function storedRows(name: string): Promise<StoredSpell[]> {
  return (await storedSpells.all()).filter((row) => sameName(row.name, name)).sort((a, b) => a.id - b.id);
}

async function persistedNames(): Promise<Set<string>> {
  return new Set((await storedSpells.all()).map((row) => lower(row.name)));
}

const knownBy = rowCache<string[]>("spell_usage", async (key) => {
  // The table is asked by the name as the spell has it: not every engine finds it in another case.
  const spell = (await cachedSpells()).find((s) => lower(s.name) === key);
  const rows = ((await query(
    "SELECT c.name FROM learned_spells l JOIN characters c ON c.id = l.character_id WHERE l.spell = ? AND c.deleted_at IS NULL",
    [spell?.name ?? key]
  )) || []) as any[];
  return rows.map((row) => String(row.name));
});

/** A spells row as the server keeps it in memory, as the asset loader builds it at startup. */
function fromRow(row: any): SpellData {
  let effects = row.effects;
  if (typeof effects === "string") {
    try {
      effects = JSON.parse(effects);
    } catch {
      effects = [];
    }
  }
  const number = (v: unknown) => Number(v) || 0;
  return {
    ...row,
    id: Number(row.id),
    damage: number(row.damage),
    mana: number(row.mana),
    range: number(row.range),
    cast_time: number(row.cast_time),
    cooldown: number(row.cooldown),
    can_move: number(row.can_move),
    effects: Array.isArray(effects) ? effects : [],
    aoe_radius: row.aoe_radius === null || row.aoe_radius === undefined ? null : number(row.aoe_radius),
    ground_aoe: number(row.ground_aoe),
    ground_duration: number(row.ground_duration),
    is_thrown: number(row.is_thrown),
    charge_distance: number(row.charge_distance),
    teleport_behind: number(row.teleport_behind),
    replaces: row.replaces || null,
    player_strength: strengthAgainstPlayers(row.player_strength),
  };
}

/** What the editor shows for a spell. `plugin` spells are read-only. */
function toEditorSpell(spell: SpellData, names: Set<string>) {
  return {
    id: spell.id ?? null,
    name: spell.name,
    damage: Number(spell.damage) || 0,
    mana: Number(spell.mana) || 0,
    range: Number(spell.range) || 0,
    type: spell.type ?? SPELL_TYPES[0],
    cast_time: Number(spell.cast_time) || 0,
    cooldown: Number(spell.cooldown) || 0,
    can_move: spell.can_move ? 1 : 0,
    description: spell.description ?? "",
    icon: spell.icon ?? null,
    effects: Array.isArray(spell.effects) ? spell.effects : [],
    particles: spell.particles ?? null,
    aoe_radius: Number(spell.aoe_radius) || 0,
    ground_aoe: spell.ground_aoe ? 1 : 0,
    ground_duration: Number(spell.ground_duration) || 0,
    is_thrown: spell.is_thrown ? 1 : 0,
    charge_distance: Number(spell.charge_distance) || 0,
    teleport_behind: spell.teleport_behind ? 1 : 0,
    replaces: spell.replaces ?? null,
    player_strength: strengthAgainstPlayers(spell.player_strength),
    plugin: !names.has(lower(spell.name)),
  };
}

export type EditorSpell = ReturnType<typeof toEditorSpell>;

// ---------------------------------------------------------------- live game

function send(wt: any, packets: any[]): void {
  if (!wt || !wt.send || wt.readyState !== 1) return;
  try {
    for (const p of packets) wt.send(p);
  } catch {
    // Connection closing.
  }
}

/** Send a player their spell book as the client lists it (sprite URLs), as the player editor does. */
function sendSpellBook(target: any): void {
  const spellBook: Record<string, any> = {};
  for (const [name, spell] of Object.entries(target.learnedSpells || {}) as [string, any][]) {
    spellBook[name] = { ...spell, spriteUrl: getSpriteUrl(spell.icon) };
  }
  send(target.wt, packetManager.spells(spellBook));
}

/** `shownAs` is the name a deleted spell showed under: a player who has that in their book gets their book again. */
async function spellChanged(name: string, shownAs?: string): Promise<void> {
  try {
    await refreshAuthSpells();
  } catch (error) {
    log.error(`Could not hand the changed spells to the login workers: ${error}`);
  }
  await spellBooksHere(name, shownAs);
  void tellPeers("spell-changed", { name, shownAs });
}

onPeerNews("spell-changed", (news) => {
  const name = news?.name;
  if (typeof name !== "string" || !name) return;
  return spellBooksHere(name, typeof news?.shownAs === "string" ? news.shownAs : undefined);
});

/** Send the spell book again to this node's online players who know the spell `name`, or whose book has the name `shownAs`. */
async function spellBooksHere(name: string, shownAs?: string): Promise<void> {
  // Everyone may see the spell cast, so everyone online gets the particles it shows now.
  const saved = (((await assetCache.get("spells")) as SpellData[] | null) || []).find((spell) => spell.name === name);
  const shown = saved ? await spellParticleList(saved) : [];
  if (shown.length > 0) {
    const packets = packetManager.spellParticles(shown);
    for (const live of Object.values(playerCache.list() as Record<string, any>)) if (live?.wt) send(live.wt, packets);
  }
  const list = await cachedSpells();
  for (const live of Object.values(playerCache.list() as Record<string, any>)) {
    if (!live?.wt || !live.username) continue;
    // (the ranks under one they know decide the name it shows by)
    const known = await spells.listLearned(live.username);
    const had = shownAs !== undefined && !!live.learnedSpells?.[shownAs];
    if (!had && !known.some((learned) => learned === name || ranksDown(list, learned).some((s) => s.name === name))) continue;
    try {
      live.learnedSpells = await spells.learnedDetails(live.username, live);
      sendSpellBook(live);
    } catch (error) {
      log.error(`Could not refresh the spell book of ${live.username}: ${error}`);
    }
  }
}

// ------------------------------------------------------------------ actions

export interface SpellEditorData {
  spellCount: number;
  types: string[];
  numbers: Record<string, NumberRule>;
  effectTypes: EffectTypeRule[];
  maxEffects: number;
  limits: { name: number; description: number; particles: number };
  icons: SpriteSheetOption[];
  /** Names of the particles that exist. */
  particles: string[];
  /** Every spell, for the spell a new rank replaces. */
  spellNames: { name: string; icon: string | null }[];
  /** Every creature by name, for a spell that calls some. */
  creatureNames: string[];
}

/** Columns added to spells after its first release; a database set up before then gets them when the editor opens. */
const LATER_COLUMNS = [
  { name: "ground_aoe", type: "INT NULL DEFAULT 0" },
  { name: "ground_duration", type: "INT NULL DEFAULT 0" },
  { name: "is_thrown", type: "INT NULL DEFAULT 0" },
  { name: "charge_distance", type: "INT NULL DEFAULT 0" },
  { name: "teleport_behind", type: "INT NULL DEFAULT 0" },
  { name: "replaces", type: "VARCHAR(255) NULL DEFAULT NULL" },
  { name: "player_strength", type: "INT NULL DEFAULT 100" },
];

async function prepareSchema(): Promise<void> {
  for (const col of LATER_COLUMNS) {
    try {
      await query(`SELECT ${col.name} FROM spells LIMIT 1`);
    } catch {
      try {
        await query(`ALTER TABLE spells ADD COLUMN ${col.name} ${col.type}`);
        log.info(`Added the ${col.name} column to the spells table`);
      } catch (error) {
        log.error(`Could not add the ${col.name} column to the spells table: ${error}`);
      }
    }
  }

  let fractions = true; // SQLite keeps a fraction whatever the column was declared as
  if ((process.env.DATABASE_ENGINE || "mysql") === "mysql") {
    const castTimeType = async () => {
      const rows = ((await query(
        "SELECT DATA_TYPE AS type FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'spells' AND COLUMN_NAME = 'cast_time'"
      )) || []) as any[];
      return String(rows[0]?.type ?? rows[0]?.TYPE ?? "").toLowerCase();
    };
    try {
      if ((await castTimeType()).includes("int")) {
        await query("ALTER TABLE spells MODIFY COLUMN cast_time DOUBLE NULL DEFAULT 0");
        log.info("The spells table's cast_time column now holds fractions of a second");
      }
      fractions = !(await castTimeType()).includes("int");
    } catch (error) {
      fractions = false;
      log.error(`Could not let the spells table's cast_time column hold fractions of a second; the spell editor takes whole seconds: ${error}`);
    }
  }
  NUMBER_FIELDS.cast_time!.decimals = fractions ? 2 : 0;
}

/** The last schema check: made each time the editor opens, and before a save that somehow comes first. */
let schema: Promise<void> | null = null;

/** Rules and pick lists. The spells themselves are fetched by search. */
export async function buildEditorData(): Promise<SpellEditorData> {
  schema = prepareSchema();
  await schema;
  return {
    spellCount: (await cachedSpells()).length,
    types: SPELL_TYPES,
    numbers: NUMBER_FIELDS,
    effectTypes: EFFECT_TYPES,
    maxEffects: MAX_EFFECTS,
    limits: { name: NAME_MAX, description: DESCRIPTION_MAX, particles: PARTICLES_MAX },
    icons: await listSprites(),
    particles: await particleNames(),
    spellNames: (await cachedSpells()).map((s) => ({ name: s.name, icon: s.icon ?? null })).sort((a, b) => a.name.localeCompare(b.name)),
    creatureNames: await creatureNames(),
  };
}

const creatureNames = async (): Promise<string[]> =>
  [...new Set(((((await assetCache.get(CREATURES.templates)) as { name: string }[] | null) ?? []).map((t) => String(t.name))))].sort((a, b) => a.localeCompare(b));

export interface SpellSearchResult {
  query: string;
  spells: EditorSpell[];
  /** Matches beyond the ones returned. */
  truncated: number;
  /** The spell the editor has open, as it is now, whether or not it matches the search; null once it is gone. */
  name: string | null;
  open: EditorSpell | null;
}

export async function searchSpells(rawQuery: unknown, openName?: unknown): Promise<SpellSearchResult> {
  const wanted = lower(rawQuery).trim();
  const names = await persistedNames();
  const all = (await cachedSpells()).filter((s) => s?.name);
  const name = typeof openName === "string" && openName ? openName : null;
  const open = name !== null ? all.find((s) => s.name === name) ?? null : null;
  const matches = all
    .filter((s) => !wanted || lower(s.name).includes(wanted))
    .sort((a, b) => {
      // Names that start with the query are what the user usually means.
      const aStarts = lower(a.name).startsWith(wanted);
      const bStarts = lower(b.name).startsWith(wanted);
      if (aStarts !== bStarts) return aStarts ? -1 : 1;
      return a.name.localeCompare(b.name);
    });
  return {
    query: wanted,
    spells: matches.slice(0, SEARCH_LIMIT).map((s) => toEditorSpell(s, names)),
    truncated: Math.max(0, matches.length - SEARCH_LIMIT),
    name,
    open: open ? toEditorSpell(open, names) : null,
  };
}

export interface ActionResult {
  kind: "result";
  ok: boolean;
  errors: string[];
  /** Problems by field, for the editor to show next to each one. */
  fields?: Record<string, string>;
  name?: string;
  denied?: boolean;
  /** The spell list changed: other open editors should reload. */
  changed?: boolean;
  /** A delete: how many players, creatures and classes had the spell, and whether it was a plugin's. */
  deleted?: { players: number; creatures: number; classes: number; plugin: boolean };
}

export type EditorResult =
  | { kind: "data"; data: SpellEditorData }
  | { kind: "search"; data: SpellSearchResult }
  | ActionResult;

const refuse = (...errors: string[]): ActionResult => ({ kind: "result", ok: false, errors });

function invalid(errors: FieldError[]): ActionResult {
  const fields: Record<string, string> = {};
  for (const error of errors) fields[error.field] ??= error.message;
  return { kind: "result", ok: false, errors: errors.map((e) => e.message), fields };
}

let writes: Promise<unknown> = Promise.resolve();

function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const run = writes.then(work, work);
  writes = run.catch(() => {});
  return run;
}

/** A spell as the columns of its row keep it: what a statement here writes, by column. */
function asWritten(spell: SpellRow): Record<string, string | number | null> {
  const written = values(spell);
  return Object.fromEntries(COLUMNS.map((column, i) => [column.replaceAll("`", ""), written[i]!]));
}

async function rereadSpells(name: string): Promise<void> {
  try {
    const wasStored = await persistedNames();
    await storedSpells.drop();
    const rows = (((await spells.list()) || []) as any[]).map(fromRow);
    const read = new Set(rows.map((row) => lower(row.name)));
    const plugins = (await cachedSpells()).filter((s) => !wasStored.has(lower(s.name)) && !read.has(lower(s.name)));
    await assetCache.set("spells", [...plugins, ...rows]);
  } catch (again) {
    await storedSpells.drop();
    log.error(`Could not read the spells again after a write that failed: ${again}`);
    return;
  }
  await spellChanged(name);
}

/** A statement that changes the row of the spell `name`. One that throws has the spells read again (rereadSpells). */
const write = (name: string, sql: string, params: any[]): Promise<any> => written(name, () => query(sql, params));

async function written<T>(name: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    await rereadSpells(name);
    throw error;
  }
}

/** Insert or update, then put the row as it was written into the cache every system reads from. */
async function saveSpell(admin: any, data: any): Promise<ActionResult> {
  await (schema ??= prepareSchema());
  const list = await cachedSpells();
  const originalName = data?.originalName ? String(data.originalName) : null;
  const stored = originalName !== null ? list.find((s) => s.name === originalName) ?? null : null;
  if (originalName !== null && !stored) return refuse("That spell no longer exists. It may have been deleted by someone else.");

  const known = await particleNames();
  const errors = validateSpell(data, {
    existingNames: new Set(list.map((s) => lower(s.name))),
    creatures: await creatureNames(),
    originalName,
    particles: known,
    icons: (await listSprites()).map((i) => i.name),
    spells: list,
    stored,
  });
  if (errors.length) return invalid(errors);
  const spell = normalizeSpell(data, known);
  if (originalName !== null) spell.name = originalName;
  // (spelled as the spell is: ranks are found by name)
  if (spell.replaces) spell.replaces = list.find((s) => lower(s.name) === lower(spell.replaces))?.name ?? null;

  const rows = await storedRows(spell.name);
  let id: number;
  if (originalName !== null) {
    if (rows.length === 0) return refuse(PLUGIN_SPELL);
    // One statement, so the row is never left half written. The name is the key and does not change.
    await write(
      spell.name,
      `UPDATE spells SET ${COLUMNS.slice(1).map((c) => `${c} = ?`).join(", ")} WHERE name = ?`,
      [...values(spell).slice(1), spell.name]
    );
    id = rows[0].id;
  } else {
    if (rows.length > 0) return invalid([{ field: "name", message: "A spell with that name already exists." }]);
    // MySQL's spells.name is not unique, so the statement itself refuses a second row of the name.
    const result = await write(
      spell.name,
      `INSERT INTO spells (${COLUMNS.join(", ")}) SELECT * FROM (SELECT ${COLUMNS.map((_, i) => `? AS c${i}`).join(", ")}) AS incoming ` +
        `WHERE NOT EXISTS (SELECT 1 FROM spells WHERE name = ?)`,
      [...values(spell), spell.name]
    );
    const answered = Number(result?.lastInsertRowid);
    const rowsAdded = result?.affectedRows ?? result?.count;
    const addedNone = rowsAdded !== null && rowsAdded !== undefined && Number(rowsAdded) === 0;
    if (Number.isInteger(answered) && answered > 0 && !addedNone && !(await storedSpells.find((row) => row.id === answered))) {
      id = answered;
      await storedSpells.put({ id, name: spell.name }, (row) => row.id === answered);
    } else {
      try {
        await storedSpells.reload();
      } catch (error) {
        await rereadSpells(spell.name);
        throw error;
      }
      const kept = await storedRows(spell.name);
      if (kept.length === 0) return refuse("The database did not keep the spell.");
      if (addedNone) return invalid([{ field: "name", message: "A spell with that name already exists." }]);
      id = kept[0].id;
    }
  }

  const saved = fromRow({ id, ...asWritten(spell) });

  const fresh = await cachedSpells();
  const index = fresh.findIndex((s) => s.name === saved.name);
  if (index === -1) fresh.push(saved);
  else fresh[index] = saved;
  await assetCache.set("spells", fresh);

  log.info(`[SPELL EDITOR] ${admin.username} ${originalName === null ? "created" : "saved"} spell ${saved.name}`);
  await spellChanged(saved.name);
  return { kind: "result", ok: true, errors: [], name: saved.name, changed: true };
}

/**
 * Delete a spell, whatever uses it: players forget it, creatures lose the abilities that cast it, classes no longer teach it,
 * and the rank above it follows the rank below it. A plugin's spell goes from memory: the plugin brings it back when it next loads.
 */
async function deleteSpell(admin: any, data: any): Promise<ActionResult> {
  await (schema ??= prepareSchema());
  const name = String(data?.name ?? "").trim();
  if (!name) return refuse("Nothing selected.");
  const list = await cachedSpells();
  const spell = list.find((s) => s.name === name);
  if (!spell) return refuse("That spell no longer exists. It may have been deleted by someone else.");

  const rows = await storedRows(name);
  const ids = rows.map((row) => row.id);
  const held = await assetCache.get(CREATURES.abilities);
  const casters = new Set(
    (Array.isArray(held) ? (held as any[]) : []).filter((a) => ids.includes(Number(a?.spell_id))).map((a) => Number(a.template_id))
  ).size;
  const players = new Set((await knownBy.get(lower(name))) ?? []).size;
  const below = spell.replaces || null;
  const shownAs = firstRank(list, name)?.name ?? name;
  const teaching = await classes.withoutSpell(name);

  await written(name, () => spells.deleteForEveryone(name, ids, below, teaching.statements));
  await teaching.keep();
  await storedSpells.remove((row) => sameName(row.name, name));

  const fresh = (await cachedSpells())
    .filter((s) => s.name !== name)
    .map((s) => (s.replaces && lower(s.replaces) === lower(name) ? { ...s, replaces: below } : s));
  await assetCache.set("spells", fresh);

  log.info(`[SPELL EDITOR] ${admin.username} deleted spell ${name}: ${players} player(s) knew it, ${casters} creature(s) cast it, ${teaching.statements.length} class(es) taught it`);
  await spellChanged(name, shownAs);
  return {
    kind: "result", ok: true, errors: [], name, changed: true,
    deleted: { players, creatures: casters, classes: teaching.statements.length, plugin: rows.length === 0 },
  };
}

/** Teach a saved spell to the admin's own character, to try it out. */
async function learnSpell(admin: any, data: any): Promise<ActionResult> {
  const name = String(data?.name ?? "").trim();
  const spell = name ? (await cachedSpells()).find((s) => s.name === name) : null;
  if (!spell) return refuse("That spell does not exist. Save it first.");
  if ((await spells.listLearned(admin.username)).includes(spell.name)) return refuse(`You already know ${spell.name}.`);

  await spells.learnSpell(admin.username, spell.name);
  admin.learnedSpells = await spells.learnedDetails(admin.username, admin);
  sendSpellBook(admin);
  return { kind: "result", ok: true, errors: [], name: spell.name };
}

/** Dispatch for every SPELL_EDITOR_* packet. Permission is checked here, on each one. */
export async function handleEditorPacket(admin: any, type: string, data: any): Promise<EditorResult> {
  if (!(await canUseEditor(admin))) return { kind: "result", ok: false, errors: [DENIED], denied: true };
  try {
    switch (type) {
      case "SPELL_EDITOR_LIST":
        return { kind: "data", data: await buildEditorData() };
      case "SPELL_EDITOR_SEARCH":
        return { kind: "search", data: await searchSpells(data?.query, data?.name) };
      case "SPELL_EDITOR_SAVE":
        return await oneAtATime(() => saveSpell(admin, data));
      case "SPELL_EDITOR_DELETE":
        return await oneAtATime(() => deleteSpell(admin, data));
      case "SPELL_EDITOR_LEARN":
        return await oneAtATime(() => learnSpell(admin, data));
      default:
        return refuse(`Unknown spell editor action: ${type}`);
    }
  } catch (error) {
    log.error(`Spell editor ${type} failed: ${error}`);
    return refuse(`The server could not do that: ${(error as Error)?.message ?? error}`);
  }
}
