import { beforeEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule, standInFor } from "./setup";

process.env.DATABASE_ENGINE = "sqlite";
let db = new Database(":memory:");
const asked: string[] = [];

await standInFor("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, params: any[] = []) => {
    asked.push(sql);
    if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return db.query(sql).all(...params);
    db.query(sql).run(...params);
    return { affectedRows: 1 };
  },
}));

const { renameStaminaToMana } = await import("../systems/manacolumns");

const columnsOf = (table: string): string[] => (db.query(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);

beforeEach(() => {
  db = new Database(":memory:");
  asked.length = 0;
});

function makeOld(): void {
  db.exec("CREATE TABLE classes (id INTEGER PRIMARY KEY, max_health INTEGER, max_stamina INTEGER DEFAULT 100)");
  db.exec("CREATE TABLE items (name TEXT, restore_stamina INTEGER DEFAULT 0, stat_stamina INTEGER)");
  db.exec("CREATE TABLE stats (character_id INTEGER, stamina INTEGER, max_stamina INTEGER, stat_stamina INTEGER DEFAULT 0)");
  db.exec("CREATE TABLE game_settings (setting_key TEXT PRIMARY KEY, value TEXT)");
  db.exec("CREATE TABLE spells (name TEXT, effects TEXT)");
  db.exec("INSERT INTO stats VALUES (1, 40, 120, 20)");
  db.exec("INSERT INTO items VALUES ('Tonic', 150, NULL)");
  db.exec("INSERT INTO game_settings VALUES ('staminaRegenPercent', '1'), ('maxStamina', '100 + level'), ('hotbar', 'x')");
  db.query("INSERT INTO spells VALUES ('Focus', ?), ('Bolt', '[]')").run('[{"type":"modifier","stat":"stamina","value":10}]');
}

test("a database made before gets the new names and keeps what was in it", async () => {
  makeOld();
  await renameStaminaToMana();
  expect(columnsOf("classes")).toEqual(["id", "max_health", "max_mana"]);
  expect(columnsOf("items")).toEqual(["name", "restore_mana", "stat_mana"]);
  expect(db.query("SELECT * FROM stats").get()).toEqual({ character_id: 1, mana: 40, max_mana: 120, stat_mana: 20 });
  expect(db.query("SELECT restore_mana FROM items").get()).toEqual({ restore_mana: 150 });
  expect(db.query("SELECT setting_key, value FROM game_settings ORDER BY setting_key").all()).toEqual([
    { setting_key: "hotbar", value: "x" }, { setting_key: "manaRegenPercent", value: "1" }, { setting_key: "maxMana", value: "100 + level" },
  ]);
  expect(db.query("SELECT effects FROM spells").all()).toEqual([{ effects: '[{"type":"modifier","stat":"mana","value":10}]' }, { effects: "[]" }]);
});

test("once it was renamed nothing is written again, and an empty database is left alone", async () => {
  makeOld();
  await renameStaminaToMana();
  asked.length = 0;
  await renameStaminaToMana();
  expect(asked.filter((sql) => !/^\s*SELECT/i.test(sql))).toEqual([]);
  db = new Database(":memory:");
  await renameStaminaToMana();
  expect(asked.filter((sql) => !/^\s*SELECT/i.test(sql))).toEqual([]);
});

test("a setting saved under both names keeps the new one", async () => {
  makeOld();
  db.exec("INSERT INTO game_settings VALUES ('maxMana', '500')");
  await renameStaminaToMana();
  expect(db.query("SELECT value FROM game_settings WHERE setting_key = 'maxMana'").get()).toEqual({ value: "500" });
  expect(db.query("SELECT value FROM game_settings WHERE setting_key = 'maxStamina'").get()).toBeNull();
});
