import { afterAll, beforeEach, mock } from "bun:test";
import { Database } from "bun:sqlite";
import { characterDatabaseModule } from "./setup";
import { LAKE, POND, today, type Play } from "./tile-today";

// The cases of tile-today.ts, on a real (in-memory) SQLite database with fishing as it was kept, carried over as the engine does at its start.

let db: Database;
const run = (sql: string, values: any[] = []) => {
  // MySQL's two forms of insert, as the database worker sends them to SQLite.
  const text = sql.replace(/^(\s*)INSERT\s+IGNORE\s+INTO\b/i, "$1INSERT OR IGNORE INTO")
    .replace("ON DUPLICATE KEY UPDATE copper", "ON CONFLICT(username) DO UPDATE SET copper");
  const statement = db.query(text);
  if (/^\s*(SELECT|PRAGMA)\b/i.test(text)) return statement.all(...values);
  const result = statement.run(...values);
  return { affectedRows: result.changes, changes: result.changes, lastInsertRowid: Number(result.lastInsertRowid) };
};
mock.module("../controllers/sqldatabase", () => characterDatabaseModule({ default: async (sql: string, values?: any[]) => run(sql, values ?? []) }));

const item = (name: string, over: Partial<Item> = {}) => ({ name, quality: "common", type: "miscellaneous", description: "", sell_price: 1, ...over }) as Item;
const rod = { type: "equipment", equipable: true, equipment_slot: "weapon" } as Partial<Item>;
const assets = new Map<string, any>([
  ["items", [item("Trout", { type: "material" }), item("Bluefin", { type: "material" }), item("Old Boot", { type: "material" }), item("Wooden Fishing Rod", rod), item("Steel Rod", rod), item("Steel Sword", rod)]],
]);
mock.module("../services/assetCache", () => ({
  default: {
    onChange: () => () => {},
    get: async (key: string) => assets.get(key) ?? null,
    set: async (key: string, value: any) => assets.set(key, value),
    add: async (key: string, value: any) => assets.set(key, value),
  },
}));

const configuredEngine = process.env.DATABASE_ENGINE;
process.env.DATABASE_ENGINE = "sqlite";
afterAll(() => {
  if (configuredEngine === undefined) delete process.env.DATABASE_ENGINE;
  else process.env.DATABASE_ENGINE = configuredEngine;
});

const { clearCaches } = await import("../services/datacache");
const crafting = await import("../systems/crafting");
const { ensureInventoryBoundColumn } = await import("../systems/inventory");
const { DEFAULT_GAINS } = await import("../systems/skillrules");
const { hasRoomForAll } = await import("../systems/vendors");
const { messagesOf, plan, write } = await import("../systems/activities/attempt");
const { fill } = await import("../systems/activities/model");
const { makeActivityTables } = await import("../systems/activities/tables");
const { choose, offersAt, refreshTiles } = await import("../systems/activities/tiles");

const carry = () => makeActivityTables(async (sql, values) => run(sql, values), "sqlite");
const RANKS = Array.from({ length: 4 }, (_, at) => ({ name: `Rank ${at + 1}`, raise: 75, skill: at * 50, level: 1, cost: 0 }));
const full = () => { for (let i = 0; i < 200; i++) db.run("INSERT INTO inventory (username, item) VALUES ('hero', 'Steel Sword')"); };

beforeEach(async () => {
  db = new Database(":memory:");
  db.run("CREATE TABLE inventory (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, item TEXT NOT NULL, quantity INTEGER NOT NULL DEFAULT 1, equipped INTEGER NOT NULL DEFAULT 0)");
  db.run("CREATE TABLE equipment (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, weapon TEXT DEFAULT NULL)");
  db.run("CREATE TABLE bags (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL, slot_1 TEXT DEFAULT NULL, slot_2 TEXT DEFAULT NULL, slot_3 TEXT DEFAULT NULL, slot_4 TEXT DEFAULT NULL)");
  db.run("INSERT INTO bags (username) VALUES ('hero')");
  await ensureInventoryBoundColumn();
  await crafting.ensureCraftingSchema();
  db.run("CREATE TABLE fishing_tiles (tileset TEXT NOT NULL, tile_id INTEGER NOT NULL, catches TEXT NOT NULL, tools TEXT, ground_id INTEGER, PRIMARY KEY (tileset, tile_id))");
  db.run("INSERT INTO professions (id, name, icon, kind, ranks, gains) VALUES (1, 'Fishing', 'fish', 'secondary', ?, ?)", [JSON.stringify(RANKS), JSON.stringify(DEFAULT_GAINS)]);
  const add = "INSERT INTO fishing_grounds (id, name, profession_id, required_skill, catches, escape_chance, escape_until, colors) VALUES (?, ?, 1, ?, ?, ?, ?, NULL)";
  db.run(add, [POND, "Village Pond", 1, JSON.stringify([{ item: "Trout", chance: 100, skill: 0 }]), 0, 0]);
  db.run(add, [LAKE, "Deep Lake", 75, JSON.stringify([{ item: "Trout", chance: 80, skill: 0 }, { item: "Bluefin", chance: 20, skill: 150 }]), 40, 150]);
  await carry();
});

const play: Play = async (at, who, rolls) => {
  const ring = [[0, 0], [10, 0], [10, 1], [0, 1]];
  assets.set("maps", [{
    name: "town.json",
    data: {
      width: 10, height: 1, tilewidth: 16, tileheight: 16, tilesets: [{ firstgid: 1, image: "water.png", name: "w" }],
      layers: [{ type: "tilelayer", name: "Ground", width: 10, height: 1, data: Array(10).fill(4) }],
      zones: at.zoneGround ? [{ name: "Bay", bbox: { x: 0, y: 0, w: 10, h: 1 }, outline: [ring], fishing: at.zoneGround }] : [],
    },
  }]);
  db.run("DELETE FROM inventory");
  db.run("DELETE FROM fishing_tiles");
  db.run("DELETE FROM activity_tiles");
  db.run("INSERT INTO fishing_tiles (tileset, tile_id, catches, tools, ground_id) VALUES ('water', 3, ?, ?, ?)", [JSON.stringify(at.tileCatches), JSON.stringify(at.tools), at.tileGround]);
  await carry();
  db.run("DELETE FROM character_professions");
  if (who.skill !== null) db.run("INSERT INTO character_professions (username, profession_id, skill, ranks_trained) VALUES ('hero', 1, ?, 4)", [who.skill]);
  if (who.bags === "full") full();
  await clearCaches();
  return cast(who, rolls);
};

/** A cast as castTile makes it (socket/tilecast.ts), without its steps. */
const cast = async (who: Parameters<Play>[1], rolls: Parameters<Play>[2]): ReturnType<Play> => {
  const told = (said: string) => ({ item: null, said });
  const hero = { id: "1", username: "hero", stats: { level: 1 } };
  db.run("DELETE FROM equipment");
  db.run("INSERT INTO equipment (username, weapon) VALUES ('hero', ?)", [who.weapon]);
  await refreshTiles();
  const meant = await choose(hero, await offersAt("town", 24, 8));
  if (!("offer" in meant)) throw new Error("More than one activity was meant.");
  const { activity, rule } = meant.offer, say = (text: string) => fill(text, { verb: activity.verb });
  if (!rule?.tools.length) return told(say(activity.texts.unready));
  const rolled = [rolls.away, rolls.pick], r = () => rolled.shift() ?? 0.99;
  const { attempt, refused } = await plan(hero, activity, rule, r);
  if (refused) return told(refused);
  if (!(await hasRoomForAll("hero", attempt.gives))) return told(activity.texts.full);
  if (who.bags === "fill meanwhile") { full(); await clearCaches(); }
  if (!(await hasRoomForAll("hero", attempt.gives))) return told(`${activity.texts.full} ${activity.texts.missed}`);
  const written = await write(hero, attempt, attempt.gives, { r });
  return { item: attempt.gives[0]?.item ?? null, said: messagesOf(attempt, written).join(" ") };
};

today(play);
