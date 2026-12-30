import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { hasColumn, sqlite } from "./columns";

// Mana was once named stamina, in the columns of the tables, the keys of the game settings and the stat that an effect
// changes. A database made before then gets the new names here, once: when the server starts and when the setup runs, before
// anything reads them.

/** Table, the name before and the name now. */
export const RENAMED_COLUMNS: readonly (readonly [string, string, string])[] = [
  ["classes", "max_stamina", "max_mana"],
  ["items", "restore_stamina", "restore_mana"],
  ["items", "stat_stamina", "stat_mana"],
  ["stats", "stamina", "mana"],
  ["stats", "max_stamina", "max_mana"],
  ["stats", "stat_stamina", "stat_mana"],
];

/** Setting keys, the name before and the name now. */
export const RENAMED_SETTINGS: readonly (readonly [string, string])[] = [
  ["maxStamina", "maxMana"],
  ["staminaRegenPercent", "manaRegenPercent"],
  ["staminaRegenRestPercent", "manaRegenRestPercent"],
];

/** Texts in which an effect names the stat it changes. */
const EFFECT_TEXTS: readonly (readonly [string, string])[] = [["spells", "effects"], ["subclasses", "talents"]];

/** Renames what a database made before still names stamina. `lite`: it is a SQLite database (the setup for one runs whatever the settings name). */
export async function renameStaminaToMana(lite: boolean = sqlite()): Promise<void> {
  let renamed = 0;
  for (const [table, before, now] of RENAMED_COLUMNS) {
    if (!(await hasColumn(table, before, lite)) || (await hasColumn(table, now, lite))) continue;
    try {
      await query(`ALTER TABLE ${table} RENAME COLUMN ${before} TO ${now}`);
      renamed++;
    } catch (error) {
      // (another realm that starts at the same moment may have done it)
      if (!(await hasColumn(table, now, lite))) throw error;
    }
  }
  if (await hasColumn("game_settings", "setting_key", lite)) {
    for (const [before, now] of RENAMED_SETTINGS) {
      const saved = (await query("SELECT setting_key FROM game_settings WHERE setting_key IN (?, ?)", [before, now])) as { setting_key: string }[];
      if (!saved.some((row) => row.setting_key === before)) continue;
      if (saved.some((row) => row.setting_key === now)) await query("DELETE FROM game_settings WHERE setting_key = ?", [before]);
      else await query("UPDATE game_settings SET setting_key = ? WHERE setting_key = ?", [now, before]);
      renamed++;
    }
  }
  // (only a database that had the old columns can have the old name in its effects)
  if (renamed === 0) return;
  for (const [table, column] of EFFECT_TEXTS) {
    if (!(await hasColumn(table, column, lite))) continue;
    await query(`UPDATE ${table} SET ${column} = REPLACE(${column}, ?, ?) WHERE ${column} LIKE ?`, ['"stamina"', '"mana"', '%"stamina"%']);
  }
  log.success(`Renamed stamina to mana in the database (${renamed} columns and settings).`);
}
