import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { addColumn } from "./craftingtables";

/**
 * The Healing stat of items, characters and classes, added to a database made before it.
 * classes comes last: the Gateway writes a new character's Healing once a class row has the column, and stats must have it by then.
 */
export async function ensureHealingColumns(ask: Parameters<typeof addColumn>[0] = query, engine: "mysql" | "sqlite" = process.env.DATABASE_ENGINE === "sqlite" ? "sqlite" : "mysql"): Promise<void> {
  const int = engine === "sqlite" ? "INTEGER" : "INT";
  try {
    await addColumn(ask, engine, "items", "stat_healing", `${int} DEFAULT NULL`);
    await addColumn(ask, engine, "stats", "stat_healing", `${int} NOT NULL DEFAULT 0`);
    await addColumn(ask, engine, "classes", "stat_healing", `${int} NOT NULL DEFAULT 0`);
  } catch (error) {
    log.error(`[Stats] stat_healing is not in place, and players cannot be loaded until it is: ${error}`);
  }
}
