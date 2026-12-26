import { beforeEach, describe, expect, mock, test } from "bun:test";
import { Database } from "bun:sqlite";
import { databaseModule } from "./setup";

let db: Database;

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, params: any[] = []) => {
    try {
      const statement = db.query(sql);
      if (/^\s*(SELECT|PRAGMA)/i.test(sql)) return statement.all(...params);
      statement.run(...params);
      return { affectedRows: 1 };
    } catch (error: any) {
      if (/no such table/.test(String(error?.message))) return [];
      throw error;
    }
  },
}));

const { clearCaches } = await import("../services/datacache");
const { default: player, ensureLoginColumns } = await import("../systems/player");
const { default: playerCache } = await import("../services/playermanager");
const { packetManager } = await import("../socket/packet_manager");

const ACCOUNTS = `CREATE TABLE accounts (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  map TEXT DEFAULT 'overworld', position TEXT DEFAULT '0,0', direction TEXT DEFAULT 'down',
  role INTEGER DEFAULT 0, guest_mode INTEGER DEFAULT 0, stealth INTEGER DEFAULT 0, noclip INTEGER DEFAULT 0,
  party_id INTEGER, guild_id INTEGER, is_dead INTEGER DEFAULT 0, corpse_map TEXT, corpse_x INTEGER, corpse_y INTEGER,
  subscribed INTEGER DEFAULT 0
)`;
/** The character a login reads (multiple characters per account): one, of the one account. */
const CHARACTERS = `CREATE TABLE characters (
  id INTEGER PRIMARY KEY AUTOINCREMENT, account_id INTEGER NOT NULL, name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE,
  class_id INTEGER, map TEXT DEFAULT 'overworld', position TEXT DEFAULT '0,0', direction TEXT DEFAULT 'down',
  is_dead INTEGER DEFAULT 0, corpse_map TEXT, corpse_x INTEGER, corpse_y INTEGER, stealth INTEGER DEFAULT 0,
  noclip INTEGER DEFAULT 0, party_id INTEGER, guild_id INTEGER, created_at INTEGER NOT NULL DEFAULT 0, deleted_at INTEGER
)`;
/** clientconfig as the setup scripts make it now. */
const CLIENTCONFIG = `CREATE TABLE clientconfig (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  fps INTEGER NOT NULL DEFAULT 60, music_volume INTEGER NOT NULL DEFAULT 50, effects_volume INTEGER NOT NULL DEFAULT 30,
  ambience_volume INTEGER NOT NULL DEFAULT 50, weather_volume INTEGER NOT NULL DEFAULT 60,
  muted INTEGER NOT NULL DEFAULT 0, auto_loot INTEGER NOT NULL DEFAULT 0, hotbar_config TEXT, inventory_config TEXT
)`;
/** clientconfig of a database set up before the Ambience, Weather and Auto loot settings. */
const OLD_CLIENTCONFIG = `CREATE TABLE clientconfig (
  id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE,
  fps INTEGER NOT NULL DEFAULT 60, music_volume INTEGER NOT NULL DEFAULT 100, effects_volume INTEGER NOT NULL DEFAULT 100,
  muted INTEGER NOT NULL DEFAULT 0, hotbar_config TEXT, inventory_config TEXT
)`;

function setUp(clientconfig: string) {
  db = new Database(":memory:");
  db.run(ACCOUNTS);
  db.run(clientconfig);
  db.run(CHARACTERS);
  // The login reads clientconfig by character_id, which the character migration adds to the table.
  db.run("ALTER TABLE clientconfig ADD COLUMN character_id INTEGER");
  db.run("INSERT INTO accounts (username) VALUES ('loot_fan')");
  db.run("INSERT INTO characters (account_id, name, name_key) VALUES (1, 'loot_fan', 'loot_fan')");
}

beforeEach(async () => {
  await clearCaches();
});

describe("a login's settings", () => {
  test("are every setting saved, read on a thread that never added the newer columns", async () => {
    setUp(CLIENTCONFIG);
    db.run(`INSERT INTO clientconfig (username, character_id, fps, music_volume, effects_volume, ambience_volume, weather_volume, muted, auto_loot)
      VALUES ('loot_fan', 1, 90, 23, 29, 37, 41, 0, 1)`);

    const data = (await player.GetPlayerLoginData(1, 1)) as any;

    expect(data.config).toHaveLength(1);
    expect(data.config[0]).toMatchObject({
      fps: 90, music_volume: 23, effects_volume: 29, ambience_volume: 37, weather_volume: 41, auto_loot: true,
    });
    expect(Boolean(data.config[0].muted)).toBe(false);
  });

  test("are the newer settings' defaults on a database from before them", async () => {
    setUp(OLD_CLIENTCONFIG);
    db.run("INSERT INTO clientconfig (username, character_id, fps, music_volume, effects_volume, muted) VALUES ('loot_fan', 1, 90, 23, 29, 1)");

    const data = (await player.GetPlayerLoginData(1, 1)) as any;

    expect(data.config[0]).toMatchObject({
      fps: 90, music_volume: 23, effects_volume: 29, ambience_volume: 50, weather_volume: 60, auto_loot: false,
    });
    expect(Boolean(data.config[0].muted)).toBe(true);
  });
});

describe("settings of an account with several characters", () => {
  const settings = () => JSON.parse(String((db.query("SELECT client_settings FROM accounts WHERE id = 1").get() as any).client_settings));

  function two() {
    setUp(CLIENTCONFIG);
    db.run("ALTER TABLE accounts ADD COLUMN client_settings TEXT DEFAULT NULL");
    db.run("INSERT INTO characters (account_id, name, name_key) VALUES (1, 'other_one', 'other_one')");
    db.run(`INSERT INTO clientconfig (username, character_id, fps, music_volume, effects_volume, muted, hotbar_config) VALUES
      ('loot_fan', 1, 90, 23, 29, 0, '{"1":"frost_bolt"}'), ('other_one', 2, 60, 50, 30, 1, '{"1":"smite"}')`);
  }

  test("are those of its oldest character at first, for every character", async () => {
    two();
    const other = (await player.GetPlayerLoginData(1, 2)) as any;

    expect(settings()).toMatchObject({ fps: 90, music_volume: 23, effects_volume: 29, muted: 0 });
    expect(other.config[0]).toMatchObject({ fps: 90, music_volume: 23, effects_volume: 29, muted: 0, hotbar_config: { "1": "smite" } });
  });

  test("a change made on one character is there on the other, and the hotbars stay their own", async () => {
    two();
    await player.GetPlayerLoginData(1, 1);
    const engine = process.env.DATABASE_ENGINE;
    process.env.DATABASE_ENGINE = "sqlite";
    try {
      expect(await ensureLoginColumns()).toBe(true);
    } finally {
      if (engine === undefined) delete process.env.DATABASE_ENGINE;
      else process.env.DATABASE_ENGINE = engine;
    }
    playerCache.add("s1", { id: "s1", username: "loot_fan", characterId: 1 } as any);
    try {
      await player.setConfig("s1", { fps: 144, music_volume: 5, effects_volume: 6, muted: true });
      expect((await player.getConfig("loot_fan"))?.[0]).toMatchObject({ fps: 144, hotbar_config: { "1": "frost_bolt" } });
    } finally {
      playerCache.remove("s1");
    }
    const other = (await player.GetPlayerLoginData(1, 2)) as any;

    expect(settings()).toMatchObject({ fps: 144, music_volume: 5, effects_volume: 6, muted: 1, ambience_volume: 50 });
    expect(other.config[0]).toMatchObject({ fps: 144, music_volume: 5, muted: 1, hotbar_config: { "1": "smite" } });
  });
});

describe("the CLIENTCONFIG packet", () => {
  const sent = (config: any[]) => JSON.parse(new TextDecoder().decode(packetManager.clientConfig(config)[0])).data;

  test("says Auto loot as true or false, though the held row has it as 1 or 0", () => {
    expect(sent([{ fps: 60, music_volume: 50, effects_volume: 50, auto_loot: 1, muted: 0 }])[0].auto_loot).toBe(true);
    expect(sent([{ fps: 60, music_volume: 50, effects_volume: 50, auto_loot: 0, muted: 0 }])[0].auto_loot).toBe(false);
  });

  test("says Epilepsy mode as true or false, though the held row has it as 1 or 0", () => {
    expect(sent([{ fps: 60, music_volume: 50, effects_volume: 50, epilepsy_mode: 1, muted: 0 }])[0].epilepsy_mode).toBe(true);
    expect(sent([{ fps: 60, music_volume: 50, effects_volume: 50, epilepsy_mode: 0, muted: 0 }])[0].epilepsy_mode).toBe(false);
    expect("epilepsy_mode" in sent([{ fps: 60, music_volume: 50, effects_volume: 50, muted: 0 }])[0]).toBe(false);
  });

  test("leaves a login's settings as they are", () => {
    const config = [{ fps: 60, music_volume: 50, effects_volume: 50, ambience_volume: 37, weather_volume: 41, auto_loot: true, muted: false, spell_cooldowns: { frost_bolt: 900 }, spell_lockout: 0 }];
    expect(sent(config)).toEqual(config);
  });
});
