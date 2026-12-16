// What the profession editor's kinds of record have in common: how a save or a delete is answered, and the words that
// say what still uses a record.
import query from "../../controllers/sqldatabase";

/**
 * Whether a save or a delete was done: with what to tell its admin, the maps whose stations look different now, the id of
 * what was saved, and whether what is gathered changed with it. Not done: which fields are wrong, by their path.
 */
export type Outcome = { ok: true; notes?: string[]; maps?: string[]; id?: number | null; played?: boolean } | { ok: false; message: string; fields?: Record<string, string> };

export const refuse = (message: string, fields?: Record<string, string>) => ({ ok: false as const, message, ...(fields && { fields }) });
/** The id a packet names, or null for a new record. */
export const idIn = (raw: any): number | null => (raw?.id === undefined || raw?.id === null || raw?.id === "" ? null : Number(raw.id));
export const lower = (value: unknown) => String(value ?? "").trim().toLowerCase();

const NAMED = 5;

/** "A", "A and B", "A, B and C". */
const inWords = (parts: string[]) => (parts.length < 2 ? parts.join("") : `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}`);

/** "the recipe A" or "the recipes A and B", or nothing for none. Past a few names the rest are counted. */
export function listed(word: string, names: string[]): string[] {
  if (names.length === 0) return [];
  const shown = names.length > NAMED ? [...names.slice(0, NAMED), `${names.length - NAMED} more`] : names;
  return [`the ${word}${names.length > 1 ? "s" : ""} ${inWords(shown)}`];
}

/** "1 tile" or "12 tiles", or nothing for none. */
export const counted = (n: number, word: string): string[] => (n ? [`${n} ${word}${n === 1 ? "" : "s"}`] : []);

/** Why a record cannot be deleted: what it is used by, and on. Null when nothing uses it. */
export function usedWords(name: string, by: string[], on: string[] = []): string | null {
  const said = [by.length ? `by ${inWords(by)}` : "", on.length ? `on ${inWords(on)}` : ""].filter(Boolean);
  return said.length ? `${name} is used ${said.join(" and ")}.` : null;
}

/** Writes a record: a new row with no id, else the row of that id. */
export async function writeRow(table: string, id: string | number | null, row: Record<string, unknown>, by: string): Promise<void> {
  const entries = Object.entries({ ...row, updated_at: Date.now(), updated_by: by });
  const columns = entries.map(([column]) => column), values = entries.map(([, value]) => value);
  if (id === null) await query(`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`, values);
  else await query(`UPDATE ${table} SET ${columns.map((column) => `${column} = ?`).join(", ")} WHERE id = ?`, [...values, id]);
}
