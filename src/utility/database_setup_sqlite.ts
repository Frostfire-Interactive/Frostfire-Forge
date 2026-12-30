// This file is used to create the database and tables if they don't exist
import query, { transaction } from "../controllers/sqldatabase";
import log from "../modules/logger";
import { CHARACTER_TALENTS_TABLE, CLASSES_TABLE, SUBCLASSES_TABLE, SUBCLASS_HOTBARS_TABLE } from "../systems/classtable";
import { DEFAULT_SOUNDS, soundsText } from "../systems/weathersounds";
import { migrateGuildRanks } from "./guild_ranks_migration";
import { CHARACTER_TABLES } from "./charactertables";
import { makeCraftingTables } from "../systems/craftingtables";
import { makeActivityTables } from "../systems/activities/tables";
import { renameStaminaToMana } from "../systems/manacolumns";

// Create accounts table if it doesn't exist
const createAccountsTable = async () => {
  log.info("Creating accounts table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS accounts (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        email TEXT NOT NULL UNIQUE,
        username TEXT NOT NULL UNIQUE,
        token TEXT UNIQUE DEFAULT NULL,
        password_hash TEXT NOT NULL,
        last_login DATETIME DEFAULT NULL,
        online INTEGER DEFAULT 0 NOT NULL,
        role INTEGER DEFAULT 0 NOT NULL,
        banned INTEGER DEFAULT 0 NOT NULL,
        ip_address TEXT DEFAULT NULL,
        geo_location TEXT DEFAULT NULL,
        verification_code TEXT DEFAULT NULL,
        reset_password_code TEXT DEFAULT NULL,
        map TEXT DEFAULT 'overworld' NOT NULL,
        position TEXT DEFAULT '0,0' NOT NULL,
        session_id TEXT UNIQUE DEFAULT NULL,
        stealth INTEGER DEFAULT 0 NOT NULL,
        direction TEXT DEFAULT 'down' NOT NULL,
        verified INTEGER DEFAULT 0 NOT NULL,
        noclip INTEGER DEFAULT 0 NOT NULL,
        party_id INTEGER DEFAULT NULL,
        guild_id INTEGER DEFAULT NULL,
        guest_mode INTEGER DEFAULT 0 NOT NULL,
        is_dead INTEGER DEFAULT 0 NOT NULL,
        corpse_map TEXT DEFAULT NULL,
        corpse_x INTEGER DEFAULT NULL,
        corpse_y INTEGER DEFAULT NULL,
        subscribed INTEGER NOT NULL DEFAULT 0,
        stripe_customer_id TEXT DEFAULT NULL,
        subscription_ends INTEGER DEFAULT NULL,
        class_id INTEGER DEFAULT NULL,
        token_expires INTEGER DEFAULT NULL,
        session_server TEXT DEFAULT NULL,
        session_seen INTEGER DEFAULT NULL,
        owner_epoch INTEGER NOT NULL DEFAULT 0,
        saved_at INTEGER NOT NULL DEFAULT 0,
        client_settings TEXT DEFAULT NULL
      );
  `;
  await query(sql);
};

const addDeathColumns = async () => {
  log.info("Adding death columns to accounts table...");
  const rows = (await query(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'`
  )) as any[];
  const ddl = String(rows[0]?.sql || "");
  const columns = [
    { name: "is_dead", type: "INTEGER DEFAULT 0 NOT NULL" },
    { name: "corpse_map", type: "TEXT DEFAULT NULL" },
    { name: "corpse_x", type: "INTEGER DEFAULT NULL" },
    { name: "corpse_y", type: "INTEGER DEFAULT NULL" },
    // When the account token stops working (epoch ms): not a death column, added here with them.
    { name: "token_expires", type: "INTEGER DEFAULT NULL" },
    // Which realm holds the account's session, and when it last said so.
    { name: "session_server", type: "TEXT DEFAULT NULL" },
    { name: "session_seen", type: "INTEGER DEFAULT NULL" },
    // Cluster mode: which node may save the player, and when it last did.
    { name: "owner_epoch", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "saved_at", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "client_settings", type: "TEXT DEFAULT NULL" },
  ];
  for (const col of columns) {
    if (!ddl.includes(col.name)) {
      await query(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const addSubscriptionColumns = async () => {
  log.info("Adding subscription columns to accounts table...");
  const rows = (await query(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'`
  )) as any[];
  const ddl = String(rows[0]?.sql || "");
  const columns = [
    { name: "subscribed", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "stripe_customer_id", type: "TEXT DEFAULT NULL" },
    { name: "subscription_ends", type: "INTEGER DEFAULT NULL" },
  ];
  for (const col of columns) {
    if (!ddl.includes(col.name)) {
      await query(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const createSubscriptionTables = async () => {
  log.info("Creating subscription tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_locks (
        name TEXT NOT NULL PRIMARY KEY
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_status (
        id INTEGER NOT NULL PRIMARY KEY,
        enabled INTEGER NOT NULL DEFAULT 0,
        active INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  await query(`INSERT OR IGNORE INTO subscription_status (id, enabled, updated_at) VALUES (1, 0, 0)`);
  // Crafting: professions, recipes, stations and fishing grounds (systems/craftingtables.ts)
  await makeCraftingTables(query, "sqlite");
  // Each change of an account's subscription the Gateway writes, for the realms to apply to the player online
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_changes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        account_id INTEGER NOT NULL,
        subscribed INTEGER NOT NULL,
        created_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  // The Stripe settings saved from the control panel, as systems/subscriptions.ts SETTINGS_TABLE declares it
  await query("CREATE TABLE IF NOT EXISTS subscription_settings (id INTEGER NOT NULL PRIMARY KEY, secret_key TEXT NOT NULL, webhook_secret TEXT NOT NULL, price_id TEXT NOT NULL, updated_at INTEGER NOT NULL DEFAULT 0, updated_by TEXT DEFAULT NULL)");
};

// Create allowed_ips table if it doesn't exist
const createAllowedIpsTable = async () => {
  log.info("Creating allowed_ips table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS allowed_ips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip TEXT NOT NULL UNIQUE
    );
  `;
  await query(sql);
};

// Create blocked_ips table if it doesn't exist
const createBlockedIpsTable = async () => {
  log.info("Creating blocked_ips table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS blocked_ips (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        ip TEXT NOT NULL UNIQUE
    );
  `;
  await query(sql);
};

// Create whitelist table if it doesn't exist
const createWhitelistTable = async () => {
  log.info("Creating whitelist table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS whitelist (
        realm TEXT NOT NULL,
        username TEXT NOT NULL,
        UNIQUE(realm, username)
    );
  `;
  await query(sql);
};

// Insert 127.0.0.1 and ::1 as allowed IPs if they doesn't exist
const insertLocalhost = async () => {
  log.info("Inserting localhost and ::1 as allowed IPs...");
  const sql = `
    INSERT OR IGNORE INTO allowed_ips (ip) VALUES ('127.0.0.1'), ('::1');
    `;
  await query(sql);
};

// Create inventory table if it doesn't exist
const createInventoryTable = async () => {
  log.info("Creating inventory table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS inventory (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        username TEXT DEFAULT NULL,
        item TEXT NOT NULL,
        quantity INTEGER NOT NULL,
        equipped INTEGER NOT NULL DEFAULT 0,
        slot INTEGER DEFAULT NULL,
        bag_slot INTEGER DEFAULT NULL,
        bound INTEGER NOT NULL DEFAULT 0
    );
  `;
  await query(sql);
};

// Create items table if it doesn't exist
const createItemsTable = async () => {
  log.info("Creating items table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS items (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        name TEXT NOT NULL UNIQUE,
        type TEXT NOT NULL,
        quality TEXT NOT NULL,
        description TEXT DEFAULT NULL,
        icon TEXT DEFAULT NULL,
        stat_armor INTEGER DEFAULT NULL,
        stat_damage INTEGER DEFAULT NULL,
        stat_healing INTEGER DEFAULT NULL,
        stat_critical_chance INTEGER DEFAULT NULL,
        stat_critical_damage INTEGER DEFAULT NULL,
        stat_health INTEGER DEFAULT NULL,
        stat_mana INTEGER DEFAULT NULL,
        stat_avoidance INTEGER DEFAULT NULL,
        stat_resilience INTEGER DEFAULT NULL,
        level_requirement INTEGER DEFAULT NULL,
        equipment_slot TEXT DEFAULT NULL,
        equipable INTEGER NOT NULL DEFAULT 0,
        bag_slots INTEGER DEFAULT 0,
        sell_price INTEGER NOT NULL DEFAULT 1,
        buy_price INTEGER NOT NULL DEFAULT 0,
        restore_health INTEGER NOT NULL DEFAULT 0,
        restore_mana INTEGER NOT NULL DEFAULT 0,
        no_combat INTEGER NOT NULL DEFAULT 0,
        teleports_home INTEGER NOT NULL DEFAULT 0,
        soulbound INTEGER NOT NULL DEFAULT 0,
        binding TEXT NOT NULL DEFAULT 'none',
        sellable INTEGER NOT NULL DEFAULT 1,
        teaches_recipe INTEGER DEFAULT NULL,
        effect_seconds INTEGER NOT NULL DEFAULT 0,
        effect_group TEXT DEFAULT NULL,
        sprite_sheet TEXT DEFAULT NULL
    );
  `;
  await query(sql);
};

const createStatsTable = async () => {
  log.info("Creating stats table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS stats (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        username TEXT UNIQUE,
        health INTEGER NOT NULL DEFAULT 100,
        max_health INTEGER NOT NULL DEFAULT 100,
        mana INTEGER NOT NULL DEFAULT 100,
        max_mana INTEGER NOT NULL DEFAULT 100,
        xp INTEGER NOT NULL DEFAULT 0,
        max_xp INTEGER NOT NULL DEFAULT 100,
        level INTEGER NOT NULL DEFAULT 1,
        stat_critical_damage INTEGER NOT NULL DEFAULT 0,
        stat_critical_chance INTEGER NOT NULL DEFAULT 0,
        stat_armor INTEGER NOT NULL DEFAULT 0,
        stat_damage INTEGER NOT NULL DEFAULT 0,
        stat_healing INTEGER NOT NULL DEFAULT 0,
        stat_health INTEGER NOT NULL DEFAULT 0,
        stat_mana INTEGER NOT NULL DEFAULT 0,
        stat_avoidance INTEGER NOT NULL DEFAULT 0
    );
  `;
  await query(sql);
};

const createClientConfig = async () => {
  log.info("Creating clientconfig table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS clientconfig (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        username TEXT UNIQUE,
        fps INTEGER NOT NULL DEFAULT 60,
        music_volume INTEGER NOT NULL DEFAULT 50,
        effects_volume INTEGER NOT NULL DEFAULT 30,
        ambience_volume INTEGER NOT NULL DEFAULT 50,
        weather_volume INTEGER NOT NULL DEFAULT 60,
        muted INTEGER NOT NULL DEFAULT 0,
        auto_loot INTEGER NOT NULL DEFAULT 0,
        epilepsy_mode INTEGER NOT NULL DEFAULT 0,
        hotbar_config TEXT DEFAULT NULL,
        inventory_config TEXT DEFAULT NULL
    );
  `;
  await query(sql);
};

const createSpellsTable = async () => {
  log.info("Creating spells table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS spells (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        name TEXT NOT NULL UNIQUE,
        damage INTEGER DEFAULT 0,
        mana INTEGER DEFAULT 0,
        \`range\` INTEGER DEFAULT 0,
        type TEXT DEFAULT 'cast',
        cast_time REAL DEFAULT 0,
        cooldown INTEGER DEFAULT 0,
        can_move INTEGER DEFAULT 0,
        description TEXT DEFAULT NULL,
        icon TEXT DEFAULT NULL,
        effects TEXT DEFAULT NULL,
        particles TEXT DEFAULT NULL,
        aoe_radius INT DEFAULT NULL,
        ground_aoe INTEGER DEFAULT 0,
        ground_duration INTEGER DEFAULT 0,
        is_thrown INTEGER DEFAULT 0,
        charge_distance INTEGER DEFAULT 0,
        teleport_behind INTEGER DEFAULT 0,
        replaces TEXT DEFAULT NULL,
        player_strength INTEGER DEFAULT 100
    );
  `;
  await query(sql);
};

const insertDefaultSpell = async () => {
  log.info("Inserting default spells...");
  const sql = `
    INSERT OR IGNORE INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move) VALUES
    ('frost_bolt', 10, 10, 1000, 'spell', 2, 1, 'A frosty projectile that deals damage to a single target.', 'frost_bolt', 0);
  `;
  await query(sql);

  const poisonEffects = JSON.stringify([
    { type: "damage_over_time", value: 4, duration: 12, interval: 3, stackable: true, max_stacks: 5 },
  ]);
  await query(
    `INSERT OR IGNORE INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
    ('poison_bolt', 5, 8, 1000, 'spell', 1, 6, 'A venomous bolt that poisons the target, dealing damage over time. Stacks up to 5 times.', 'poison_bolt', 0, ?);`,
    [poisonEffects]
  );

  const interruptEffects = JSON.stringify([
    { type: "interrupt", value: 0, duration: 3 },
  ]);
  await query(
    `INSERT OR IGNORE INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
    ('mind_freeze', 0, 5, 1000, 'spell', 0, 15, 'Freezes the target''s mind, interrupting their spell cast and locking their spells for 3 seconds.', 'mind_freeze', 1, ?);`,
    [interruptEffects]
  );

  const stunEffects = JSON.stringify([
    { type: "stun", value: 0, duration: 3 },
  ]);
  await query(
    `INSERT OR IGNORE INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
    ('stun_strike', 5, 10, 200, 'spell', 0, 30, 'Stuns the target for 3 seconds, preventing movement and spell casting.', 'stun_strike', 1, ?);`,
    [stunEffects]
  );

  const slowEffects = JSON.stringify([
    { type: "slow", value: 50, duration: 5 },
  ]);
  await query(
    `INSERT OR IGNORE INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
    ('frost_bolt_slow', 5, 10, 1000, 'spell', 1, 8, 'A chilling bolt that slows the target by 50% for 5 seconds.', 'frost_bolt_slow', 1, ?);`,
    [slowEffects]
  );
};

const createPermissionsTable = async () => {
  log.info("Creating permissions table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS permissions (
        username TEXT NOT NULL UNIQUE PRIMARY KEY,
        permissions TEXT NOT NULL
    );
  `;
  await query(sql);
};

const createPermissionTypesTable = async () => {
  log.info("Creating permission_types table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS permission_types (
        name TEXT NOT NULL UNIQUE PRIMARY KEY
    );
    INSERT OR IGNORE INTO permission_types (name) VALUES
      ('admin.*'),
      ('admin.ban'),
      ('admin.disconnect'),
      ('admin.permission'),
      ('admin.respawn'),
      ('admin.revive'),
      ('admin.kill'),
      ('admin.unban'),
      ('admin.warp'),
      ('admin.weather'),
      ('admin.summonadmins'),
      ('admin.whitelist'),
      ('admin.drag'),
      ('permission.*'),
      ('permission.add'),
      ('permission.list'),
      ('permission.remove'),
      ('server.*'),
      ('server.admin'),
      ('server.gateway'),
      ('server.notify'),
      ('server.restart'),
      ('server.shutdown'),
      ('tools.*'),
      ('tools.tile_editor'),
      ('tools.npc_editor'),
      ('tools.entity_editor'),
      ('tools.particle_editor'),
      ('tools.weather_editor'),
      ('tools.class_editor'),
      ('tools.dungeon_editor'),
      ('tools.portal_editor'),
      ('tools.mailbox_editor'),
      ('tools.worldmap_editor'),
      ('tools.profession_editor'),
      ('tools.creature_editor'),
      ('tools.item_editor'),
      ('tools.mount_editor'),
      ('tools.spell_editor'),
      ('tools.quest_editor'),
      ('admin.items'),
      ('admin.loot'),
      ('admin.mute'),
      ('admin.unmute'),
      ('admin.reports'),
      ('admin.trades'),
      ('admin.cooldowns'),
      ('admin.subscription'),
      ('admin.auction'),
      ('admin.speed'),
      ('admin.time'),
      ('admin.zoom'),
      ('admin.stripe');
  `;
  await query(sql);
};

/** Mutes, ignore lists and player reports. Times are milliseconds since the epoch. */
const createModerationTables = async () => {
  log.info("Creating mutes, ignores and reports tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS mutes (
      username TEXT NOT NULL PRIMARY KEY,
      muted_by TEXT NOT NULL,
      reason TEXT DEFAULT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER DEFAULT NULL
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS ignores (
      username TEXT DEFAULT NULL,
      ignored TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE (username, ignored)
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS reports (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      reporter TEXT NOT NULL,
      target TEXT NOT NULL,
      category TEXT NOT NULL,
      details TEXT DEFAULT NULL,
      chat_log TEXT NOT NULL,
      map TEXT DEFAULT NULL,
      x INTEGER DEFAULT NULL,
      y INTEGER DEFAULT NULL,
      target_map TEXT DEFAULT NULL,
      target_x INTEGER DEFAULT NULL,
      target_y INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'open',
      resolved_by TEXT DEFAULT NULL,
      resolved_at INTEGER DEFAULT NULL,
      resolution TEXT DEFAULT NULL
    );
  `);
};

/** Mail between players: what is attached (items as JSON, and coins) waits until it is taken. Times are milliseconds since the epoch. */
const createMailTable = async () => {
  log.info("Creating mail table...");
  await query(`
    CREATE TABLE IF NOT EXISTS mail (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      recipient TEXT NOT NULL,
      sender TEXT NOT NULL,
      subject TEXT NOT NULL,
      body TEXT NOT NULL,
      items TEXT NOT NULL,
      copper INTEGER NOT NULL DEFAULT 0,
      silver INTEGER NOT NULL DEFAULT 0,
      gold INTEGER NOT NULL DEFAULT 0,
      sent_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      is_read INTEGER NOT NULL DEFAULT 0,
      returned INTEGER NOT NULL DEFAULT 0
    );
  `);
  // The mailboxes placed by hand (/mailbox): a map's spots as a JSON list. A map without a row has them in front of its inns.
  await query(`CREATE TABLE IF NOT EXISTS mailbox_spots (map TEXT NOT NULL PRIMARY KEY, spots TEXT NOT NULL)`);
  // The places named on world maps (/worldmap): a map's places as a JSON list, and whether its zones are drawn.
  await query(`CREATE TABLE IF NOT EXISTS map_places (map TEXT NOT NULL PRIMARY KEY, places TEXT NOT NULL, zones INTEGER NOT NULL DEFAULT 1)`);
};

/** Every trade two players completed: what each gave (JSON: items and coins). Times are milliseconds since the epoch. */
const createTradeLogTable = async () => {
  log.info("Creating trade_log table...");
  await query(`
    CREATE TABLE IF NOT EXISTS trade_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      player_a TEXT NOT NULL,
      player_b TEXT NOT NULL,
      a_gave TEXT NOT NULL,
      b_gave TEXT NOT NULL,
      created_at INTEGER NOT NULL
    );
  `);
};

const createGrantWritesTable = async () => {
  log.info("Creating grant_writes table...");
  await query(`CREATE TABLE IF NOT EXISTS grant_writes (id TEXT NOT NULL PRIMARY KEY, written_at INTEGER NOT NULL)`);
};

const createPlayerHomeTable = async () => {
  log.info("Creating player_home table...");
  await query(`
    CREATE TABLE IF NOT EXISTS player_home (
      username TEXT UNIQUE,
      npc_id INTEGER DEFAULT NULL,
      offset_x INTEGER NOT NULL DEFAULT 0,
      offset_y INTEGER NOT NULL DEFAULT 0,
      used_at INTEGER NOT NULL DEFAULT 0
    );
  `);
};

/** The home item every player is given, made when no item is it yet. Its name and look are the item editor's to change. */
const insertHomeItem = async () => {
  const held = (await query("SELECT COUNT(*) as count FROM items WHERE teleports_home = 1")) as any[];
  if (held[0] && Number(held[0].count) > 0) return;
  log.info("Creating the home item...");
  await query(
    `INSERT OR IGNORE INTO items (name, type, quality, description, icon, sell_price, teleports_home)
     VALUES ('Home Stone', 'consumable', 'uncommon', 'Returns you to your home inn.', 'home_stone', 0, 1)`
  );
};

const createNpcTable = async () => {
  log.info("Creating npcs table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS npcs (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        last_updated DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
        name TEXT DEFAULT NULL,
        subname TEXT DEFAULT NULL,
        map TEXT NOT NULL,
        position TEXT NOT NULL,
        direction TEXT NOT NULL,
        dialog TEXT DEFAULT NULL,
        gossip TEXT DEFAULT NULL,
        hidden INTEGER NOT NULL DEFAULT 0,
        script TEXT DEFAULT NULL,
        particles TEXT DEFAULT NULL,
        quest_giver INTEGER NOT NULL DEFAULT 0,
        sprite_type TEXT NOT NULL DEFAULT 'animated',
        sprite_body TEXT DEFAULT NULL,
        sprite_head TEXT DEFAULT NULL,
        sprite_helmet TEXT DEFAULT NULL,
        sprite_shoulderguards TEXT DEFAULT NULL,
        sprite_neck TEXT DEFAULT NULL,
        sprite_hands TEXT DEFAULT NULL,
        sprite_chest TEXT DEFAULT NULL,
        sprite_feet TEXT DEFAULT NULL,
        sprite_legs TEXT DEFAULT NULL,
        sprite_weapon TEXT DEFAULT NULL,
        sprite_off_hand_weapon TEXT DEFAULT NULL,
        sprite_belt TEXT DEFAULT NULL,
        sprite_cape TEXT DEFAULT NULL,
        sprite_wristguards TEXT DEFAULT NULL,
        vendor_items TEXT DEFAULT NULL,
        innkeeper INTEGER NOT NULL DEFAULT 0,
        auctioneer INTEGER NOT NULL DEFAULT 0,
        trainer_profession INTEGER DEFAULT NULL,
        trainer_ranks INTEGER DEFAULT NULL,
        sound_npc INTEGER NOT NULL DEFAULT 0,
        sound TEXT DEFAULT NULL,
        sound_radius INTEGER NOT NULL DEFAULT 0
    );
  `;
  await query(sql);
  // Sound NPCs: an audio file played to players within sound_radius pixels. Added with sound NPCs.
  await addMissingColumns("npcs", [
    { name: "sound_npc", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "sound", type: "TEXT DEFAULT NULL" },
    { name: "sound_radius", type: "INTEGER NOT NULL DEFAULT 0" },
  ]);
  // What a vendor stocks (JSON: a list of item names and their prices there), added after the first release.
  await addMissingColumns("npcs", [{ name: "vendor_items", type: "TEXT DEFAULT NULL" }]);
  // Whether players can make the NPC's inn their home. Added with inns.
  await addMissingColumns("npcs", [{ name: "innkeeper", type: "INTEGER NOT NULL DEFAULT 0" }]);
  // Trainers: the profession an NPC teaches and how many of its ranks. Added with professions.
  await addMissingColumns("npcs", [{ name: "trainer_profession", type: "INTEGER DEFAULT NULL" }, { name: "trainer_ranks", type: "INTEGER DEFAULT NULL" }]);
  // An NPC's name and what it looks like: columns the table was first made without here.
  await addMissingColumns("npcs", [
    { name: "name", type: "TEXT DEFAULT NULL" },
    { name: "subname", type: "TEXT DEFAULT NULL" },
    { name: "sprite_type", type: "TEXT NOT NULL DEFAULT 'animated'" },
    ...["body", "head", "helmet", "shoulderguards", "neck", "hands", "chest", "feet", "legs", "weapon"]
      .map((part) => ({ name: `sprite_${part}`, type: "TEXT DEFAULT NULL" })),
  ]);
  const npcRows = (await query(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'npcs'`
  )) as any[];
  if (npcRows[0] && !String(npcRows[0].sql || "").includes("quest_giver")) {
    await query(`ALTER TABLE npcs ADD COLUMN quest_giver INTEGER NOT NULL DEFAULT 0`);
  }
  if (npcRows[0] && !String(npcRows[0].sql || "").includes("gossip")) {
    await query(`ALTER TABLE npcs ADD COLUMN gossip TEXT DEFAULT NULL`);
  }
  for (const column of ["sprite_off_hand_weapon", "sprite_belt", "sprite_cape", "sprite_wristguards"]) {
    if (npcRows[0] && !String(npcRows[0].sql || "").includes(column)) {
      await query(`ALTER TABLE npcs ADD COLUMN ${column} TEXT DEFAULT NULL`);
    }
  }
};

const createParticleTable = async () => {
  log.info("Creating particles table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS particles (
        name TEXT NOT NULL UNIQUE PRIMARY KEY,
        size INTEGER NOT NULL DEFAULT 1,
        color TEXT NOT NULL DEFAULT 'transparent',
        velocity TEXT NOT NULL DEFAULT '0,0',
        lifetime INTEGER NOT NULL DEFAULT 100,
        opacity FLOAT NOT NULL DEFAULT 1,
        visible INTEGER NOT NULL DEFAULT 1,
        gravity TEXT NOT NULL DEFAULT '0,0',
        localposition TEXT NOT NULL DEFAULT '0,0',
        amount INTEGER NOT NULL DEFAULT 1,
        interval INTEGER NOT NULL DEFAULT 1,
        staggertime FLOAT NOT NULL DEFAULT 0,
        spread TEXT NOT NULL DEFAULT '0,0',
        affected_by_weather INTEGER NOT NULL DEFAULT 0,
        zIndex INTEGER NOT NULL DEFAULT 0,
        glow_intensity FLOAT NOT NULL DEFAULT 0,
      glow_radius FLOAT NOT NULL DEFAULT 0,
      static_light INTEGER NOT NULL DEFAULT 0,
      brightness FLOAT NOT NULL DEFAULT 1,
        affected_by_time INTEGER DEFAULT 0,
        time_on TEXT DEFAULT NULL,
        time_off TEXT DEFAULT NULL,
        image TEXT DEFAULT NULL,
        blend TEXT NOT NULL DEFAULT 'light',
        color_end TEXT DEFAULT NULL,
        size_end INTEGER NOT NULL DEFAULT 0,
        flicker FLOAT NOT NULL DEFAULT 0,
        ground_light FLOAT NOT NULL DEFAULT 0,
        fade_in FLOAT NOT NULL DEFAULT 0.4,
        directions TEXT DEFAULT NULL,
        ring INTEGER NOT NULL DEFAULT 0,
        shape TEXT NOT NULL DEFAULT 'round',
        hover FLOAT NOT NULL DEFAULT 0,
        hover_time FLOAT NOT NULL DEFAULT 4,
        burst FLOAT NOT NULL DEFAULT 0,
        drag FLOAT NOT NULL DEFAULT 0,
        spin FLOAT NOT NULL DEFAULT 0,
        vary FLOAT NOT NULL DEFAULT 0,
        core FLOAT NOT NULL DEFAULT 0.5,
        aim FLOAT NOT NULL DEFAULT 0,
        orbit FLOAT NOT NULL DEFAULT 0,
        weave FLOAT NOT NULL DEFAULT 0,
        delay FLOAT NOT NULL DEFAULT 0
    );
  `;
  await query(sql);
};

const createWeatherTable = async () => {
  log.info("Creating weather table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS weather (
      name TEXT NOT NULL UNIQUE PRIMARY KEY,
      ambience FLOAT NOT NULL DEFAULT 0,
      wind_direction TEXT NOT NULL DEFAULT 'none',
      wind_speed FLOAT NOT NULL DEFAULT 0,
      humidity FLOAT NOT NULL DEFAULT 30,
      temperature FLOAT NOT NULL DEFAULT 68,
      precipitation FLOAT NOT NULL DEFAULT 0,
      clouds FLOAT DEFAULT NULL,
      sounds TEXT DEFAULT NULL
    );
  `;
  await query(sql);
  // What a weather sounds like (systems/weathersounds.ts), added after the table's first release.
  const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'weather'`)) as any[];
  if (rows[0] && !/\bsounds\b/.test(String(rows[0].sql || ""))) await query(`ALTER TABLE weather ADD COLUMN sounds TEXT DEFAULT NULL`);
  // How much of the sky is cloud (the Weather Editor's Clouds), added after sounds.
  const again = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'weather'`)) as any[];
  if (again[0] && !/\bclouds\b/.test(String(again[0].sql || ""))) await query(`ALTER TABLE weather ADD COLUMN clouds FLOAT DEFAULT NULL`);
}

/** The seeded weathers that have no sounds yet are given the ones the game played before they could be chosen. */
const fillDefaultWeatherSounds = async () => {
  for (const [name, sounds] of Object.entries(DEFAULT_SOUNDS)) {
    await query(`UPDATE weather SET sounds = ? WHERE name = ? AND sounds IS NULL`, [soundsText(sounds), name]);
  }
};

const createDefaultWeather = async () => {
  log.info("Creating default weather...");
  const sql = `
    INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('clear', 0, 'none', 0, 30, 68, 0);
  `;
  await query(sql);
  // "darkness": no shadows and a near-black scene (the client's ambience keys off the name)
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('darkness', 0.9, 'none', 0, 40, 50, 0);`);
  // "thunderstorm", "rainy" and "snowy" are drawn by name, as much as their precipitation says.
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('thunderstorm', 0.8, 'right', 25, 90, 55, 80);`);
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('rainy', 0, 'left', 6, 85, 58, 50);`);
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('snowy', 0, 'left', 4, 80, 25, 80);`);
  // "sandstorm" is drawn only in the desert zones, as harsh as its wind speed says.
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('sandstorm', 0, 'right', 35, 10, 100, 0);`);
  // "tornado" is drawn as a thunderstorm, with tornadoes (systems/tornadoes.ts).
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('tornado', 0.85, 'right', 30, 85, 68, 75);`);
  // "blizzard" is drawn only in the snow zones, as harsh as its wind speed says, falling as its precipitation says.
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('blizzard', 0, 'right', 35, 85, 10, 80);`);
  // "fog" is drawn as a pale haze everywhere, as thick as its humidity says.
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('fog', 0.15, 'none', 3, 95, 50, 0);`);
  // "partial_cloudy" and "cloudy" are dry skies, drawn as the shadows of their clouds drifting over the ground by day.
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation, clouds) VALUES ('partial_cloudy', 0, 'right', 5, 50, 66, 0, 45);`);
  await query(`INSERT OR IGNORE INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation, clouds) VALUES ('cloudy', 0, 'right', 8, 70, 60, 0, 85);`);
}

const createWorldTable = async () => {
  log.info("Creating world table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS worlds (
      name TEXT NOT NULL UNIQUE PRIMARY KEY,
      weather TEXT NOT NULL DEFAULT 'none'
    );
  `;
  await query(sql);
};

const createWorld = async (name: string, weather: string) => {
  log.info("Creating world...");
  const sql = `
    INSERT OR IGNORE INTO worlds (name, weather) VALUES ('${name}', '${weather}');
  `;
  await query(sql);
}

const createQuestsTable = async () => {
  log.info("Creating quests table...");
  await query(`
    CREATE TABLE IF NOT EXISTS quests (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      zone TEXT DEFAULT NULL,
      offer_text TEXT NOT NULL,
      description TEXT NOT NULL,
      progress_text TEXT NOT NULL,
      completion_text TEXT NOT NULL,
      required_level INTEGER NOT NULL DEFAULT 1,
      quest_level INTEGER NOT NULL DEFAULT 0,
      xp_reward INTEGER NOT NULL DEFAULT 0,
      copper_reward INTEGER NOT NULL DEFAULT 0,
      repeatable TEXT NOT NULL DEFAULT 'none',
      next_quest_id INTEGER DEFAULT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_prerequisites (
      quest_id INTEGER NOT NULL,
      required_quest_id INTEGER NOT NULL,
      PRIMARY KEY (quest_id, required_quest_id)
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_objectives (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      quest_id INTEGER NOT NULL,
      sort_order INTEGER NOT NULL DEFAULT 0,
      type TEXT NOT NULL,
      target TEXT NOT NULL,
      required_count INTEGER NOT NULL DEFAULT 1,
      target_x INTEGER DEFAULT NULL,
      target_y INTEGER DEFAULT NULL,
      target_radius INTEGER DEFAULT NULL,
      target_map TEXT DEFAULT NULL,
      description TEXT DEFAULT NULL
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_rewards (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      quest_id INTEGER NOT NULL,
      item_name TEXT NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 1,
      is_choice INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS npc_quests (
      npc_id INTEGER NOT NULL,
      quest_id INTEGER NOT NULL,
      \`role\` TEXT NOT NULL,
      PRIMARY KEY (npc_id, quest_id, \`role\`)
    );
  `);
};

const createQuestLogTable = async () => {
  log.info("Creating quest log table...");
  await query(`
    CREATE TABLE IF NOT EXISTS quest_log (
      username TEXT DEFAULT NULL,
      quest_id INTEGER NOT NULL,
      state TEXT NOT NULL DEFAULT 'active',
      accepted_at INTEGER NOT NULL DEFAULT 0,
      completed_at INTEGER NOT NULL DEFAULT 0,
      times_completed INTEGER NOT NULL DEFAULT 0,
      UNIQUE (username, quest_id)
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_objective_progress (
      username TEXT DEFAULT NULL,
      quest_id INTEGER NOT NULL,
      objective_id INTEGER NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      UNIQUE (username, quest_id, objective_id)
    );
  `);
};

const createFriendsListTable = async () => {
  log.info("Creating friends list table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS friendslist (
      username TEXT UNIQUE,
      friends TEXT NOT NULL DEFAULT ''
    );
  `;
  await query(sql);
};

const createPartiesTable = async () => {
  log.info("Creating parties table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS parties (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      leader TEXT NOT NULL,
      members TEXT DEFAULT NULL
    );
  `;
  await query(sql);
}

const createCurrencyTable = async () => {
  log.info("Creating currency table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS currency (
      username TEXT UNIQUE,
      copper INTEGER NOT NULL DEFAULT 0,
      silver INTEGER NOT NULL DEFAULT 0,
      gold INTEGER NOT NULL DEFAULT 0
    );
  `;
  await query(sql);
}

const createGuildsTable = async () => {
  log.info("Creating guilds table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS guilds (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      name TEXT NOT NULL UNIQUE,
      leader TEXT NOT NULL,
      members TEXT DEFAULT NULL,
      bank TEXT DEFAULT NULL,
      rank_permissions TEXT DEFAULT NULL,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP NOT NULL
    );
    CREATE TRIGGER IF NOT EXISTS update_guilds_timestamp  
      AFTER UPDATE ON guilds
      FOR EACH ROW
      BEGIN
          UPDATE guilds 
          SET updated_at = CURRENT_TIMESTAMP 
          WHERE id = OLD.id;
      END;
  `;
  await query(sql);
};

const createGuildRankTables = async () => {
  log.info("Creating guild rank tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS guild_ranks (
      guild_id INTEGER NOT NULL,
      rank_index INTEGER NOT NULL,
      name TEXT NOT NULL,
      permissions INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (guild_id, rank_index)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS guild_members (
      username TEXT UNIQUE COLLATE NOCASE,
      guild_id INTEGER NOT NULL,
      rank_index INTEGER NOT NULL,
      public_note TEXT NOT NULL DEFAULT '',
      officer_note TEXT NOT NULL DEFAULT '',
      joined_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  const guildRows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'guilds'`)) as any[];
  if (guildRows[0] && !String(guildRows[0].sql || "").includes("motd")) {
    await query(`ALTER TABLE guilds ADD COLUMN motd TEXT NOT NULL DEFAULT ''`);
  }
  const migrated = await migrateGuildRanks((sql, values) => query(sql, values || []), transaction);
  if (migrated > 0) log.info(`Gave ${migrated} guild(s) ranks and member rows`);
};

const createMountsTable = async () => {
  log.info("Creating mounts table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS mounts (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL,
      particles TEXT DEFAULT NULL,
      icon TEXT DEFAULT NULL
    );
  `;
  await query(sql);
}

const createCutscenesTables = async () => {
  log.info("Creating cutscenes tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS cutscenes (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      name TEXT NOT NULL UNIQUE,
      data TEXT NOT NULL,
      updated_by TEXT,
      updated_at INTEGER NOT NULL DEFAULT 0
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS cutscene_views (
      username TEXT DEFAULT NULL,
      cutscene TEXT NOT NULL,
      seen_at INTEGER NOT NULL DEFAULT 0,
      UNIQUE (username, cutscene)
    );
  `);
};

const insertDefaultMount = async () => {
  log.info("Inserting default mount...");
  const sql = `
    INSERT OR IGNORE INTO mounts (name, description, particles, icon) VALUES ('unicorn', 'A sturdy unicorn for traveling.', NULL, 'mount_unicorn');
  `;
  await query(sql);
};

const createCollectablesTable = async () => {
  log.info("Creating collectables table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS collectables (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      type TEXT NOT NULL,
      item TEXT NOT NULL,
      username TEXT DEFAULT NULL
    );
  `;
  await query(sql);
}

const createLearnedSpellsTable = async () => {
  log.info("Creating learned_spells table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS learned_spells (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        spell TEXT NOT NULL,
        username TEXT DEFAULT NULL
    );
  `;
  await query(sql);
}

const createEquipmentTable = async () => {
  log.info("Creating equipment table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS equipment (
        id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
        username TEXT UNIQUE,
        head TEXT DEFAULT 'player_head_default',
        body TEXT DEFAULT 'player_body_default',
        helmet TEXT DEFAULT NULL,
        necklace TEXT DEFAULT NULL,
        shoulderguards TEXT DEFAULT NULL,
        cape TEXT DEFAULT NULL,
        chestplate TEXT DEFAULT NULL,
        wristguards TEXT DEFAULT NULL,
        gloves TEXT DEFAULT NULL,
        belt TEXT DEFAULT NULL,
        pants TEXT DEFAULT NULL,
        boots TEXT DEFAULT NULL,
        ring_1 TEXT DEFAULT NULL,
        ring_2 TEXT DEFAULT NULL,
        trinket_1 TEXT DEFAULT NULL,
        trinket_2 TEXT DEFAULT NULL,
        weapon TEXT DEFAULT NULL,
        off_hand_weapon TEXT DEFAULT NULL
    );
  `;
  await query(sql);
};

const insertDemoQuests = async () => {
  log.info("Inserting demo quests...");
  const existing = (await query(`SELECT COUNT(*) as count FROM quests`)) as Array<{ count: number }>;
  if ((existing[0]?.count ?? 0) > 0) {
    log.debug("Quests already exist - skipping demo seed");
    return;
  }
  await query(
    `INSERT INTO quests (name, zone, offer_text, description, progress_text, completion_text, required_level, quest_level, xp_reward, copper_reward, repeatable, sort_order)
     VALUES ('Rats in the Cellar', 'overworld', 'The cellar is overrun with rats. Please, deal with them!',
      'Slay rats, gather their tails, and speak with the innkeeper.',
      'You still have work to do. Check your objectives.',
      'Thank you! The cellar is safe once more.', 1, 1, 50, 100, 'none', 0)`
  );
  const firstRow = (await query(`SELECT id FROM quests WHERE name = 'Rats in the Cellar'`)) as any[];
  const quest1Id = Number(firstRow?.[0]?.id) || 1;
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 0, 'kill', '1', 3, 'Rats slain')`, [quest1Id]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 1, 'collect', 'Rat Tail', 2, 'Rat tails collected')`, [quest1Id]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 2, 'talk', '1', 1, 'Speak with the innkeeper')`, [quest1Id]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 3, 'explore', 'overworld', 1, 'Explore the overworld')`, [quest1Id]);
  await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, 'Bread', 1, 0, 0)`, [quest1Id]);
  await query(
    `INSERT INTO quests (name, zone, offer_text, description, progress_text, completion_text, required_level, quest_level, xp_reward, copper_reward, repeatable, sort_order)
     VALUES ('The Cellar Aftermath', 'overworld', 'Now that the rats are gone, take this bread to the traveler.',
      'A chained follow-up to the first quest.', 'You have not finished helping yet.', 'You have done well, traveler.', 1, 2, 100, 200, 'none', 1)`
  );
  const secondRow = (await query(`SELECT id FROM quests WHERE name = 'The Cellar Aftermath'`)) as any[];
  const quest2Id = Number(secondRow?.[0]?.id) || 2;
  if (quest2Id !== quest1Id) {
    await query(`INSERT INTO quest_prerequisites (quest_id, required_quest_id) VALUES (?, ?)`, [quest2Id, quest1Id]);
    await query(`UPDATE quests SET next_quest_id = ? WHERE id = ?`, [quest2Id, quest1Id]);
    await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count) VALUES (?, 0, 'talk', '1', 1)`, [quest2Id]);
    await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, 'Bread', 1, 1, 0)`, [quest2Id]);
    await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, 'Apple', 1, 1, 1)`, [quest2Id]);
  }
}

/** Add any listed column the table's DDL does not mention yet. */
const addMissingColumns = async (table: string, columns: Array<{ name: string; type: string }>) => {
  const rows = (await query(
    `SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`,
    [table]
  )) as any[];
  const ddl = String(rows[0]?.sql || "");
  if (!ddl) return;
  for (const col of columns) {
    if (!new RegExp(`\\b${col.name}\\b`).test(ddl)) {
      await query(`ALTER TABLE ${table} ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const addSpellColumns = async () => {
  await addMissingColumns("spells", [
    { name: "ground_aoe", type: "INTEGER DEFAULT 0" },
    { name: "ground_duration", type: "INTEGER DEFAULT 0" },
    { name: "is_thrown", type: "INTEGER DEFAULT 0" },
    { name: "charge_distance", type: "INTEGER DEFAULT 0" },
    { name: "teleport_behind", type: "INTEGER DEFAULT 0" },
    { name: "replaces", type: "TEXT DEFAULT NULL" },
    { name: "player_strength", type: "INTEGER DEFAULT 100" },
  ]);
};

/** The default spells the MySQL setup seeds that need the spell columns above: ground effects, thrown, charge, teleport. */
const insertAreaSpells = async () => {
  const columns = "name, damage, mana, `range`, type, cast_time, cooldown, description, icon, can_move";
  await query(
    `INSERT OR IGNORE INTO spells (${columns}, aoe_radius, ground_aoe, ground_duration) VALUES
    ('fire_storm', 8, 15, 800, 'spell', 2, 12, 'Summons a fiery storm at a target location, dealing damage to all enemies in the area for 6 seconds.', 'fire_storm', 0, 150, 1, 6),
    ('healing_circle', -5, 20, 800, 'spell', 2, 15, 'Creates a healing circle at a target location, restoring health to allies in the area for 8 seconds.', 'healing_circle', 0, 120, 1, 8);`
  );
  await query(
    `INSERT OR IGNORE INTO spells (${columns}, aoe_radius, ground_aoe, ground_duration, is_thrown) VALUES
    ('fire_flask', 6, 12, 600, 'spell', 1, 10, 'Throw a flaming flask that arcs through the air and explodes on impact, dealing damage and leaving a burning patch for 4 seconds.', 'fire_flask', 1, 100, 1, 4, 1);`
  );
  await query(
    `INSERT OR IGNORE INTO spells (${columns}, charge_distance, effects) VALUES
    ('shadow_step', 0, 10, 400, 'spell', 0, 8, 'Dash through the shadows to close the distance to your target, briefly stunning them on arrival.', 'shadow_step', 1, 300, ?);`,
    [JSON.stringify([{ type: "stun", value: 0, duration: 1.5 }])]
  );
  await query(
    `INSERT OR IGNORE INTO spells (${columns}, teleport_behind, effects) VALUES
    ('shadow_strike', 0, 12, 350, 'spell', 0, 12, 'Vanish into darkness and reappear behind your target, stunning them for 2 seconds.', 'shadow_strike', 1, 1, ?);`,
    [JSON.stringify([{ type: "stun", value: 0, duration: 2 }])]
  );
};

const addInventorySlotColumns = async () => {
  await addMissingColumns("inventory", [
    { name: "slot", type: "INTEGER DEFAULT NULL" },
    { name: "bag_slot", type: "INTEGER DEFAULT NULL" },
  ]);
};

/** The bags a player has in their four bag slots, by item name. */
const createBagsTable = async () => {
  log.info("Creating bags table...");
  await query(`
    CREATE TABLE IF NOT EXISTS bags (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT UNIQUE,
      slot_1 TEXT DEFAULT NULL,
      slot_2 TEXT DEFAULT NULL,
      slot_3 TEXT DEFAULT NULL,
      slot_4 TEXT DEFAULT NULL
    );
  `);
};

/** What chests and creatures drop: the tables, and the items each can roll. */
const createLootTables = async () => {
  log.info("Creating loot_tables and loot_table_items tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS loot_tables (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP,
      gear_min INTEGER NOT NULL DEFAULT 0
    );
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS loot_table_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      loot_table_id INTEGER NOT NULL,
      item_name TEXT NOT NULL,
      min_quantity INTEGER DEFAULT 1,
      max_quantity INTEGER DEFAULT 1,
      drop_chance REAL DEFAULT 100.00,
      quality TEXT DEFAULT 'common'
    );
  `);
};

const addItemColumns = async () => {
  // How many slots an item adds when it is used as a bag: a column the table was first made without here.
  await addMissingColumns("items", [{ name: "bag_slots", type: "INTEGER DEFAULT 0" }]);
  // What a vendor pays for one, in copper: one unless set otherwise. Added with vendors.
  await addMissingColumns("items", [{ name: "sell_price", type: "INTEGER NOT NULL DEFAULT 1" }]);
  // What using a consumable restores, whether it can be used in combat, and which item takes its player home. Added with consumables.
  await addMissingColumns("items", [
    { name: "restore_health", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "restore_mana", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "no_combat", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "teleports_home", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "effect_seconds", type: "INTEGER NOT NULL DEFAULT 0" },
    { name: "effect_group", type: "TEXT DEFAULT NULL" },
  ]);
  // Soulbound items cannot be traded or mailed. Added with mail.
  await addMissingColumns("items", [{ name: "soulbound", type: "INTEGER NOT NULL DEFAULT 0" }]);
  // The sprite sheet an equipped item is drawn with. Nothing set is the sheet named after the item.
  await addMissingColumns("items", [{ name: "sprite_sheet", type: "TEXT DEFAULT NULL" }]);
  const items = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'items'`)) as any[];
  if (items[0]?.sql && !/\bbuy_price\b/.test(String(items[0].sql))) {
    await query("ALTER TABLE items ADD COLUMN buy_price INTEGER NOT NULL DEFAULT 0");
    await query("UPDATE items SET buy_price = sell_price * 4");
  }
};

/** Columns added to creature_templates after its first release. */
const addCreatureTemplateColumns = async () => {
  await addMissingColumns("creature_templates", [
    { name: "sprite_type", type: "TEXT NOT NULL DEFAULT 'none'" },
    { name: "sprite_head", type: "TEXT DEFAULT NULL" },
    { name: "sprite_helmet", type: "TEXT DEFAULT NULL" },
    { name: "sprite_shoulderguards", type: "TEXT DEFAULT NULL" },
    { name: "sprite_neck", type: "TEXT DEFAULT NULL" },
    { name: "sprite_hands", type: "TEXT DEFAULT NULL" },
    { name: "sprite_chest", type: "TEXT DEFAULT NULL" },
    { name: "sprite_feet", type: "TEXT DEFAULT NULL" },
    { name: "sprite_legs", type: "TEXT DEFAULT NULL" },
    { name: "sprite_weapon", type: "TEXT DEFAULT NULL" },
    { name: "sprite_off_hand_weapon", type: "TEXT DEFAULT NULL" },
    { name: "sprite_belt", type: "TEXT DEFAULT NULL" },
    { name: "sprite_cape", type: "TEXT DEFAULT NULL" },
    { name: "sprite_wristguards", type: "TEXT DEFAULT NULL" },
    { name: "can_move", type: "INTEGER NOT NULL DEFAULT 1" },
  ]);
};

/** Patrol pause settings. Added with continuous patrols; paths made before walk continuously. */
const addPatrolPathColumns = async () => {
  await addMissingColumns("creature_patrol_paths", [
    { name: "pause_mode", type: "TEXT NOT NULL DEFAULT 'continuous'" },
    { name: "pause_ms", type: "INTEGER NOT NULL DEFAULT 2000" },
    { name: "end_pause_ms", type: "INTEGER NOT NULL DEFAULT 0" },
  ]);
};

const createCreatureTables = async () => {
  log.info("Creating creature tables...");
  await query(`CREATE TABLE IF NOT EXISTS creature_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    name TEXT NOT NULL,
    subname TEXT DEFAULT NULL,
    level_min INTEGER NOT NULL DEFAULT 1,
    level_max INTEGER NOT NULL DEFAULT 1,
    "rank" TEXT NOT NULL DEFAULT 'normal',
    creature_type TEXT NOT NULL DEFAULT 'beast',
    stance TEXT NOT NULL DEFAULT 'aggressive',
    health_base INTEGER NOT NULL DEFAULT 50,
    health_per_level INTEGER NOT NULL DEFAULT 10,
    armor INTEGER NOT NULL DEFAULT 0,
    resist_json TEXT DEFAULT NULL,
    damage_min INTEGER NOT NULL DEFAULT 1,
    damage_max INTEGER NOT NULL DEFAULT 3,
    attack_speed_ms INTEGER NOT NULL DEFAULT 2000,
    ranged INTEGER NOT NULL DEFAULT 0,
    move_speed_walk REAL NOT NULL DEFAULT 2.50,
    move_speed_run REAL NOT NULL DEFAULT 7.00,
    can_move INTEGER NOT NULL DEFAULT 1,
    aggro_radius_override REAL DEFAULT NULL,
    assist_radius REAL NOT NULL DEFAULT 10.00,
    call_for_help_radius REAL NOT NULL DEFAULT 15.00,
    flee_at_hp_pct INTEGER NOT NULL DEFAULT 0,
    flee_duration_ms INTEGER NOT NULL DEFAULT 4000,
    leash_override REAL DEFAULT NULL,
    regen_ooc INTEGER NOT NULL DEFAULT 1,
    xp_mult REAL NOT NULL DEFAULT 1.00,
    loot_table_id INTEGER DEFAULT NULL,
    heroic_loot_table_id INTEGER DEFAULT NULL,
    mythic_loot_table_id INTEGER DEFAULT NULL,
    gold_min INTEGER NOT NULL DEFAULT 0,
    gold_max INTEGER NOT NULL DEFAULT 0,
    sprite_type TEXT NOT NULL DEFAULT 'none',
    sprite TEXT DEFAULT NULL,
    sprite_head TEXT DEFAULT NULL,
    scale REAL NOT NULL DEFAULT 1.00,
    flags INTEGER NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_abilities (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    template_id INTEGER NOT NULL,
    spell_id INTEGER NOT NULL,
    "trigger" TEXT NOT NULL DEFAULT 'combat_timer',
    trigger_value REAL NOT NULL DEFAULT 0,
    initial_cd_min_ms INTEGER NOT NULL DEFAULT 0,
    initial_cd_max_ms INTEGER NOT NULL DEFAULT 0,
    cooldown_min_ms INTEGER NOT NULL DEFAULT 10000,
    cooldown_max_ms INTEGER NOT NULL DEFAULT 10000,
    chance_pct INTEGER NOT NULL DEFAULT 100,
    target_mode TEXT NOT NULL DEFAULT 'current',
    max_range REAL NOT NULL DEFAULT 30.00,
    interruptible INTEGER NOT NULL DEFAULT 1,
    priority INTEGER NOT NULL DEFAULT 0,
    damage_pct REAL NOT NULL DEFAULT 100,
    min_mode TEXT DEFAULT 'normal',
    area_shape TEXT NOT NULL DEFAULT '',
    area_size REAL NOT NULL DEFAULT 0,
    area_width REAL NOT NULL DEFAULT 0,
    area_count INTEGER NOT NULL DEFAULT 1,
    area_follows INTEGER NOT NULL DEFAULT 0,
    area_health_pct REAL NOT NULL DEFAULT 0,
    area_lasts_ms INTEGER NOT NULL DEFAULT 0,
    area_tick_ms INTEGER NOT NULL DEFAULT 1000,
    area_tick_pct REAL NOT NULL DEFAULT 0,
    warning TEXT NOT NULL DEFAULT '',
    health_from REAL NOT NULL DEFAULT 100,
    health_to REAL NOT NULL DEFAULT 0,
    summon_template_id INTEGER NULL,
    summon_count INTEGER NOT NULL DEFAULT 0,
    summon_health_pct REAL NOT NULL DEFAULT 100,
    rage_pct REAL NOT NULL DEFAULT 100,
    FOREIGN KEY (template_id) REFERENCES creature_templates(id) ON DELETE CASCADE
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_patrol_paths (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    map TEXT NOT NULL,
    "loop" INTEGER NOT NULL DEFAULT 1,
    pause_mode TEXT NOT NULL DEFAULT 'continuous',
    pause_ms INTEGER NOT NULL DEFAULT 2000,
    end_pause_ms INTEGER NOT NULL DEFAULT 0,
    points_json TEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_link_groups (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    name TEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_spawn_pools (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    max_active INTEGER NOT NULL DEFAULT 1,
    rare_chance_pct REAL NOT NULL DEFAULT 0,
    rare_template_id INTEGER DEFAULT NULL,
    spacing REAL NOT NULL DEFAULT 3
  )`);
  await query(`CREATE TABLE IF NOT EXISTS achievements (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    description TEXT NOT NULL DEFAULT '',
    icon TEXT NULL,
    type TEXT NOT NULL,
    target TEXT NULL,
    count INTEGER NOT NULL DEFAULT 1,
    reward_item TEXT NULL,
    reward_quantity INTEGER NOT NULL DEFAULT 1,
    reward_mount TEXT NULL,
    enabled INTEGER NOT NULL DEFAULT 1
  )`);
  await query(`CREATE TABLE IF NOT EXISTS player_achievements (
    username TEXT DEFAULT NULL,
    achievement_id INTEGER NOT NULL,
    progress INTEGER NOT NULL DEFAULT 0,
    completed_at TEXT NULL,
    UNIQUE (username, achievement_id)
  )`);
  await query("CREATE INDEX IF NOT EXISTS idx_player_achievements_achievement ON player_achievements (achievement_id)");
  await query(`CREATE TABLE IF NOT EXISTS gathering_areas (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    map TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    radius INTEGER NOT NULL DEFAULT 128,
    size INTEGER NOT NULL DEFAULT 32,
    item TEXT NOT NULL,
    quantity_min INTEGER NOT NULL DEFAULT 1,
    quantity_max INTEGER NOT NULL DEFAULT 1,
    max_nodes INTEGER NOT NULL DEFAULT 5,
    respawn_min_s INTEGER NOT NULL DEFAULT 60,
    respawn_max_s INTEGER NOT NULL DEFAULT 120,
    enabled INTEGER NOT NULL DEFAULT 1,
    profession_id INTEGER DEFAULT NULL,
    required_skill INTEGER NOT NULL DEFAULT 0,
    colors TEXT DEFAULT NULL,
    rule_id INTEGER DEFAULT NULL,
    stays INTEGER NOT NULL DEFAULT 0
  )`);
  await makeActivityTables(query, "sqlite");
  await query(`CREATE TABLE IF NOT EXISTS tile_footprints (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    style TEXT NOT NULL,
    color TEXT NOT NULL,
    opacity REAL NOT NULL,
    fade_s INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_waves (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    style TEXT NOT NULL,
    strength INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_snow (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_snow_options (
    option_key TEXT NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_reflect (
    tileset TEXT NOT NULL,
    tile_id INTEGER NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_spawns (
    id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
    template_id INTEGER NOT NULL,
    map TEXT NOT NULL,
    x INTEGER NOT NULL,
    y INTEGER NOT NULL,
    direction TEXT NOT NULL DEFAULT 'down',
    layer_policy TEXT NOT NULL DEFAULT 'per_layer',
    respawn_min_s INTEGER NOT NULL DEFAULT 300,
    respawn_max_s INTEGER NOT NULL DEFAULT 300,
    wander_radius REAL NOT NULL DEFAULT 0,
    movement_type TEXT NOT NULL DEFAULT 'idle',
    patrol_path_id INTEGER DEFAULT NULL,
    link_group_id INTEGER DEFAULT NULL,
    pool_id INTEGER DEFAULT NULL,
    FOREIGN KEY (template_id) REFERENCES creature_templates(id) ON DELETE CASCADE
  )`);
};

const createIndexes = async () => {
  log.info("Creating performance indexes...");

  const indexes = [

    { name: "idx_accounts_token", sql: "CREATE INDEX idx_accounts_token ON accounts(token)" },
    { name: "idx_accounts_session_id", sql: "CREATE INDEX idx_accounts_session_id ON accounts(session_id)" },
    { name: "idx_accounts_username", sql: "CREATE INDEX idx_accounts_username ON accounts(username)" },
    { name: "idx_accounts_party_id", sql: "CREATE INDEX idx_accounts_party_id ON accounts(party_id)" },
    { name: "idx_accounts_guild_id", sql: "CREATE INDEX idx_accounts_guild_id ON accounts(guild_id)" },

    { name: "idx_permissions_username", sql: "CREATE INDEX idx_permissions_username ON permissions(username)" },
    { name: "idx_stats_username", sql: "CREATE INDEX idx_stats_username ON stats(username)" },
    { name: "idx_currency_username", sql: "CREATE INDEX idx_currency_username ON currency(username)" },
    { name: "idx_friendslist_username", sql: "CREATE INDEX idx_friendslist_username ON friendslist(username)" },
    { name: "idx_clientconfig_username", sql: "CREATE INDEX idx_clientconfig_username ON clientconfig(username)" },
    { name: "idx_quest_log_username", sql: "CREATE INDEX idx_quest_log_username ON quest_log(username)" },

    { name: "idx_inventory_username", sql: "CREATE INDEX idx_inventory_username ON inventory(username)" },
    { name: "idx_inventory_item", sql: "CREATE INDEX idx_inventory_item ON inventory(item)" },

    { name: "idx_parties_id", sql: "CREATE INDEX idx_parties_id ON parties(id)" },
    { name: "idx_parties_leader", sql: "CREATE INDEX idx_parties_leader ON parties(leader)" },

    { name: "idx_guilds_id", sql: "CREATE INDEX idx_guilds_id ON guilds(id)" },
    { name: "idx_guilds_name", sql: "CREATE INDEX idx_guilds_name ON guilds(name)" },
    { name: "idx_guilds_leader", sql: "CREATE INDEX idx_guilds_leader ON guilds(leader)" },
    { name: "idx_guild_members_guild_id", sql: "CREATE INDEX idx_guild_members_guild_id ON guild_members(guild_id)" },

    { name: "idx_mounts_name", sql: "CREATE INDEX idx_mounts_name ON mounts(name)" },

    { name: "idx_collectables_username", sql: "CREATE INDEX idx_collectables_username ON collectables(username)" },

    { name: "idx_spells_name", sql: "CREATE INDEX idx_spells_name ON spells(name)" }

    ,{ name: "idx_learned_spells_username", sql: "CREATE INDEX idx_learned_spells_username ON learned_spells(username)" }

    ,{ name: "idx_equipment_username", sql: "CREATE INDEX idx_equipment_username ON equipment(username)" }
    ,{ name: "idx_creature_spawns_map", sql: "CREATE INDEX idx_creature_spawns_map ON creature_spawns(map)" }
    ,{ name: "idx_creature_abilities_template", sql: "CREATE INDEX idx_creature_abilities_template ON creature_abilities(template_id)" }
    ,{ name: "idx_reports_status", sql: "CREATE INDEX idx_reports_status ON reports(status)" }
    ,{ name: "idx_trade_log_player_a", sql: "CREATE INDEX idx_trade_log_player_a ON trade_log(player_a)" }
    ,{ name: "idx_trade_log_player_b", sql: "CREATE INDEX idx_trade_log_player_b ON trade_log(player_b)" }
    ,{ name: "idx_mail_recipient", sql: "CREATE INDEX idx_mail_recipient ON mail(recipient)" }
    ,{ name: "idx_player_home_npc", sql: "CREATE INDEX idx_player_home_npc ON player_home(npc_id)" }
  ];

  for (const index of indexes) {
    try {

      const checkIndexSql = `
        SELECT COUNT(*) as count
        FROM sqlite_master
        WHERE type='index'
        AND name='${index.name}';
      `;

      const result = await query(checkIndexSql) as Array<{ count: number }>;
      const indexExists = result[0]?.count > 0;

      if (!indexExists) {
        await query(index.sql);
        log.info(`✓ ${index.name} created`);
      } else {
        log.debug(`Index ${index.name} already exists - skipping`);
      }
    } catch (error: any) {
      log.warn(`Could not create index ${index.name}: ${error.message}`);
    }
  }

  log.success("Index creation complete!");
};

const CHARACTER_KEY_SPECS: Record<string, { unique?: string[]; twins?: string[] }> = {
  inventory: {},
  stats: { unique: [] },
  clientconfig: { unique: [] },
  quest_log: { unique: ["quest_id"] },
  quest_objective_progress: { unique: ["quest_id", "objective_id"] },
  friendslist: { unique: [], twins: ["friend_id"] },
  ignores: { unique: ["ignored_id"], twins: ["ignored_id"] },
  player_home: { unique: [] },
  currency: { unique: [] },
  guild_members: { unique: [] },
  cutscene_views: { unique: ["cutscene"] },
  collectables: {},
  learned_spells: {},
  equipment: { unique: [] },
  bags: { unique: [] },
  player_achievements: { unique: ["achievement_id"] },
  parties: { twins: ["leader_id"] },
  mail: { twins: ["sender_id", "recipient_id"] },
  trade_log: { twins: ["player_a_id", "player_b_id"] },
  reports: { twins: ["reporter_id", "target_id", "target_account_id"] },
};

const columnsOf = async (table: string): Promise<string[]> =>
  ((await query(`PRAGMA table_info(${table})`)) as any[]).map((row) => String(row.name));

const addColumnIfMissing = async (table: string, column: string, definition: string) => {
  if (!(await columnsOf(table)).includes(column)) await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
};

/** Dungeons and raids: what the editor defines, and each character's entry window and the portal it came through. Needs characters, so addCharacterKeys runs it. */
const createDungeonTables = async () => {
  log.info("Creating dungeons and dungeon_characters tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS dungeons (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      map TEXT NOT NULL UNIQUE,
      type TEXT NOT NULL,
      sizes TEXT NOT NULL,
      multipliers TEXT NOT NULL,
      entrance_x INTEGER NOT NULL,
      entrance_y INTEGER NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      portal_color TEXT NULL
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS dungeon_characters (
      character_id INTEGER PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      window_start INTEGER NOT NULL DEFAULT 0,
      used INTEGER NOT NULL DEFAULT 0,
      portal_map TEXT NULL,
      portal_x INTEGER NULL,
      portal_y INTEGER NULL
    )
  `);
  await addColumnIfMissing("dungeons", "portal_color", "TEXT DEFAULT NULL");
  await addColumnIfMissing("dungeons", "modes", "TEXT DEFAULT NULL");
  await query(`
    CREATE TABLE IF NOT EXISTS dungeon_gear (
      character_id INTEGER NOT NULL REFERENCES characters(id) ON DELETE CASCADE,
      template_id INTEGER NOT NULL,
      mode TEXT NOT NULL,
      period INTEGER NOT NULL,
      PRIMARY KEY (character_id, template_id, mode)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS battlegrounds (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      map TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      config TEXT NOT NULL
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS battleground_characters (
      character_id INTEGER NOT NULL PRIMARY KEY REFERENCES characters(id) ON DELETE CASCADE,
      wins INTEGER NOT NULL DEFAULT 0,
      losses INTEGER NOT NULL DEFAULT 0,
      kills INTEGER NOT NULL DEFAULT 0,
      deaths INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0
    )
  `);
  await addColumnIfMissing("parties", "raid", "INTEGER NOT NULL DEFAULT 0");
  for (const table of ["parties", "dungeon_characters"]) await addColumnIfMissing(table, "dungeon_choice", "TEXT DEFAULT NULL");
  await addColumnIfMissing("creature_spawn_pools", "spacing", "REAL NOT NULL DEFAULT 3");
};

const addCharacterKeys = async () => {
  log.info("Adding characters table and character_id keys...");
  await query(`
    CREATE TABLE IF NOT EXISTS characters (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      account_id INTEGER NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      name_key TEXT NOT NULL UNIQUE COLLATE NOCASE,
      class_id INTEGER DEFAULT NULL,
      map TEXT DEFAULT 'overworld' NOT NULL,
      position TEXT DEFAULT '0,0' NOT NULL,
      direction TEXT DEFAULT 'down' NOT NULL,
      is_dead INTEGER DEFAULT 0 NOT NULL,
      corpse_map TEXT DEFAULT NULL,
      corpse_x INTEGER DEFAULT NULL,
      corpse_y INTEGER DEFAULT NULL,
      stealth INTEGER DEFAULT 0 NOT NULL,
      noclip INTEGER DEFAULT 0 NOT NULL,
      party_id INTEGER DEFAULT NULL,
      guild_id INTEGER DEFAULT NULL,
      created_at INTEGER NOT NULL,
      deleted_at INTEGER DEFAULT NULL
    )
  `);
  await query("CREATE INDEX IF NOT EXISTS idx_characters_account ON characters (account_id)");
  await addColumnIfMissing("accounts", "active_character_id", "INTEGER DEFAULT NULL REFERENCES characters(id) ON DELETE SET NULL");

  for (const table of CHARACTER_TABLES) {
    const spec = CHARACTER_KEY_SPECS[table] || {};
    await addColumnIfMissing(table, "character_id", "INTEGER DEFAULT NULL REFERENCES characters(id) ON DELETE CASCADE");
    for (const twin of spec.twins || []) await addColumnIfMissing(table, twin, "INTEGER DEFAULT NULL");
    await query(`CREATE INDEX IF NOT EXISTS idx_${table}_character ON ${table} (character_id)`);
    if (spec.unique) {
      await query(`CREATE UNIQUE INDEX IF NOT EXISTS uk_${table}_character ON ${table} (${["character_id", ...spec.unique].join(", ")})`);
    }
  }
  await addColumnIfMissing("guilds", "leader_id", "INTEGER DEFAULT NULL");
  await query("CREATE INDEX IF NOT EXISTS idx_guilds_leader_id ON guilds (leader_id)");
  await query("CREATE INDEX IF NOT EXISTS idx_mail_recipient_id ON mail (recipient_id)");
  await query("CREATE INDEX IF NOT EXISTS idx_parties_leader_id ON parties (leader_id)");
  await createDungeonTables();
  await createGameSettingsTable();
};

const createGameSettingsTable = async () => {
  log.info("Creating game_settings table...");
  await query(`
    CREATE TABLE IF NOT EXISTS game_settings (
      setting_key TEXT NOT NULL PRIMARY KEY,
      value TEXT NOT NULL,
      updated_by TEXT NULL,
      updated_at INTEGER NOT NULL
    )
  `);
};

export const setupDatabase = async () => {
  // (before a column of the new name is added beside the old one)
  await renameStaminaToMana(true);
  await createAccountsTable();
  await addDeathColumns();
  await addSubscriptionColumns();
  await createSubscriptionTables();
  await createAllowedIpsTable();
  await createBlockedIpsTable();
  await createWhitelistTable();
  await insertLocalhost();
  await createInventoryTable();
  await createItemsTable();
  await createStatsTable();
  await createClientConfig();
  await createSpellsTable();
  await insertDefaultSpell();
  await createPermissionsTable();
  await createPermissionTypesTable();
  await createNpcTable();
  await createParticleTable();
  await createWeatherTable();
  await createDefaultWeather();
  await fillDefaultWeatherSounds();
  // Character classes (systems/classes.ts), and accounts.class_id on a database made before it
  await query(CLASSES_TABLE.sqlite);
  await query(SUBCLASSES_TABLE.sqlite);
  await query(SUBCLASS_HOTBARS_TABLE.sqlite);
  await query(CHARACTER_TALENTS_TABLE.sqlite);
  {
    const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'accounts'`)) as any[];
    if (!/\bclass_id\b/.test(String(rows?.[0]?.sql || ""))) await query(`ALTER TABLE accounts ADD COLUMN class_id INTEGER DEFAULT NULL`);
  }
  await createWorldTable();
  await createWorld('default', 'clear');
  await createWorld('overworld', 'rainy');
  await createQuestsTable();
  await createQuestLogTable();
  await createFriendsListTable();
  await createModerationTables();
  await createTradeLogTable();
  await createGrantWritesTable();
  await createMailTable();
  await createPartiesTable();
  await createCurrencyTable();
  await createGuildsTable();
  await createGuildRankTables();
  await createMountsTable();
  await insertDefaultMount();
  await createCutscenesTables();
  await createCollectablesTable();
  await createLearnedSpellsTable();
  await createEquipmentTable();
  await createBagsTable();
  await createLootTables();
  await createCreatureTables();
  await addCreatureTemplateColumns();
  await addPatrolPathColumns();
  await addInventorySlotColumns();
  await addItemColumns();
  await createPlayerHomeTable();
  await insertHomeItem();
  await addSpellColumns();
  await insertAreaSpells();
  await insertDemoQuests();
  await createIndexes();
  await addCharacterKeys();
};

/** The command line's part: sets the schema up, then ends the process. */
export const runSetup = async () => {
  try {
    log.info("Setting up database...");
    await setupDatabase();
    log.success("Database setup complete!");
    process.exit(0);
  } catch (error) {
    log.error(`Error setting up database: ${error}`);
    process.exit(1);
  }
};

// Run directly (bun setup-localdb); `bun setup` imports this file and calls runSetup (database_setup_dispatch.ts), and a test imports setupDatabase.
if (import.meta.main) await runSetup();
