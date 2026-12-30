import query from "../controllers/sqldatabase";

export const sqlite = (): boolean => (process.env.DATABASE_ENGINE || "mysql") === "sqlite";

export async function hasColumn(table: string, column: string, lite: boolean = sqlite()): Promise<boolean> {
  if (lite) {
    const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`, [table])) as any[];
    return new RegExp(`\\b${column}\\b`).test(String(rows?.[0]?.sql || ""));
  }
  const rows = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  )) as any[];
  return Number(rows?.[0]?.count) > 0;
}

/** Adds a column if it is missing. Another realm starting at the same moment may have added it first. */
export async function ensureColumn(table: string, column: string, type: string): Promise<void> {
  if (await hasColumn(table, column)) return;
  try {
    await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${type} DEFAULT NULL`);
  } catch (error) {
    if (!(await hasColumn(table, column))) throw error;
  }
}
