import query, { transaction, type TransactionStatement } from "../controllers/sqldatabase";
import assetCache from "../services/assetCache";
import { rowCache, dropRows, turns } from "../services/datacache";
import log from "../modules/logger";
import { characterIdOf, needCharacterId } from "./characterids";
import { castable, firstRank, learnedBook } from "./spellranks";

/** A row of the learned_spells table. */
type LearnedRow = { spell: string };

const learnedRows = rowCache<LearnedRow[]>("learned_spells", async (username) => {
  const characterId = await characterIdOf(String(username));
  if (characterId === null) return [];
  return (await query("SELECT spell FROM learned_spells WHERE character_id = ?", [characterId])) as LearnedRow[] || [];
}, { perPlayer: true });

const oneAtATime = turns();

// The rows a WHERE on a spell's name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: string, b: string) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

function writeLearned(username: string, sql: string, values: unknown[], left: (held: LearnedRow[], result: any) => LearnedRow[]) {
  return oneAtATime(username, async () => {
    const held = (await learnedRows.get(username)) ?? [];
    try {
      const result = await query(sql, values);
      await learnedRows.set(username, left(held, result));
      return result;
    } catch (error) {
      await learnedRows.drop(username);
      throw error;
    }
  });
}

/** Gives the spells table its replaces column, on a database set up before spells had ranks. */
export async function ensureReplacesColumn(): Promise<void> {
  try {
    await query("SELECT replaces FROM spells LIMIT 1");
  } catch {
    try {
      await query("ALTER TABLE spells ADD COLUMN replaces VARCHAR(255) NULL DEFAULT NULL");
      log.info("Added the replaces column to the spells table");
    } catch (error) {
      log.error(`Could not add the replaces column to the spells table, so no spell is a rank of another: ${error}`);
    }
  }
}

const spells = {
  async add(spell: SpellData) {
    if (!spell?.name) return;
    return await query(
      "INSERT IGNORE INTO spells (name, damage, mana, type, range, cast_time, description, can_move, effects) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [spell.name, spell.damage, spell.mana, spell.type, spell.range, spell.cast_time, spell.description, spell.can_move || 0, JSON.stringify(spell.effects || [])]
    );
  },
  async remove(spell: SpellData) {
    if (!spell?.name) return;
    return await query("DELETE FROM spells WHERE name = ?", [spell.name]);
  },
  async find(identifier: number | string) {
    const spells = await assetCache.get("spells") as SpellData[];
    if (typeof identifier === "number") {
      return spells.find((spell) => spell.id === identifier);
    } else {
      return spells.find((spell) => spell.name === identifier);
    }
  },
  /** What a player casts when they ask for `asked`, with the id its cooldown is kept under. Null when they do not know it. */
  async castable(asked: SpellData, learnedSpells: Record<string, any> | null | undefined) {
    return castable(((await assetCache.get("spells")) as SpellData[] | null) || [], asked, learnedSpells);
  },
  /** The name players see a spell under: that of its first rank. */
  async shownName(name: string): Promise<string> {
    return firstRank(((await assetCache.get("spells")) as SpellData[] | null) || [], name)?.name ?? name;
  },
  async update(spell: SpellData) {
    if (!spell?.name) return;
    const result = await query(
        "UPDATE spells SET damage = ?, mana = ?, type = ?, range = ?, cast_time = ?, description = ?, can_move = ?, effects = ? WHERE name = ?",
        [spell.damage, spell.mana, spell.type, spell.range, spell.cast_time, spell.description, spell.can_move, JSON.stringify(spell.effects || []), spell.name]
    );
    if (result) {
      const spells = await assetCache.get("spells") as SpellData[];
      const index = spells.findIndex((s) => s.name === spell.name);
      spells[index] = spell;
      assetCache.set("spells", spells).catch((error) => log.error(`The spell ${spell.name} could not be written to the cache: ${error}`));
    }
  },
  async list() {
    return await query("SELECT * FROM spells");
  },
  async learnSpell(username: string, spellName: string) {
    try {
      return await writeLearned(
        username,
        "INSERT IGNORE INTO learned_spells (character_id, spell) VALUES (?, ?)",
        [await needCharacterId(username), spellName],
        // The table has no key a second row of the same spell would break: a row is added unless the database says none was.
        (held, result) => (Number(result?.affectedRows ?? result?.count) === 0 ? held : [...held, { spell: spellName }])
      );
    } finally {
      // Who knows this spell changed, or may have if the statement failed: the spell editor's list of them is read again.
      await dropRows("spell_usage", String(spellName).toLowerCase());
    }
  },
  async unlearnSpell(username: string, spellName: string) {
    try {
      return await writeLearned(
        username,
        "DELETE FROM learned_spells WHERE character_id = ? AND spell = ?",
        [await needCharacterId(username), spellName],
        (held) => held.filter((row) => !sameName(row.spell, spellName))
      );
    } finally {
      await dropRows("spell_usage", String(spellName).toLowerCase());
    }
  },
  /**
   * Deletes the spell `name`, whose rows have the ids `ids`, whatever uses it: everyone who learned it forgets it, creatures
   * lose the abilities that cast it, and the next rank of it becomes the next rank of `below` (null: a first rank). `also` is
   * run with it. All of it is done, or none.
   */
  async deleteForEveryone(name: string, ids: readonly number[], below: string | null, also: TransactionStatement[] = []): Promise<void> {
    try {
      await transaction([
        { sql: "DELETE FROM learned_spells WHERE spell = ?", values: [name] },
        { sql: "UPDATE spells SET replaces = ? WHERE replaces = ?", values: [below, name] },
        ...(ids.length > 0 ? [{ sql: "DELETE FROM creature_abilities WHERE spell_id IN (?)", values: [ids] }] : []),
        ...also,
        { sql: "DELETE FROM spells WHERE name = ?", values: [name] },
      ]);
    } finally {
      // Any player may have held it, online or not.
      await learnedRows.clear();
      await dropRows("spell_usage", String(name).toLowerCase());
    }
  },
  async listLearned(username: string): Promise<string[]> {
    if (!username) return [];
    const rows = (await learnedRows.get(username)) ?? [];
    return rows.map((row) => row.spell);
  },
  // What a live player's learnedSpells holds, as at login (socket/authentication.ts): the highest rank they know of each spell.
  async learnedDetails(username: string) {
    const all = await assetCache.get("spells") as SpellData[];
    return learnedBook(Array.isArray(all) ? all : [], await spells.listLearned(username));
  }
};

export default spells;
