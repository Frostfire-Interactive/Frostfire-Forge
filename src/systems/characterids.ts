import query from "../controllers/sqldatabase";
import { onForgetPlayer } from "../services/datacache";
import playerCache from "../services/playermanager";
import { nameKey } from "./characterstore";

/** Whether `id` is a characters.id as given (a whole number above 0). */
const isId = (id: unknown): id is number => Number.isInteger(Number(id)) && Number(id) > 0;

/**
 * How long the id of a character who is not online is kept. Characters are made and deleted by the gateway, which does
 * not say so here, but the name of a deleted one is kept from others for days (CHARACTER_DELETE_GRACE_DAYS): a name
 * cannot be another character's within this time.
 */
const ID_KEPT_MS = 60_000;
const IDS_MOST = 10_000;
const ids = new Map<string, { id: number; until: number }>();
onForgetPlayer((username) => { if (username === null) ids.clear(); else ids.delete(nameKey(username)); });

/** `fresh`: asks the database whether the character is still there, for what cannot be taken back (an item sent to them). */
export async function characterIdOf(name: string | null | undefined, fresh = false): Promise<number | null> {
  if (!name) return null;
  const key = nameKey(name);
  const online = (playerCache as any)?.getByUsername?.(key);
  if (online && isId(online.characterId)) return Number(online.characterId);
  const kept = ids.get(key);
  if (kept && !fresh && kept.until > Date.now()) return kept.id;
  const rows = (await query("SELECT id FROM characters WHERE name_key = ? AND deleted_at IS NULL LIMIT 1", [key])) as any[];
  const id = Array.isArray(rows) ? rows[0]?.id : undefined;
  ids.delete(key);
  if (!isId(id)) return null;
  // (a login's worker holds nothing: see datacache.ts)
  if (Bun.isMainThread) {
    if (ids.size >= IDS_MOST) ids.clear();
    ids.set(key, { id: Number(id), until: Date.now() + ID_KEPT_MS });
  }
  return Number(id);
}

export async function accountNameOf(name: string | null | undefined): Promise<string | null> {
  if (!name) return null;
  const key = nameKey(name);
  const online = (playerCache as any)?.getByUsername?.(key);
  if (online?.accountUsername) return String(online.accountUsername).toLowerCase();
  const rows = (await query(
    "SELECT a.username FROM characters c JOIN accounts a ON a.id = c.account_id WHERE c.name_key = ? AND c.deleted_at IS NULL LIMIT 1",
    [key]
  )) as any[];
  const found = Array.isArray(rows) ? rows[0]?.username : undefined;
  return found ? String(found).toLowerCase() : null;
}

/** The names of every character (not deleted) of the account the character named `name` belongs to, itself among them. */
export async function siblingNamesOf(name: string | null | undefined): Promise<string[]> {
  if (!name) return [];
  const rows = (await query(
    "SELECT o.name FROM characters c JOIN characters o ON o.account_id = c.account_id WHERE c.name_key = ? AND c.deleted_at IS NULL AND o.deleted_at IS NULL ORDER BY o.id",
    [nameKey(name)]
  )) as any[];
  const names = Array.isArray(rows) ? rows.map((row) => String(row.name)) : [];
  return names.length ? names : [String(name)];
}

export async function currentNames(names: string[]): Promise<Map<string, string>> {
  const keys = [...new Set(names.map((name) => nameKey(String(name ?? "").trim())).filter(Boolean))];
  const found = new Map<string, string>();
  if (!keys.length) return found;
  const rows = (await query(
    `SELECT name_key, name FROM characters WHERE deleted_at IS NULL AND name_key IN (${keys.map(() => "?").join(", ")})`,
    keys
  )) as any[];
  for (const row of Array.isArray(rows) ? rows : []) found.set(String(row.name_key), String(row.name));
  return found;
}

/** An error a write throws for a name that is no character's: nothing is written for it. */
export class NoSuchCharacter extends Error {
  constructor(name: string) {
    super(`There is no character named ${name}`);
    this.name = "NoSuchCharacter";
  }
}

/** characterIdOf for a write: a name that is no character's throws NoSuchCharacter. */
export async function needCharacterId(name: string | null | undefined): Promise<number> {
  const id = await characterIdOf(name);
  if (id === null) throw new NoSuchCharacter(String(name ?? ""));
  return id;
}

/** The names of every character (not deleted) of account `accountId`. None for an id that is no account's. */
export async function accountCharacterNames(accountId: number): Promise<string[]> {
  if (!isId(accountId)) return [];
  const rows = (await query("SELECT name FROM characters WHERE account_id = ? AND deleted_at IS NULL ORDER BY id", [Number(accountId)])) as any[];
  return Array.isArray(rows) ? rows.map((row) => String(row.name)) : [];
}
