import query, { type TransactionStatement } from "../controllers/sqldatabase";
import log from "../modules/logger";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import { packetManager } from "../socket/packet_manager";
import { tableCache } from "../services/datacache";
import spells from "./spells";
import { Events, listener } from "./events";
import { styleOf, styleText, type LookStyle } from "./bodylook";
import { CLASSES_TABLE } from "./classtable";
import { ensureColumn, sqlite } from "./columns";
import { taughtTo } from "./talents";
import subclasses, { parseSpells, type ClassSpell } from "./subclasses";

export { parseSpells, type ClassSpell };
/** An item a new character of a class starts with, and how many. */
export interface ClassItem { item: string; quantity: number }

export interface CharacterClass {
  id: number;
  name: string;
  description: string;
  max_health: number;
  max_stamina: number;
  stat_damage: number;
  stat_healing: number;
  stat_armor: number;
  stat_critical_chance: number;
  stat_critical_damage: number;
  stat_avoidance: number;
  spells: ClassSpell[];
  items: ClassItem[];
  /** Names of the particles its characters always show, comma separated. */
  look: string;
  look_style: LookStyle;
  /** The id of the subclass its characters have until they activate one; null for none. */
  default_subclass?: number | null;
}

/** The base stats a class sets, as the stats table names them. */
export const STAT_COLUMNS = ["max_health", "max_stamina", "stat_damage", "stat_healing", "stat_armor", "stat_critical_chance", "stat_critical_damage", "stat_avoidance"] as const;

/** The items column, read as the spells column is. Unreadable or wrong entries are dropped. */
export function parseItems(raw: unknown): ClassItem[] {
  let value: unknown = raw;
  if (typeof raw === "string") {
    try { value = JSON.parse(raw); } catch { return []; }
  }
  if (!Array.isArray(value)) return [];
  return value
    .filter((e) => e && typeof e.item === "string" && e.item && Number.isFinite(Number(e.quantity)))
    .map((e) => ({ item: String(e.item), quantity: Math.max(1, Math.floor(Number(e.quantity))) }));
}

function toClass(row: any): CharacterClass {
  return {
    id: Number(row.id),
    name: String(row.name ?? ""),
    description: String(row.description ?? ""),
    max_health: Number(row.max_health) || 0,
    max_stamina: Number(row.max_stamina) || 0,
    stat_damage: Number(row.stat_damage) || 0,
    stat_healing: Number(row.stat_healing) || 0,
    stat_armor: Number(row.stat_armor) || 0,
    stat_critical_chance: Number(row.stat_critical_chance) || 0,
    stat_critical_damage: Number(row.stat_critical_damage) || 0,
    stat_avoidance: Number(row.stat_avoidance) || 0,
    spells: parseSpells(row.spells),
    items: parseItems(row.items),
    look: String(row.look ?? ""),
    look_style: styleOf(row.look_style),
    default_subclass: Number(row.default_subclass) || null,
  };
}

/** False until the table and the column are known to be there: until then there are no classes and no character is asked for. */
let ready = false;

const classRows = tableCache<CharacterClass>("classes", async () =>
  ready ? (((await query("SELECT * FROM classes")) as any[]) || []).map(toClass) : []
);

export async function ensureClassSchema(): Promise<boolean> {
  ready = false;
  try {
    await query(CLASSES_TABLE[sqlite() ? "sqlite" : "mysql"]);
    await ensureColumn("classes", "items", "TEXT");
    await ensureColumn("classes", "look", "TEXT");
    await ensureColumn("classes", "look_style", "TEXT");
    await ensureColumn("classes", "default_subclass", sqlite() ? "INTEGER" : "INT");
    await ensureColumn("accounts", "class_id", sqlite() ? "INTEGER" : "INT");
    ready = true;
  } catch (error) {
    log.warn(`[Classes] The classes table or accounts.class_id could not be added to the database, so characters and classes stay off: ${error}`);
  }
  // the class editor's permission, so it can be granted where the permissions are picked from a list
  try {
    await query(`INSERT ${sqlite() ? "OR IGNORE" : "IGNORE"} INTO permission_types (name) VALUES ('tools.class_editor')`);
  } catch {
    // no permission_types table: nothing lists them
  }
  return ready;
}

/** Whether the classes table and accounts.class_id are there. */
export const classesReady = (): boolean => ready;

const classes = {
  async list(): Promise<CharacterClass[]> {
    return ready ? (await classRows.all()).sort((a, b) => a.name.localeCompare(b.name)) : [];
  },
  async get(id: unknown): Promise<CharacterClass | null> {
    const wanted = Number(id);
    if (!ready || !Number.isInteger(wanted)) return null;
    return classRows.find((c) => c.id === wanted);
  },
  /** Insert or update (by id), then the list held. Returns the class as saved. */
  async save(c: Omit<CharacterClass, "id"> & { id?: number | null }): Promise<CharacterClass | null> {
    const values = [c.name, c.description || null, ...STAT_COLUMNS.map((k) => c[k]), JSON.stringify(c.spells), JSON.stringify(c.items), c.look || null, styleText(styleOf(c.look_style)), c.default_subclass ?? null];
    const columns = ["name", "description", ...STAT_COLUMNS, "spells", "items", "look", "look_style", "default_subclass"];
    let id = c.id ?? null;
    if (id != null) {
      await query(`UPDATE classes SET ${columns.map((k) => `${k} = ?`).join(", ")} WHERE id = ?`, [...values, id]);
    } else {
      const result = (await query(`INSERT INTO classes (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, values)) as any;
      id = Number(result?.lastInsertRowid ?? result?.insertId) || null;
    }
    if (id == null) {
      // no id came back: the table is read again
      await classRows.reload();
      return classRows.find((row) => row.name === c.name);
    }
    const saved = toClass({ ...c, id, spells: c.spells, items: c.items });
    await classRows.put(saved, (row) => row.id === saved.id);
    return saved;
  },
  async remove(id: number): Promise<void> {
    await query("DELETE FROM classes WHERE id = ?", [id]);
    await classRows.remove((row) => row.id === id);
  },
  /** The classes and subclasses that teach the spell `name`, as they are without it, and the statements that write them so. `keep` them once those ran. */
  async withoutSpell(name: string): Promise<{ statements: TransactionStatement[]; keep(): Promise<void> }> {
    const same = (spell: string) => spell.toLowerCase() === name.toLowerCase();
    const changed = (await classes.list())
      .filter((c) => c.spells.some((e) => same(e.spell)))
      .map((c) => ({ ...c, spells: c.spells.filter((e) => !same(e.spell)) }));
    const under = await subclasses.withoutSpell(name);
    return {
      statements: [...changed.map((c) => ({ sql: "UPDATE classes SET spells = ? WHERE id = ?", values: [JSON.stringify(c.spells), c.id] })), ...under.statements],
      async keep() {
        for (const c of changed) await classRows.put(c, (row) => row.id === c.id);
        await under.keep();
      },
    };
  },
  async characterRequired(characterClass: unknown): Promise<boolean> {
    if (!ready || characterClass !== null && characterClass !== undefined) return false;
    return (await classes.list()).length > 0;
  },
  /** What a character of a class, and of a subclass of it with its talents, knows at `level` and did not yet: learned, and answered by name. */
  async learnUpTo(username: string, classId: unknown, level: number, subclassId?: unknown): Promise<string[]> {
    const c = await classes.get(classId);
    if (!c || !username) return [];
    const under = await subclasses.get(subclassId);
    const teaches = under && under.class_id === c.id ? [...c.spells, ...under.spells, ...await taughtTo(username, under, level)].sort((a, b) => a.level - b.level) : c.spells;
    const known = new Set((await spells.listLearned(username)).map((s) => s.toLowerCase()));
    const learned: string[] = [];
    for (const entry of teaches) {
      if (entry.level > level || known.has(entry.spell.toLowerCase())) continue;
      if (!(await spells.find(entry.spell))) continue;
      await spells.learnSpell(username, entry.spell);
      known.add(entry.spell.toLowerCase());
      learned.push(entry.spell);
    }
    return learned;
  },
};

/** Reads a live player's spells again and sends them their spell book. */
export async function sendSpellBook(player: any): Promise<void> {
  player.learnedSpells = await spells.learnedDetails(player.username, player);
  const spellBook: Record<string, any> = {};
  for (const [name, spell] of Object.entries(player.learnedSpells || {}) as [string, any][]) {
    spellBook[name] = { ...spell, spriteUrl: getSpriteUrl(spell.icon) };
  }
  if (player.wt?.readyState !== 1) return;
  try { for (const p of packetManager.spells(spellBook)) player.wt.send(p); } catch { /* closing */ }
}

/** A live player is sent their spell book again and told what they learned. */
export async function teach(player: any, learned: string[]): Promise<void> {
  if (!learned.length || !player?.wt) return;
  const had = player.learnedSpells ?? {};
  await sendSpellBook(player);
  const send = (packets: any[]) => {
    if (player.wt?.readyState !== 1) return;
    try { for (const p of packets) player.wt.send(p); } catch { /* closing */ }
  };
  const names = new Set(await Promise.all(learned.map((name) => spells.shownName(name))));
  for (const name of names) {
    const words = name.replaceAll("_", " ");
    send(packetManager.notify({ message: had[name] ? `Your ${words} is stronger now.` : `You have learned ${words}.` }));
  }
}

// A character reaching a level learns its class's spells for it (and any it missed on the way).
listener.on(Events.PLAYER_LEVEL_UP, async ({ player, level }: any) => {
  try {
    if (player?.characterClass == null) return;
    const reached = Number(level ?? player?.stats?.level) || 1;
    await teach(player, await classes.learnUpTo(player.username, player.characterClass, reached, player.subclassId));
  } catch (error) {
    log.error(`[Classes] Spells for ${player?.username} at level ${level} could not be learned: ${error}`);
  }
});

export default classes;
