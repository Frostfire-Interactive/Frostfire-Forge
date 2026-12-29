import query, { type TransactionStatement } from "../controllers/sqldatabase";
import log from "../modules/logger";
import { rowCache, tableCache } from "../services/datacache";
import { styleOf, styleText, type LookStyle } from "./bodylook";
import { characterIdOf } from "./characterids";
import { CHARACTER_TALENTS_TABLE, SUBCLASS_HOTBARS_TABLE, SUBCLASSES_TABLE } from "./classtable";
import { ensureColumn, sqlite } from "./columns";
import { parseTree, treeWithout, type TalentTree } from "./talenttree";

/** A spell learned at a level. */
export interface ClassSpell { spell: string; level: number }

/** What a subclass fills with its spells and spends on others. `decaySeconds`: how long until one is lost outside combat, 0 for never. */
export interface SubclassResource { name: string; max: number; color: string; decaySeconds: number }

/** A rule of a subclass's passive: a type of PASSIVE_TYPES (systems/passives.ts) and its fields. */
export interface PassiveRule { type: string; [field: string]: unknown }

export interface Subclass {
  id: number;
  class_id: number;
  name: string;
  role: string;
  description: string;
  passive_name: string;
  passive_text: string;
  passives: PassiveRule[];
  resource: SubclassResource | null;
  spells: ClassSpell[];
  /** Names of the particles its characters always show, comma separated. */
  look: string;
  look_style: LookStyle;
  talents: TalentTree;
}

/** What is chosen for a character: ids of the classes and subclasses tables. `given`: the subclass is the default of its class, which it has not activated. */
export interface CharacterChoice { classId: number | null; subclassId: number | null; given?: boolean }

function parsed(raw: unknown): unknown {
  if (typeof raw !== "string") return raw;
  try { return JSON.parse(raw); } catch { return null; }
}

/** The spells column, read from either engine: JSON text, or already parsed. Unreadable or wrong entries are dropped. */
export function parseSpells(raw: unknown): ClassSpell[] {
  const value = parsed(raw);
  if (!Array.isArray(value)) return [];
  return value
    .filter((e) => e && typeof e.spell === "string" && e.spell && Number.isFinite(Number(e.level)))
    .map((e) => ({ spell: String(e.spell), level: Math.max(1, Math.floor(Number(e.level))) }))
    .sort((a, b) => a.level - b.level || a.spell.localeCompare(b.spell));
}

export function parsePassives(raw: unknown): PassiveRule[] {
  const value = parsed(raw);
  return Array.isArray(value) ? value.filter((e) => e && typeof e === "object" && typeof e.type === "string" && e.type) : [];
}

export function parseResource(raw: unknown): SubclassResource | null {
  const value = parsed(raw) as any;
  if (!value || typeof value !== "object" || !value.name || !(Number(value.max) >= 1)) return null;
  return { name: String(value.name), max: Math.floor(Number(value.max)), color: String(value.color || "#ffffff"), decaySeconds: Math.max(0, Number(value.decaySeconds) || 0) };
}

function toSubclass(row: any): Subclass {
  return {
    id: Number(row.id),
    class_id: Number(row.class_id),
    name: String(row.name ?? ""),
    role: String(row.role ?? ""),
    description: String(row.description ?? ""),
    passive_name: String(row.passive_name ?? ""),
    passive_text: String(row.passive_text ?? ""),
    passives: parsePassives(row.passives),
    resource: parseResource(row.resource),
    spells: parseSpells(row.spells),
    look: String(row.look ?? ""),
    look_style: styleOf(row.look_style),
    talents: parseTree(row.talents),
  };
}

/** False until the tables and characters.subclass_id are known to be there: until then no class has subclasses. */
let ready = false;

const rows = tableCache<Subclass>("subclasses", async () =>
  ready ? (((await query("SELECT * FROM subclasses")) as any[]) || []).map(toSubclass) : []
);

// What a hit reads: the rows as last listed, without a wait.
let held = new Map<number, Subclass>();

const choices = rowCache<CharacterChoice>("character_class", async (username) => {
  if (!ready) return null;
  const id = await characterIdOf(String(username));
  if (id === null) return null;
  const [row] = ((await query("SELECT class_id, subclass_id, subclass_given FROM characters WHERE id = ?", [id])) as any[]) || [];
  const number = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return row ? { classId: number(row.class_id), subclassId: number(row.subclass_id), given: Number(row.subclass_given) === 1 } : null;
}, { perPlayer: true });

/** The hotbar a character left each subclass with, by the subclass's id. */
const hotbars = rowCache<Record<string, string | null>>("subclass_hotbars", async (username) => {
  const id = ready ? await characterIdOf(String(username)) : null;
  if (id === null) return null;
  const found = ((await query("SELECT subclass_id, hotbar_config FROM subclass_hotbars WHERE character_id = ?", [id])) as any[]) || [];
  return Object.fromEntries(found.map((row) => [String(row.subclass_id), row.hotbar_config ?? null]));
}, { perPlayer: true });

/** The hotbar `username` left the subclass with, or null. */
export const hotbarLeft = async (username: string, subclassId: number): Promise<string | null> => (await hotbars.get(username))?.[String(subclassId)] ?? null;
/** After it was written: `username` left the subclass with this hotbar. */
export const keepHotbarLeft = (username: string, subclassId: number, hotbar: string | null): Promise<void> => hotbars.patch(username, { [String(subclassId)]: hotbar });

const COLUMNS = ["class_id", "name", "role", "description", "passive_name", "passive_text", "passives", "resource", "spells", "look", "look_style", "talents"] as const;

export async function ensureSubclassSchema(): Promise<boolean> {
  ready = false;
  const engine = sqlite() ? "sqlite" : "mysql";
  try {
    await query(SUBCLASSES_TABLE[engine]);
    await query(SUBCLASS_HOTBARS_TABLE[engine]);
    await query(CHARACTER_TALENTS_TABLE[engine]);
    await ensureColumn("characters", "subclass_id", sqlite() ? "INTEGER" : "INT");
    await ensureColumn("characters", "subclass_given", sqlite() ? "INTEGER" : "TINYINT");
    await ensureColumn("subclasses", "look_style", "TEXT");
    await ensureColumn("subclasses", "talents", "TEXT");
    ready = true;
    await subclasses.list();
  } catch (error) {
    ready = false;
    log.warn(`[Classes] The subclass tables or characters.subclass_id could not be added to the database, so there are no subclasses: ${error}`);
  }
  return ready;
}

export const subclassesReady = (): boolean => ready;

const subclasses = {
  async list(): Promise<Subclass[]> {
    if (!ready) return [];
    const all = (await rows.all()).sort((a, b) => a.class_id - b.class_id || a.id - b.id);
    held = new Map(all.map((s) => [s.id, s]));
    return all;
  },
  async get(id: unknown): Promise<Subclass | null> {
    const wanted = Number(id);
    if (id === null || id === undefined || !Number.isInteger(wanted)) return null;
    const one = ready ? await rows.find((s) => s.id === wanted) : null;
    if (one) held.set(wanted, one);
    return one;
  },
  async of(classId: unknown): Promise<Subclass[]> {
    if (classId === null || classId === undefined) return [];
    return (await subclasses.list()).filter((s) => s.class_id === Number(classId));
  },
  /** The subclass a live player has, at once. */
  held(player: any): Subclass | null {
    const id = player?.subclassId;
    return id === null || id === undefined ? null : held.get(Number(id)) ?? null;
  },
  async choiceOf(username: string): Promise<CharacterChoice> {
    return (await choices.get(username)) ?? { classId: null, subclassId: null };
  },
  /** After the database has it. */
  async keepChoice(username: string, choice: CharacterChoice): Promise<void> {
    await choices.set(username, choice);
  },
  /** Insert or update (by id), then the list held. Returns the subclass as saved. */
  async save(s: Omit<Subclass, "id" | "talents"> & { id?: number | null; talents?: TalentTree }): Promise<Subclass | null> {
    const row: Record<(typeof COLUMNS)[number], unknown> = {
      ...s, description: s.description || null, passive_text: s.passive_text || null, look: s.look || null, look_style: styleText(styleOf(s.look_style)),
      passives: JSON.stringify(s.passives), resource: s.resource ? JSON.stringify(s.resource) : null, spells: JSON.stringify(s.spells),
      talents: s.talents?.nodes.length ? JSON.stringify(s.talents) : null,
    };
    const values = COLUMNS.map((k) => row[k]);
    let id = s.id ?? null;
    if (id != null) {
      await query(`UPDATE subclasses SET ${COLUMNS.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...values, id]);
    } else {
      const result = (await query(`INSERT INTO subclasses (${COLUMNS.join(", ")}) VALUES (${COLUMNS.map(() => "?").join(", ")})`, values)) as any;
      id = Number(result?.lastInsertRowid ?? result?.insertId) || null;
    }
    if (id == null) await rows.reload();
    else await rows.put(toSubclass({ ...s, id }), (r) => r.id === id);
    return (await subclasses.list()).find((r) => (id == null ? r.class_id === s.class_id && r.name === s.name : r.id === id)) ?? null;
  },
  /** Its characters have none after it, and are asked to choose again. */
  async remove(id: number): Promise<void> {
    await query("DELETE FROM subclasses WHERE id = ?", [id]);
    await rows.remove((r) => r.id === id);
    await subclasses.list();
  },
  /** The subclasses that teach the spell `name`, as they are without it, and the statements that write them so. `keep` them once those ran. */
  async withoutSpell(name: string): Promise<{ statements: TransactionStatement[]; keep(): Promise<void> }> {
    const same = (spell: string) => spell.toLowerCase() === name.toLowerCase();
    const changed = (await subclasses.list())
      .filter((s) => s.spells.some((e) => same(e.spell)) || treeWithout(s.talents, name))
      .map((s) => ({ ...s, spells: s.spells.filter((e) => !same(e.spell)), talents: treeWithout(s.talents, name) ?? s.talents }));
    return {
      statements: changed.map((s) => ({ sql: "UPDATE subclasses SET spells = ?, talents = ? WHERE id = ?", values: [JSON.stringify(s.spells), s.talents.nodes.length ? JSON.stringify(s.talents) : null, s.id] })),
      async keep() {
        for (const s of changed) await rows.put(s, (r) => r.id === s.id);
        await subclasses.list();
      },
    };
  },
};

export default subclasses;
