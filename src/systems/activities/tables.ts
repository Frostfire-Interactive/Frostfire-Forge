// The tables of activities and rule sets, as store.ts makes them at startup and the setup scripts make them: after those
// of crafting, the gathering areas and the fishing there was. They are filled from what there was before them, and any later start, or another
// engine starting at the same moment, changes nothing of it.
import { addColumn, hasTable, type Ask, type Engine } from "../craftingtables";
import { ORIGINALS, type Builtin } from "./model";

export const ACTIVITY_TABLES: Record<Engine, string[]> = {
  mysql: [
    "CREATE TABLE IF NOT EXISTS activities (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL UNIQUE, builtin VARCHAR(16) DEFAULT NULL UNIQUE, definition TEXT NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS activity_rules (id INT NOT NULL AUTO_INCREMENT PRIMARY KEY, name VARCHAR(64) NOT NULL, activity_id INT NOT NULL, profession_id INT DEFAULT NULL, required_skill INT NOT NULL DEFAULT 0, tools TEXT NOT NULL, gives TEXT NOT NULL, pick VARCHAR(8) NOT NULL DEFAULT 'one', fail_chance DOUBLE NOT NULL DEFAULT 0, fail_until INT NOT NULL DEFAULT 0, colors TEXT NULL, xp INT NOT NULL DEFAULT 0, xp_gray TINYINT(1) NOT NULL DEFAULT 1, creatures TEXT NULL, skill_per_level DOUBLE NOT NULL DEFAULT 0, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL, UNIQUE KEY uq_activity_rules_name (activity_id, name))",
    "CREATE TABLE IF NOT EXISTS activity_tiles (tileset VARCHAR(64) NOT NULL, tile_id INT NOT NULL, activity_id INT NOT NULL, rule_id INT DEFAULT NULL, zones TINYINT(1) NOT NULL DEFAULT 1, PRIMARY KEY (tileset, tile_id, activity_id))",
  ],
  sqlite: [
    "CREATE TABLE IF NOT EXISTS activities (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, builtin TEXT DEFAULT NULL UNIQUE, definition TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)",
    "CREATE TABLE IF NOT EXISTS activity_rules (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL, activity_id INTEGER NOT NULL, profession_id INTEGER DEFAULT NULL, required_skill INTEGER NOT NULL DEFAULT 0, tools TEXT NOT NULL, gives TEXT NOT NULL, pick TEXT NOT NULL DEFAULT 'one', fail_chance REAL NOT NULL DEFAULT 0, fail_until INTEGER NOT NULL DEFAULT 0, colors TEXT DEFAULT NULL, xp INTEGER NOT NULL DEFAULT 0, xp_gray INTEGER NOT NULL DEFAULT 1, creatures TEXT DEFAULT NULL, skill_per_level REAL NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL, UNIQUE (activity_id, name))",
    "CREATE TABLE IF NOT EXISTS activity_tiles (tileset TEXT NOT NULL, tile_id INTEGER NOT NULL, activity_id INTEGER NOT NULL, rule_id INTEGER DEFAULT NULL, zones INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (tileset, tile_id, activity_id))",
  ],
};

/** Room in a rule set's name for the number that tells it from another. */
const NAME_MAX = 58;

const idOf = async (ask: Ask, builtin: Builtin): Promise<number | null> => Number((await ask("SELECT id FROM activities WHERE builtin = ?", [builtin]))?.[0]?.id) || null;

/** The rule set of an activity that says exactly this: one there already, or a new one named after `item`. */
async function ruleSaying(ask: Ask, ignore: string, activity: number, item: string, says: Record<string, unknown>): Promise<number> {
  for (let n = 1; ; n++) {
    const name = `${item.slice(0, NAME_MAX)}${n > 1 ? ` ${n}` : ""}`;
    const held = async () => (await ask("SELECT id, tools, profession_id, required_skill, gives, fail_chance, fail_until, colors FROM activity_rules WHERE activity_id = ? AND LOWER(name) = LOWER(?)", [activity, name]))?.[0];
    if (!(await held())) {
      const row = { name, activity_id: activity, tools: "[]", ...says };
      await ask(`${ignore} INTO activity_rules (${Object.keys(row).join(", ")}) VALUES (${Object.keys(row).map(() => "?").join(", ")})`, Object.values(row));
    }
    const found = await held();
    if (!found) throw new Error(`the rule set ${name} was not kept`);
    if (Object.entries(says).every(([column, value]) => String(found[column] ?? "") === String(value ?? ""))) return Number(found.id);
  }
}

const listIn = (text: unknown): any[] => {
  try {
    const list = JSON.parse(String(text ?? ""));
    return Array.isArray(list) ? list : [];
  } catch {
    return [];
  }
};

/** What was caught, as a rule set gives it. */
const givesOf = (catches: unknown): string => JSON.stringify(listIn(catches)
  .filter((one) => typeof one?.item === "string" && Number(one.chance) > 0)
  .map((one) => ({ item: one.item, chance: Number(one.chance), min: 1, max: 1, skill: Number(one.skill) || 0 })));

/** Fishing and crafting were stored before they could be played by their steps, and changed: they get those they have by now. */
async function fillOriginals(ask: Ask): Promise<void> {
  for (const row of (await ask("SELECT id, builtin, definition FROM activities WHERE builtin IN ('fishing', 'crafting')")) ?? []) {
    let steps: unknown;
    try {
      steps = JSON.parse(row.definition)?.steps;
    } catch {
      continue;
    }
    if (!Array.isArray(steps) || steps.length > 0) continue;
    const { name: _name, ...definition } = ORIGINALS[row.builtin as Builtin];
    await ask("UPDATE activities SET definition = ? WHERE id = ? AND definition = ?", [JSON.stringify(definition), row.id, row.definition]);
  }
}

/** Tiles in one statement. */
const TILE_ROWS = 400;

/** Gives every fishing ground and fishable tile the rule sets that say what it did, once: a tile unmarked later is not marked again. */
async function carryFishing(ask: Ask, engine: Engine, ignore: string): Promise<void> {
  const fishing = await idOf(ask, "fishing");
  if (!fishing) return;
  const hasGrounds = await hasTable(ask, engine, "fishing_grounds");
  const saysOf = (ground: any, tools: string) => ({
    profession_id: ground.profession_id, required_skill: Number(ground.required_skill) || 0, tools, gives: givesOf(ground.catches),
    fail_chance: Number(ground.escape_chance) || 0, fail_until: Number(ground.escape_until) || 0, colors: ground.colors ?? null,
  });
  const grounds = new Map<number, any>();
  if (hasGrounds) {
    await addColumn(ask, engine, "fishing_grounds", "rule_id", engine === "sqlite" ? "INTEGER DEFAULT NULL" : "INT NULL");
    for (const ground of (await ask("SELECT id, name, profession_id, required_skill, catches, escape_chance, escape_until, colors, rule_id FROM fishing_grounds ORDER BY id")) ?? []) {
      grounds.set(Number(ground.id), ground);
      if (ground.rule_id) continue;
      // Zones name it, and take the tools of the tile: which ones do is not known here.
      const rule = await ruleSaying(ask, ignore, fishing, String(ground.name), saysOf(ground, "[]"));
      await ask("UPDATE fishing_grounds SET rule_id = ? WHERE id = ? AND rule_id IS NULL", [rule, ground.id]);
    }
  }

  if (!(await hasTable(ask, engine, "fishing_tiles"))) return;
  await addColumn(ask, engine, "fishing_tiles", "tools", engine === "sqlite" ? "TEXT" : "TEXT NULL");
  await addColumn(ask, engine, "fishing_tiles", "ground_id", engine === "sqlite" ? "INTEGER" : "INT NULL");
  await addColumn(ask, engine, "fishing_tiles", "carried", engine === "sqlite" ? "INTEGER NOT NULL DEFAULT 0" : "TINYINT(1) NOT NULL DEFAULT 0");
  const alike = new Map<string, any[]>();
  for (const tile of (await ask("SELECT tileset, tile_id, catches, tools, ground_id FROM fishing_tiles WHERE carried = 0 ORDER BY tileset, tile_id")) ?? []) {
    const says = JSON.stringify([String(tile.tileset).toLowerCase(), tile.ground_id, tile.catches, tile.tools]);
    alike.set(says, [...(alike.get(says) ?? []), tile]);
  }
  for (const tiles of alike.values()) {
    const [{ tileset, catches, ...one }] = tiles as [any];
    const ground = grounds.get(Number(one.ground_id)), tools = JSON.stringify(listIn(one.tools).filter((tool) => typeof tool === "string" && tool.trim()));
    const gives = givesOf(catches), ids = tiles.map((tile) => tile.tile_id);
    const rule = ground ? await ruleSaying(ask, ignore, fishing, String(ground.name), saysOf(ground, tools))
      : gives === "[]" ? null
      : await ruleSaying(ask, ignore, fishing, JSON.parse(gives)[0].item, { profession_id: null, tools, gives });
    for (let at = 0; at < ids.length; at += TILE_ROWS) {
      const some = ids.slice(at, at + TILE_ROWS);
      if (rule) {
        await ask(`${ignore} INTO activity_tiles (tileset, tile_id, activity_id, rule_id, zones) VALUES ${some.map(() => "(?, ?, ?, ?, ?)").join(", ")}`,
          some.flatMap((id) => [String(tileset).toLowerCase(), id, fishing, rule, ground ? 0 : 1]));
      }
      await ask(`UPDATE fishing_tiles SET carried = 1 WHERE tileset = ? AND tile_id IN (${some.map(() => "?").join(", ")})`, [tileset, ...some]);
    }
  }
}

/** Makes the tables, puts the originals in, and gives what was gathered, fished and crafted before them the rule sets and activity that say what it did. */
export async function makeActivityTables(ask: Ask, engine: Engine): Promise<void> {
  const ignore = engine === "sqlite" ? "INSERT OR IGNORE" : "INSERT IGNORE";
  for (const sql of ACTIVITY_TABLES[engine]) await ask(sql);
  // those that came after the table
  await addColumn(ask, engine, "activity_rules", "creatures", engine === "sqlite" ? "TEXT DEFAULT NULL" : "TEXT NULL");
  await addColumn(ask, engine, "activity_rules", "skill_per_level", engine === "sqlite" ? "REAL NOT NULL DEFAULT 0" : "DOUBLE NOT NULL DEFAULT 0");
  // In one statement, so that another engine finds all of them or none. With none at all there is nothing to practice.
  if (Number((await ask("SELECT COUNT(*) AS count FROM activities"))?.[0]?.count) === 0) {
    const originals = Object.entries(ORIGINALS).map(([builtin, { name, ...definition }]) => [name, builtin, JSON.stringify(definition)]);
    await ask(`${ignore} INTO activities (name, builtin, definition) VALUES ${originals.map(() => "(?, ?, ?)").join(", ")}`, originals.flat());
  }

  await fillOriginals(ask);
  await carryFishing(ask, engine, ignore);
  const crafting = await idOf(ask, "crafting");
  if (crafting) await ask("UPDATE crafting_recipes SET activity_id = ? WHERE activity_id = 0", [crafting]);

  const hasAreas = await hasTable(ask, engine, "gathering_areas");
  if (hasAreas) {
    await addColumn(ask, engine, "gathering_areas", "rule_id", engine === "sqlite" ? "INTEGER DEFAULT NULL" : "INT NULL");
    const gathering = await idOf(ask, "gathering");
    const left: any[] = gathering ? (await ask("SELECT id, item, quantity_min, quantity_max, profession_id, required_skill, colors FROM gathering_areas WHERE rule_id IS NULL ORDER BY id")) ?? [] : [];
    for (const area of left) {
      const rule = await ruleSaying(ask, ignore, gathering!, String(area.item), {
        profession_id: area.profession_id ?? null, required_skill: Number(area.required_skill) || 0, colors: area.colors ?? null,
        gives: JSON.stringify([{ item: String(area.item), chance: 100, min: Number(area.quantity_min), max: Number(area.quantity_max), skill: 0 }]),
      });
      await ask("UPDATE gathering_areas SET rule_id = ? WHERE id = ? AND rule_id IS NULL", [rule, area.id]);
    }
  }

  const unfilled: any[] = (await ask("SELECT id FROM professions WHERE activities IS NULL")) ?? [];
  if (unfilled.length === 0) return;
  const uses = async (table: string) => new Set(((await ask(`SELECT DISTINCT profession_id FROM ${table}`)) ?? []).map((row: any) => Number(row.profession_id)));
  const practiced: Array<[number | null, Set<unknown>]> = [
    [await idOf(ask, "gathering"), hasAreas ? await uses("gathering_areas") : new Set()],
    [crafting, await uses("crafting_recipes")],
    [await idOf(ask, "fishing"), (await hasTable(ask, engine, "fishing_grounds")) ? await uses("fishing_grounds") : new Set()],
  ];
  for (const { id } of unfilled) {
    const has = practiced.filter(([activity, by]) => activity !== null && by.has(Number(id))).map(([activity]) => activity);
    await ask("UPDATE professions SET activities = ? WHERE id = ? AND activities IS NULL", [JSON.stringify(has), id]);
  }
}
