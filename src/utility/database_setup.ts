
import query, { setQueryTimeout, transaction } from "../controllers/sqldatabase";
import log from "../modules/logger";
import { CHARACTER_TALENTS_TABLE, CLASSES_TABLE, SUBCLASSES_TABLE, SUBCLASS_HOTBARS_TABLE } from "../systems/classtable";
import { DEFAULT_SOUNDS, soundsText } from "../systems/weathersounds";
import { migrateGuildRanks } from "./guild_ranks_migration";
import { CHARACTER_TABLES } from "./charactertables";
import { makeCraftingTables } from "../systems/craftingtables";
import { makeActivityTables } from "../systems/activities/tables";
import { renameStaminaToMana } from "../systems/manacolumns";
const database = process.env.DATABASE_NAME || "TEMP_Mystika";

const createDatabase = async () => {
  log.info("Creating database...");
  const sql = `CREATE DATABASE IF NOT EXISTS ${database};`;
  await query(sql);
};

const useDatabase = async () => {
  const useDatabaseSql = `USE ${database};`;
  await query(useDatabaseSql);
};

const createAccountsTable = async () => {
  log.info("Creating accounts table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS accounts (
        id INT AUTO_INCREMENT PRIMARY KEY,
        email VARCHAR(255) NOT NULL UNIQUE,
        username VARCHAR(255) NOT NULL UNIQUE,
        token VARCHAR(255) UNIQUE DEFAULT NULL,
        password_hash VARCHAR(500) NOT NULL,
        last_login DATETIME DEFAULT NULL,
        online INT DEFAULT 0 NOT NULL,
        role INT DEFAULT 0 NOT NULL,
        banned INT DEFAULT 0 NOT NULL,
        ip_address VARCHAR(255) DEFAULT NULL,
        geo_location VARCHAR(255) DEFAULT NULL,
        verification_code VARCHAR(1000) DEFAULT NULL,
        reset_password_code VARCHAR(1000) DEFAULT NULL,
        map VARCHAR(255) DEFAULT 'overworld' NOT NULL,
        position VARCHAR(255) DEFAULT '0,0' NOT NULL,
        session_id VARCHAR(255) UNIQUE DEFAULT NULL,
        stealth INT DEFAULT 0 NOT NULL,
        direction VARCHAR(10) DEFAULT 'down' NOT NULL,
        verified INT DEFAULT 0 NOT NULL,
        noclip INT DEFAULT 0 NOT NULL,
        party_id INT DEFAULT NULL,
        guild_id INT DEFAULT NULL,
        guest_mode INT DEFAULT 0 NOT NULL,
        is_dead TINYINT DEFAULT 0 NOT NULL,
        corpse_map VARCHAR(64) DEFAULT NULL,
        corpse_x INT DEFAULT NULL,
        corpse_y INT DEFAULT NULL,
        subscribed INT NOT NULL DEFAULT 0,
        stripe_customer_id VARCHAR(64) DEFAULT NULL,
        subscription_ends BIGINT DEFAULT NULL,
        class_id INT DEFAULT NULL,
        token_expires BIGINT DEFAULT NULL,
        session_server VARCHAR(64) DEFAULT NULL,
        session_seen BIGINT DEFAULT NULL,
        owner_epoch BIGINT NOT NULL DEFAULT 0,
        saved_at BIGINT NOT NULL DEFAULT 0,
        client_settings TEXT DEFAULT NULL
      );
  `;
  await query(sql);
};

const addClassColumn = async () => {
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'accounts' AND COLUMN_NAME = 'class_id'`,
    [database]
  )) as any[];
  if (!exists[0] || Number(exists[0].count) === 0) await query(`ALTER TABLE accounts ADD COLUMN class_id INT DEFAULT NULL`);
};

const addDeathColumns = async () => {
  log.info("Adding death columns to accounts table...");
  const columns = [
    { name: "is_dead", type: "TINYINT DEFAULT 0 NOT NULL" },
    { name: "corpse_map", type: "VARCHAR(64) DEFAULT NULL" },
    { name: "corpse_x", type: "INT DEFAULT NULL" },
    { name: "corpse_y", type: "INT DEFAULT NULL" },
    // When the account token stops working (epoch ms): not a death column, added here with them.
    { name: "token_expires", type: "BIGINT DEFAULT NULL" },
    // Which realm holds the account's session, and when it last said so.
    { name: "session_server", type: "VARCHAR(64) DEFAULT NULL" },
    { name: "session_seen", type: "BIGINT DEFAULT NULL" },
    // Cluster mode: which node may save the player, and when it last did.
    { name: "owner_epoch", type: "BIGINT NOT NULL DEFAULT 0" },
    { name: "saved_at", type: "BIGINT NOT NULL DEFAULT 0" },
    { name: "client_settings", type: "TEXT DEFAULT NULL" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'accounts' AND COLUMN_NAME = ?`,
      [database, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const addSubscriptionColumns = async () => {
  log.info("Adding subscription columns to accounts table...");
  const columns = [
    { name: "subscribed", type: "INT NOT NULL DEFAULT 0" },
    { name: "stripe_customer_id", type: "VARCHAR(64) DEFAULT NULL" },
    { name: "subscription_ends", type: "BIGINT DEFAULT NULL" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'accounts' AND COLUMN_NAME = ?`,
      [database, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE accounts ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const createSubscriptionTables = async () => {
  log.info("Creating subscription tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_locks (
      name VARCHAR(64) NOT NULL PRIMARY KEY
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_status (
      id INT NOT NULL PRIMARY KEY,
      enabled INT NOT NULL DEFAULT 0,
      active INT NOT NULL DEFAULT 1,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  await query(`INSERT IGNORE INTO subscription_status (id, enabled, updated_at) VALUES (1, 0, 0)`);
  // Crafting: professions, recipes, stations and fishing grounds (systems/craftingtables.ts)
  log.info("Creating crafting tables...");
  await makeCraftingTables(query, "mysql");
  // Each change of an account's subscription the Gateway writes, for the realms to apply to the player online
  await query(`
    CREATE TABLE IF NOT EXISTS subscription_changes (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      account_id INT NOT NULL,
      subscribed INT NOT NULL,
      created_at BIGINT NOT NULL DEFAULT 0,
      INDEX (created_at)
    )
  `);
  // The Stripe settings saved from the control panel, as systems/subscriptions.ts SETTINGS_TABLE declares it
  await query("CREATE TABLE IF NOT EXISTS subscription_settings (id INT NOT NULL PRIMARY KEY, secret_key TEXT NOT NULL, webhook_secret TEXT NOT NULL, price_id VARCHAR(255) NOT NULL, updated_at BIGINT NOT NULL DEFAULT 0, updated_by VARCHAR(255) DEFAULT NULL)");
};

const createInventoryTable = async () => {
  log.info("Creating inventory table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS inventory (
        id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
        username VARCHAR(255) NOT NULL,
        item VARCHAR(255) NOT NULL,
        quantity INT NOT NULL,
        equipped INT NOT NULL DEFAULT 0,
        slot INT NULL DEFAULT NULL,
        bag_slot INT NULL DEFAULT NULL,
        bound INT NOT NULL DEFAULT 0
    )
  `;
  await query(sql);
};

const createItemsTable = async () => {
  log.info("Creating items table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS items (
        id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
        name VARCHAR(255) NOT NULL UNIQUE,
        type VARCHAR(255) NOT NULL,
        quality VARCHAR(255) NOT NULL,
        description VARCHAR(255) DEFAULT NULL,
        icon VARCHAR(1000) DEFAULT NULL,
        stat_armor INT DEFAULT NULL,
        stat_damage INT DEFAULT NULL,
        stat_healing INT DEFAULT NULL,
        stat_critical_chance INT DEFAULT NULL,
        stat_critical_damage INT DEFAULT NULL,
        stat_health INT DEFAULT NULL,
        stat_mana INT DEFAULT NULL,
        stat_avoidance INT DEFAULT NULL,
        stat_resilience INT DEFAULT NULL,
        level_requirement INT DEFAULT NULL,
        equipment_slot VARCHAR(255) DEFAULT NULL,
        equipable INT NOT NULL DEFAULT 0,
        bag_slots INT NULL DEFAULT 0,
        sell_price INT NOT NULL DEFAULT 1,
        buy_price INT NOT NULL DEFAULT 0,
        restore_health INT NOT NULL DEFAULT 0,
        restore_mana INT NOT NULL DEFAULT 0,
        no_combat INT NOT NULL DEFAULT 0,
        teleports_home INT NOT NULL DEFAULT 0,
        soulbound INT NOT NULL DEFAULT 0,
        binding VARCHAR(16) NOT NULL DEFAULT 'none',
        sellable INT NOT NULL DEFAULT 1,
        teaches_recipe INT DEFAULT NULL,
        effect_seconds INT NOT NULL DEFAULT 0,
        effect_group VARCHAR(64) DEFAULT NULL,
        sprite_sheet VARCHAR(255) DEFAULT NULL
    )
  `;
  await query(sql);
};

const createStatsTable = async () => {
  log.info("Creating stats table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS stats (
        id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
        username VARCHAR(255) NOT NULL UNIQUE,
        health INT NOT NULL DEFAULT 100,
        max_health INT NOT NULL DEFAULT 100,
        mana INT NOT NULL DEFAULT 100,
        max_mana INT NOT NULL DEFAULT 100,
        xp INT NOT NULL DEFAULT 0,
        max_xp INT NOT NULL DEFAULT 100,
        level INT NOT NULL DEFAULT 1,
        stat_critical_damage INT NOT NULL DEFAULT 0,
        stat_critical_chance INT NOT NULL DEFAULT 0,
        stat_armor INT NOT NULL DEFAULT 0,
        stat_damage INT NOT NULL DEFAULT 0,
        stat_healing INT NOT NULL DEFAULT 0,
        stat_health INT NOT NULL DEFAULT 0,
        stat_mana INT NOT NULL DEFAULT 0,
        stat_avoidance INT NOT NULL DEFAULT 0
    )
  `;
  await query(sql);
};

const createClientConfig = async () => {
  log.info("Creating clientconfig table...");
  const sql = `
      CREATE TABLE IF NOT EXISTS clientconfig (
        id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
        username VARCHAR(255) NOT NULL UNIQUE,
        fps INT NOT NULL DEFAULT 60,
        music_volume INT NOT NULL DEFAULT 50,
        effects_volume INT NOT NULL DEFAULT 30,
        ambience_volume INT NOT NULL DEFAULT 50,
        weather_volume INT NOT NULL DEFAULT 60,
        muted INT NOT NULL DEFAULT 0,
        auto_loot INT NOT NULL DEFAULT 0,
        epilepsy_mode INT NOT NULL DEFAULT 0,
        hotbar_config JSON DEFAULT NULL,
        inventory_config JSON DEFAULT NULL
    )
  `;
  await query(sql);
};

const createSpellsTable = async () => {
  log.info("Creating spells table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS spells (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      name VARCHAR(255) NOT NULL,
      damage INT NULL DEFAULT 0,
      mana INT NULL DEFAULT 0,
      \`range\` INT NULL DEFAULT 0,
      type VARCHAR(255) NULL DEFAULT 'cast',
      cast_time DOUBLE NULL DEFAULT 0,
      cooldown INT NULL DEFAULT 0,
      can_move INT NULL DEFAULT 0,
      description VARCHAR(255) NULL,
      icon VARCHAR(255) NULL DEFAULT NULL,
      effects TEXT NULL DEFAULT NULL,
      particles VARCHAR(500) NULL DEFAULT NULL,
      aoe_radius INT NULL DEFAULT NULL,
      ground_aoe TINYINT(1) NULL DEFAULT 0,
      ground_duration INT NULL DEFAULT 0,
      is_thrown TINYINT(1) NULL DEFAULT 0,
      charge_distance INT NULL DEFAULT 0,
      teleport_behind TINYINT(1) NULL DEFAULT 0,
      replaces VARCHAR(255) NULL DEFAULT NULL,
      player_strength INT NULL DEFAULT 100
    )
  `;
  await query(sql);
};

const widenSpellCastTime = async () => {
  const rows = (await query(
    `SELECT DATA_TYPE as type FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'spells' AND COLUMN_NAME = 'cast_time'`,
    [database]
  )) as any[];
  const type = String(rows[0]?.type ?? rows[0]?.DATA_TYPE ?? "").toLowerCase();
  if (type.includes("int")) {
    await query(`ALTER TABLE spells MODIFY COLUMN cast_time DOUBLE NULL DEFAULT 0`);
    log.info("Widened spells.cast_time to hold fractions of a second");
  }
};

const insertDefaultSpell = async () => {
  log.info("Inserting default spell...");
  const checkSql = `SELECT COUNT(*) as count FROM spells WHERE name = 'frost_bolt'`;
  const result = await query(checkSql) as Array<{ count: number }>;

  if (result[0]?.count === 0) {
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move) VALUES
      ('frost_bolt', 10, 10, 1000, 'spell', 2, 1, 'A frosty projectile that deals damage to a single target.', 'frost_bolt', 0)`;
    await query(sql);
  } else {
    log.debug("Default spell 'frost_bolt' already exists - skipping");
  }

  const poisonCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'poison_bolt'`) as Array<{ count: number }>;
  if (poisonCheck[0]?.count === 0) {
    const poisonEffects = JSON.stringify([
      { type: "damage_over_time", value: 4, duration: 12, interval: 3, stackable: true, max_stacks: 5 },
    ]);
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
      ('poison_bolt', 5, 8, 1000, 'spell', 1, 6, 'A venomous bolt that poisons the target, dealing damage over time. Stacks up to 5 times.', 'poison_bolt', 0, ?)`;
    await query(sql, [poisonEffects]);
  } else {
    log.debug("Spell 'poison_bolt' already exists - skipping");
  }

  const interruptCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'mind_freeze'`) as Array<{ count: number }>;
  if (interruptCheck[0]?.count === 0) {
    const interruptEffects = JSON.stringify([
      { type: "interrupt", value: 0, duration: 3 },
    ]);
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
      ('mind_freeze', 0, 5, 1000, 'spell', 0, 15, 'Freezes the target''s mind, interrupting their spell cast and locking their spells for 3 seconds.', 'mind_freeze', 1, ?)`;
    await query(sql, [interruptEffects]);
  } else {
    log.debug("Spell 'mind_freeze' already exists - skipping");
  }

  const stunCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'stun_strike'`) as Array<{ count: number }>;
  if (stunCheck[0]?.count === 0) {
    const stunEffects = JSON.stringify([
      { type: "stun", value: 0, duration: 3 },
    ]);
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, effects) VALUES
      ('stun_strike', 5, 10, 200, 'spell', 0, 30, 'Stuns the target for 3 seconds, preventing movement and spell casting.', 'stun_strike', 1, ?)`;
    await query(sql, [stunEffects]);
  } else {
    log.debug("Spell 'stun_strike' already exists - skipping");
  }

  const fireStormCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'fire_storm'`) as Array<{ count: number }>;
  if (fireStormCheck[0]?.count === 0) {
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, aoe_radius, ground_aoe, ground_duration) VALUES
      ('fire_storm', 8, 15, 800, 'spell', 2, 12, 'Summons a fiery storm at a target location, dealing damage to all enemies in the area for 6 seconds.', 'fire_storm', 0, 150, 1, 6)`;
    await query(sql);
  } else {
    log.debug("Spell 'fire_storm' already exists - skipping");
  }

  const healingCircleCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'healing_circle'`) as Array<{ count: number }>;
  if (healingCircleCheck[0]?.count === 0) {
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, aoe_radius, ground_aoe, ground_duration) VALUES
      ('healing_circle', -5, 20, 800, 'spell', 2, 15, 'Creates a healing circle at a target location, restoring health to allies in the area for 8 seconds.', 'healing_circle', 0, 120, 1, 8)`;
    await query(sql);
  } else {
    log.debug("Spell 'healing_circle' already exists - skipping");
  }

  const fireFlaskCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'fire_flask'`) as Array<{ count: number }>;
  if (fireFlaskCheck[0]?.count === 0) {
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, aoe_radius, ground_aoe, ground_duration, is_thrown) VALUES
      ('fire_flask', 6, 12, 600, 'spell', 1, 10, 'Throw a flaming flask that arcs through the air and explodes on impact, dealing damage and leaving a burning patch for 4 seconds.', 'fire_flask', 1, 100, 1, 4, 1)`;
    await query(sql);
  } else {
    log.debug("Spell 'fire_flask' already exists - skipping");
  }

  const shadowStepCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'shadow_step'`) as Array<{ count: number }>;
  if (shadowStepCheck[0]?.count === 0) {
    const shadowStepEffects = JSON.stringify([
      { type: "stun", value: 0, duration: 1.5 },
    ]);
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, charge_distance, effects) VALUES
      ('shadow_step', 0, 10, 400, 'spell', 0, 8, 'Dash through the shadows to close the distance to your target, briefly stunning them on arrival.', 'shadow_step', 1, 300, ?)`;
    await query(sql, [shadowStepEffects]);
  } else {
    log.debug("Spell 'shadow_step' already exists - skipping");
  }

  const shadowStrikeCheck = await query(`SELECT COUNT(*) as count FROM spells WHERE name = 'shadow_strike'`) as Array<{ count: number }>;
  if (shadowStrikeCheck[0]?.count === 0) {
    const shadowStrikeEffects = JSON.stringify([
      { type: "stun", value: 0, duration: 2 },
    ]);
    const sql = `INSERT INTO spells (name, damage, mana, \`range\`, type, cast_time, cooldown, description, icon, can_move, teleport_behind, effects) VALUES
      ('shadow_strike', 0, 12, 350, 'spell', 0, 12, 'Vanish into darkness and reappear behind your target, stunning them for 2 seconds.', 'shadow_strike', 1, 1, ?)`;
    await query(sql, [shadowStrikeEffects]);
  } else {
    log.debug("Spell 'shadow_strike' already exists - skipping");
  }
};

const createPermissionsTable = async () => {
  log.info("Creating permissions table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS permissions (
      username VARCHAR(255) NOT NULL UNIQUE PRIMARY KEY,
      permissions VARCHAR(255) NOT NULL
    )
  `;
  await query(sql);
};

const createPermissionTypesTable = async () => {
  log.info("Creating permission_types table...");

  const createTableSql = `
    CREATE TABLE IF NOT EXISTS permission_types (
      name VARCHAR(255) NOT NULL UNIQUE PRIMARY KEY
    );
  `;
  await query(createTableSql);

  const checkSql = `SELECT COUNT(*) as count FROM permission_types`;
  const result = await query(checkSql) as Array<{ count: number }>;

  if (result[0]?.count === 0) {
    const insertPermissionsSql = `
      INSERT INTO permission_types (name) VALUES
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
        ('admin.items'),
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
      ('tools.creature_editor'),
      ('tools.item_editor'),
      ('tools.mount_editor'),
      ('tools.spell_editor'),
      ('tools.weather_editor'),
      ('tools.quest_editor'),
          ('tools.particle_editor'),
        ('admin.loot'),
        ('admin.mute'),
        ('admin.unmute'),
        ('admin.reports'),
        ('admin.trades'),
        ('admin.cooldowns'),
        ('admin.subscription')
    `;
    await query(insertPermissionsSql);
  } else {
    log.debug("Permission types already exist - skipping");
  }

  // Self-healing for existing databases: later-added permissions.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.revive')`);
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.kill')`);
  // Opens the gateway monitoring dashboard (Frostfire Forge Gateway).
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('server.gateway')`);
  // Chat mutes and the player reports.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.mute'), ('admin.unmute'), ('admin.reports')`);
  // The log of trades between players.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.trades')`);
  // Resetting a player's cooldowns.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.cooldowns')`);
  // The auction house listings in the control panel.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.auction')`);
  // The class editor (character classes).
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.class_editor')`);
  // The instance editor (dungeons and raids).
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.dungeon_editor')`);
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.portal_editor')`);
  // Choosing what a player who has not subscribed may not do.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.subscription')`);
  // Saving the Stripe keys from the control panel.
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.stripe')`);
  // /speed
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.speed')`);
  // /zoom
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.zoom')`);
  // /time
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('admin.time')`);
  // The mailbox editor (/mailbox).
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.mailbox_editor')`);
  // The world map editor (/worldmap).
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.worldmap_editor')`);
  await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.profession_editor')`);
};

/** Quest-giver flag added to npcs after its first release. */
const addNpcQuestGiverColumn = async () => {
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'npcs' AND COLUMN_NAME = 'quest_giver'`,
    [database]
  )) as any[];
  if (!exists[0] || Number(exists[0].count) === 0) {
    await query(`ALTER TABLE npcs ADD COLUMN quest_giver TINYINT NOT NULL DEFAULT 0`);
  }
};

/** Gossip chain added to npcs after its first release. One line per step. */
const addNpcGossipColumn = async () => {
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'npcs' AND COLUMN_NAME = 'gossip'`,
    [database]
  )) as any[];
  if (!exists[0] || Number(exists[0].count) === 0) {
    await query(`ALTER TABLE npcs ADD COLUMN gossip TEXT`);
  }
};

/** Worn sprites added to npcs after its first release: off hand (a shield), belt, cape and wristguards. */
const addNpcWornSpriteColumns = async () => {
  for (const column of ["sprite_off_hand_weapon", "sprite_belt", "sprite_cape", "sprite_wristguards"]) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'npcs' AND COLUMN_NAME = ?`,
      [database, column]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE npcs ADD COLUMN ${column} VARCHAR(255) DEFAULT NULL`);
    }
  }
};

const createNpcTable = async () => {
  log.info("Creating npcs table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS npcs (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      last_updated DATETIME DEFAULT CURRENT_TIMESTAMP,
      name VARCHAR(255) DEFAULT NULL,
      subname VARCHAR(255) DEFAULT NULL,
      map VARCHAR(255) NOT NULL,
      position VARCHAR(255) NOT NULL,
      direction VARCHAR(10) NOT NULL,
      dialog VARCHAR(500) DEFAULT NULL,
      gossip TEXT,
      hidden INT NOT NULL DEFAULT 0,
      script VARCHAR(5000) DEFAULT NULL,
      particles VARCHAR(500) DEFAULT NULL,
      quest_giver TINYINT NOT NULL DEFAULT 0,
      sprite_type VARCHAR(10) NOT NULL DEFAULT 'animated',
      sprite_body VARCHAR(255) DEFAULT NULL,
      sprite_head VARCHAR(255) DEFAULT NULL,
      sprite_helmet VARCHAR(255) DEFAULT NULL,
      sprite_shoulderguards VARCHAR(255) DEFAULT NULL,
      sprite_neck VARCHAR(255) DEFAULT NULL,
      sprite_hands VARCHAR(255) DEFAULT NULL,
      sprite_chest VARCHAR(255) DEFAULT NULL,
      sprite_feet VARCHAR(255) DEFAULT NULL,
      sprite_legs VARCHAR(255) DEFAULT NULL,
      sprite_weapon VARCHAR(255) DEFAULT NULL,
      sprite_off_hand_weapon VARCHAR(255) DEFAULT NULL,
      sprite_belt VARCHAR(255) DEFAULT NULL,
      sprite_cape VARCHAR(255) DEFAULT NULL,
      sprite_wristguards VARCHAR(255) DEFAULT NULL,
      vendor_items TEXT,
      innkeeper INT NOT NULL DEFAULT 0,
      auctioneer INT NOT NULL DEFAULT 0,
      trainer_profession INT NULL,
      trainer_ranks INT NULL,
      sound_npc INT NOT NULL DEFAULT 0,
      sound VARCHAR(255) DEFAULT NULL,
      sound_radius INT NOT NULL DEFAULT 0
    )
  `;
  await query(sql);
};

const createParticleTable = async () => {
  log.info("Creating particles table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS particles (
      name VARCHAR(255) NOT NULL UNIQUE PRIMARY KEY,
      size INT NOT NULL DEFAULT '1',
      color VARCHAR(45) NOT NULL DEFAULT 'transparent',
      velocity VARCHAR(45) NOT NULL DEFAULT '0,0',
      lifetime INT NOT NULL DEFAULT '100',
      opacity FLOAT NOT NULL DEFAULT '1',
      visible INT NOT NULL DEFAULT '1',
      gravity VARCHAR(45) NOT NULL DEFAULT '0,0',
      localposition VARCHAR(45) NOT NULL DEFAULT '0,0',
      amount INT NOT NULL DEFAULT '1',
      \`interval\` INT NOT NULL DEFAULT '1',
      staggertime FLOAT NOT NULL DEFAULT '0',
      spread VARCHAR(45) NOT NULL DEFAULT '0,0',
      affected_by_weather INT NOT NULL DEFAULT 0,
      zIndex INT NOT NULL DEFAULT 0,
      glow_intensity FLOAT NOT NULL DEFAULT 0,
      glow_radius FLOAT NOT NULL DEFAULT 0,
      static_light INT NOT NULL DEFAULT 0,
      brightness FLOAT NOT NULL DEFAULT 1,
      affected_by_time INT DEFAULT 0,
      time_on VARCHAR(5) DEFAULT NULL,
      time_off VARCHAR(5) DEFAULT NULL,
      image VARCHAR(255) DEFAULT NULL,
      blend VARCHAR(16) NOT NULL DEFAULT 'light',
      color_end VARCHAR(32) DEFAULT NULL,
      size_end INT NOT NULL DEFAULT 0,
      flicker FLOAT NOT NULL DEFAULT 0,
      ground_light FLOAT NOT NULL DEFAULT 0,
      fade_in FLOAT NOT NULL DEFAULT 0.4,
      directions TEXT DEFAULT NULL,
      ring INT NOT NULL DEFAULT 0,
      shape VARCHAR(16) NOT NULL DEFAULT 'round',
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
    )
  `;
  await query(sql);
};

const createWeatherTable = async () => {
  log.info("Creating weather table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS weather (
      name VARCHAR(100) NOT NULL UNIQUE PRIMARY KEY,
      ambience FLOAT NOT NULL DEFAULT 0,
      wind_direction VARCHAR(5) NOT NULL DEFAULT 'none',
      wind_speed FLOAT NOT NULL DEFAULT 0,
      humidity FLOAT NOT NULL DEFAULT 30,
      temperature FLOAT NOT NULL DEFAULT 68,
      precipitation FLOAT NOT NULL DEFAULT 0,
      clouds FLOAT DEFAULT NULL,
      sounds TEXT DEFAULT NULL
    )
  `;
  await query(sql);
  // What a weather sounds like (systems/weathersounds.ts), added after the table's first release.
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'weather' AND COLUMN_NAME = 'sounds'`,
    [database]
  )) as any[];
  if (!exists[0] || Number(exists[0].count) === 0) await query(`ALTER TABLE weather ADD COLUMN sounds TEXT DEFAULT NULL`);
  // How much of the sky is cloud (the Weather Editor's Clouds), added after sounds.
  const clouds = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'weather' AND COLUMN_NAME = 'clouds'`,
    [database]
  )) as any[];
  if (!clouds[0] || Number(clouds[0].count) === 0) await query(`ALTER TABLE weather ADD COLUMN clouds FLOAT DEFAULT NULL`);
}

/** The seeded weathers that have no sounds yet are given the ones the game played before they could be chosen. */
const fillDefaultWeatherSounds = async () => {
  for (const [name, sounds] of Object.entries(DEFAULT_SOUNDS)) {
    await query(`UPDATE weather SET sounds = ? WHERE name = ? AND sounds IS NULL`, [soundsText(sounds), name]);
  }
};

const createDefaultWeather = async () => {
  log.info("Creating default weather...");

  const checkClear = `SELECT COUNT(*) as count FROM weather WHERE name = 'clear'`;
  const clearResult = await query(checkClear) as Array<{ count: number }>;

  if (clearResult[0]?.count === 0) {
    const sql = `INSERT INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('clear', 0, 'none', 0, 30, 68, 0)`;
    await query(sql);
  } else {
    log.debug("Default weather 'clear' already exists - skipping");
  }

  const checkThunderstorm = `SELECT COUNT(*) as count FROM weather WHERE name = 'thunderstorm'`;
  const thunderstormResult = await query(checkThunderstorm) as Array<{ count: number }>;

  if (thunderstormResult[0]?.count === 0) {
    const sql = `INSERT INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('thunderstorm', 0.8, 'right', 25, 90, 55, 80)`;
    await query(sql);
  } else {
    log.debug("Default weather 'thunderstorm' already exists - skipping");
  }

  // "darkness": no shadows and a near-black scene (the client's ambience keys off the name); still air, no precipitation
  const checkDarkness = `SELECT COUNT(*) as count FROM weather WHERE name = 'darkness'`;
  const darknessResult = await query(checkDarkness) as Array<{ count: number }>;

  if (darknessResult[0]?.count === 0) {
    const sql = `INSERT INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ('darkness', 0.9, 'none', 0, 40, 50, 0)`;
    await query(sql);
  } else {
    log.debug("Default weather 'darkness' already exists - skipping");
  }

  const more: Array<[string, string]> = [
    ["rainy", "('rainy', 0, 'left', 6, 85, 58, 50)"],
    ["snowy", "('snowy', 0, 'left', 4, 80, 25, 80)"],
    ["sandstorm", "('sandstorm', 0, 'right', 35, 10, 100, 0)"],
    // "tornado": drawn as a thunderstorm, with tornadoes (systems/tornadoes.ts)
    ["tornado", "('tornado', 0.85, 'right', 30, 85, 68, 75)"],
    // "blizzard": only in the snow zones, as harsh as its wind speed says, falling as its precipitation says
    ["blizzard", "('blizzard', 0, 'right', 35, 85, 10, 80)"],
    // "fog": a pale haze everywhere, as thick as its humidity says
    ["fog", "('fog', 0.15, 'none', 3, 95, 50, 0)"],
  ];
  for (const [name, values] of more) {
    const found = await query(`SELECT COUNT(*) as count FROM weather WHERE name = '${name}'`) as Array<{ count: number }>;
    if (found[0]?.count === 0) {
      await query(`INSERT INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation) VALUES ${values}`);
    } else {
      log.debug(`Default weather '${name}' already exists - skipping`);
    }
  }
  // "partial_cloudy" and "cloudy": dry skies, drawn as the shadows of their clouds drifting over the ground by day
  const skies: Array<[string, string]> = [
    ["partial_cloudy", "('partial_cloudy', 0, 'right', 5, 50, 66, 0, 45)"],
    ["cloudy", "('cloudy', 0, 'right', 8, 70, 60, 0, 85)"],
  ];
  for (const [name, values] of skies) {
    const found = await query(`SELECT COUNT(*) as count FROM weather WHERE name = '${name}'`) as Array<{ count: number }>;
    if (found[0]?.count === 0) {
      await query(`INSERT INTO weather (name, ambience, wind_direction, wind_speed, humidity, temperature, precipitation, clouds) VALUES ${values}`);
    } else {
      log.debug(`Default weather '${name}' already exists - skipping`);
    }
  }
}

const createWorldTable = async () => {
  log.info("Creating world table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS worlds (
      name VARCHAR(100) NOT NULL UNIQUE PRIMARY KEY,
      weather VARCHAR(45) NOT NULL DEFAULT 'none'
    )
  `;
  await query(sql);
};

const createWorld = async (name: string, weather: string) => {
  log.info(`Creating world '${name}'...`);
  const checkSql = `SELECT COUNT(*) as count FROM worlds WHERE name = '${name}'`;
  const result = await query(checkSql) as Array<{ count: number }>;

  if (result[0]?.count === 0) {
    const sql = `INSERT INTO worlds (name, weather) VALUES ('${name}', '${weather}')`;
    await query(sql);
  } else {
    log.debug(`World '${name}' already exists - skipping`);
  }
}

const createQuestsTable = async () => {
  log.info("Creating quests table...");
  await query(`
    CREATE TABLE IF NOT EXISTS quests (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      name VARCHAR(255) NOT NULL,
      zone VARCHAR(255) DEFAULT NULL,
      offer_text TEXT NOT NULL,
      description TEXT NOT NULL,
      progress_text TEXT NOT NULL,
      completion_text TEXT NOT NULL,
      required_level INT NOT NULL DEFAULT 1,
      quest_level INT NOT NULL DEFAULT 0,
      xp_reward INT NOT NULL DEFAULT 0,
      copper_reward INT NOT NULL DEFAULT 0,
      repeatable VARCHAR(16) NOT NULL DEFAULT 'none',
      next_quest_id INT DEFAULT NULL,
      sort_order INT NOT NULL DEFAULT 0
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_prerequisites (
      quest_id INT NOT NULL,
      required_quest_id INT NOT NULL,
      PRIMARY KEY (quest_id, required_quest_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_objectives (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      quest_id INT NOT NULL,
      sort_order INT NOT NULL DEFAULT 0,
      type VARCHAR(16) NOT NULL,
      target VARCHAR(255) NOT NULL,
      required_count INT NOT NULL DEFAULT 1,
      target_x INT DEFAULT NULL,
      target_y INT DEFAULT NULL,
      target_radius INT DEFAULT NULL,
      target_map VARCHAR(255) DEFAULT NULL,
      description VARCHAR(255) DEFAULT NULL
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_rewards (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      quest_id INT NOT NULL,
      item_name VARCHAR(255) NOT NULL,
      quantity INT NOT NULL DEFAULT 1,
      is_choice TINYINT NOT NULL DEFAULT 0,
      sort_order INT NOT NULL DEFAULT 0
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS npc_quests (
      npc_id INT NOT NULL,
      quest_id INT NOT NULL,
      \`role\` VARCHAR(16) NOT NULL,
      PRIMARY KEY (npc_id, quest_id, \`role\`)
    )
  `);
};

const createQuestLogTable = async () => {
  log.info("Creating quest log table...");
  await query(`
    CREATE TABLE IF NOT EXISTS quest_log (
      username VARCHAR(255) NOT NULL,
      quest_id INT NOT NULL,
      state VARCHAR(16) NOT NULL DEFAULT 'active',
      accepted_at BIGINT NOT NULL DEFAULT 0,
      completed_at BIGINT NOT NULL DEFAULT 0,
      times_completed INT NOT NULL DEFAULT 0,
      PRIMARY KEY (username, quest_id)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS quest_objective_progress (
      username VARCHAR(255) NOT NULL,
      quest_id INT NOT NULL,
      objective_id INT NOT NULL,
      count INT NOT NULL DEFAULT 0,
      PRIMARY KEY (username, quest_id, objective_id)
    )
  `);
};

const createFriendsListTable = async () => {
  log.info("Creating friends list table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS friendslist (
      username VARCHAR(255) NOT NULL PRIMARY KEY UNIQUE,
      friends TEXT NOT NULL
    )
  `;
  await query(sql);
};

/** Mutes, ignore lists and player reports. Times are milliseconds since the epoch. */
const createModerationTables = async () => {
  log.info("Creating mutes, ignores and reports tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS mutes (
      username VARCHAR(255) NOT NULL PRIMARY KEY,
      muted_by VARCHAR(255) NOT NULL,
      reason VARCHAR(500) DEFAULT NULL,
      created_at BIGINT NOT NULL,
      expires_at BIGINT DEFAULT NULL
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS ignores (
      username VARCHAR(255) NOT NULL,
      ignored VARCHAR(255) NOT NULL,
      created_at BIGINT NOT NULL,
      PRIMARY KEY (username, ignored)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS reports (
      id INT AUTO_INCREMENT PRIMARY KEY,
      reporter VARCHAR(255) NOT NULL,
      target VARCHAR(255) NOT NULL,
      category VARCHAR(32) NOT NULL,
      details VARCHAR(500) DEFAULT NULL,
      chat_log TEXT NOT NULL,
      map VARCHAR(255) DEFAULT NULL,
      x INT DEFAULT NULL,
      y INT DEFAULT NULL,
      target_map VARCHAR(255) DEFAULT NULL,
      target_x INT DEFAULT NULL,
      target_y INT DEFAULT NULL,
      created_at BIGINT NOT NULL,
      status VARCHAR(16) NOT NULL DEFAULT 'open',
      resolved_by VARCHAR(255) DEFAULT NULL,
      resolved_at BIGINT DEFAULT NULL,
      resolution VARCHAR(500) DEFAULT NULL,
      INDEX idx_reports_status (status)
    )
  `);
};

/** Mail between players: what is attached (items as JSON, and coins) waits until it is taken. Times are milliseconds since the epoch. */
const createMailTable = async () => {
  log.info("Creating mail table...");
  await query(`
    CREATE TABLE IF NOT EXISTS mail (
      id INT AUTO_INCREMENT PRIMARY KEY,
      recipient VARCHAR(255) NOT NULL,
      sender VARCHAR(255) NOT NULL,
      subject VARCHAR(64) NOT NULL,
      body TEXT NOT NULL,
      items TEXT NOT NULL,
      copper INT NOT NULL DEFAULT 0,
      silver INT NOT NULL DEFAULT 0,
      gold INT NOT NULL DEFAULT 0,
      sent_at BIGINT NOT NULL,
      expires_at BIGINT NOT NULL,
      is_read INT NOT NULL DEFAULT 0,
      returned INT NOT NULL DEFAULT 0,
      INDEX idx_mail_recipient (recipient)
    )
  `);
  // The mailboxes placed by hand (/mailbox): a map's spots as a JSON list. A map without a row has them in front of its inns.
  await query(`CREATE TABLE IF NOT EXISTS mailbox_spots (map VARCHAR(191) NOT NULL PRIMARY KEY, spots MEDIUMTEXT NOT NULL)`);
  // The places named on world maps (/worldmap): a map's places as a JSON list, and whether its zones are drawn.
  await query(`CREATE TABLE IF NOT EXISTS map_places (map VARCHAR(191) NOT NULL PRIMARY KEY, places MEDIUMTEXT NOT NULL, zones TINYINT NOT NULL DEFAULT 1)`);
};

/** Every trade two players completed: what each gave (JSON: items and coins). Times are milliseconds since the epoch. */
const createTradeLogTable = async () => {
  log.info("Creating trade_log table...");
  await query(`
    CREATE TABLE IF NOT EXISTS trade_log (
      id INT AUTO_INCREMENT PRIMARY KEY,
      player_a VARCHAR(255) NOT NULL,
      player_b VARCHAR(255) NOT NULL,
      a_gave TEXT NOT NULL,
      b_gave TEXT NOT NULL,
      created_at BIGINT NOT NULL,
      INDEX idx_trade_log_player_a (player_a),
      INDEX idx_trade_log_player_b (player_b)
    )
  `);
};

const createGrantWritesTable = async () => {
  log.info("Creating grant_writes table...");
  await query(`CREATE TABLE IF NOT EXISTS grant_writes (id VARCHAR(191) NOT NULL PRIMARY KEY, written_at BIGINT NOT NULL)`);
};

const createPlayerHomeTable = async () => {
  log.info("Creating player_home table...");
  await query(`
    CREATE TABLE IF NOT EXISTS player_home (
      username VARCHAR(255) NOT NULL PRIMARY KEY,
      npc_id INT DEFAULT NULL,
      offset_x INT NOT NULL DEFAULT 0,
      offset_y INT NOT NULL DEFAULT 0,
      used_at BIGINT NOT NULL DEFAULT 0,
      INDEX idx_player_home_npc (npc_id)
    )
  `);
};

const createPartiesTable = async () => {
  log.info("Creating parties table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS parties (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      leader VARCHAR(255) NOT NULL,
      members TEXT DEFAULT NULL
    )
  `;
  await query(sql);
}

const createCurrencyTable = async () => {
  log.info("Creating currency table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS currency (
      username VARCHAR(255) NOT NULL PRIMARY KEY UNIQUE,
      copper INT NOT NULL DEFAULT 0,
      silver INT NOT NULL DEFAULT 0,
      gold INT NOT NULL DEFAULT 0
    )
  `;
  await query(sql);
};

const createGuildsTable = async () => {
  log.info("Creating guilds table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS guilds (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      name VARCHAR(255) NOT NULL UNIQUE,
      leader VARCHAR(255) NOT NULL,
      members TEXT DEFAULT NULL,
      bank TEXT DEFAULT NULL,
      rank_permissions TEXT DEFAULT NULL,
      created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
    )
  `;
  await query(sql);
};

const createGuildRankTables = async () => {
  log.info("Creating guild rank tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS guild_ranks (
      guild_id INT NOT NULL,
      rank_index INT NOT NULL,
      name VARCHAR(20) NOT NULL,
      permissions INT NOT NULL DEFAULT 0,
      PRIMARY KEY (guild_id, rank_index)
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS guild_members (
      username VARCHAR(255) NOT NULL PRIMARY KEY,
      guild_id INT NOT NULL,
      rank_index INT NOT NULL,
      public_note VARCHAR(31) NOT NULL DEFAULT '',
      officer_note VARCHAR(31) NOT NULL DEFAULT '',
      joined_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
    )
  `);
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'guilds' AND COLUMN_NAME = 'motd'`,
    [database]
  )) as any[];
  if (!exists[0] || Number(exists[0].count) === 0) await query(`ALTER TABLE guilds ADD COLUMN motd VARCHAR(128) NOT NULL DEFAULT ''`);
  const migrated = await migrateGuildRanks((sql, values) => query(sql, values || []), transaction);
  if (migrated > 0) log.info(`Gave ${migrated} guild(s) ranks and member rows`);
};

const createMountsTable = async () => {
  log.info("Creating mounts table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS mounts (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      name VARCHAR(255) NOT NULL UNIQUE,
      description VARCHAR(500) NOT NULL,
      particles VARCHAR(500) DEFAULT NULL,
      icon VARCHAR(5000) DEFAULT NULL
    )
  `;
  await query(sql);
};

const createCutscenesTables = async () => {
  log.info("Creating cutscenes tables...");
  await query(`
    CREATE TABLE IF NOT EXISTS cutscenes (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      name VARCHAR(64) NOT NULL UNIQUE,
      data MEDIUMTEXT NOT NULL,
      updated_by VARCHAR(255) NULL,
      updated_at BIGINT NOT NULL DEFAULT 0
    )
  `);
  await query(`
    CREATE TABLE IF NOT EXISTS cutscene_views (
      username VARCHAR(255) NOT NULL,
      cutscene VARCHAR(64) NOT NULL,
      seen_at BIGINT NOT NULL DEFAULT 0,
      PRIMARY KEY (username, cutscene)
    )
  `);
};

const insertDefaultMount = async () => {
  log.info("Inserting default mount...");
  const checkSql = `SELECT COUNT(*) as count FROM mounts WHERE name = 'unicorn'`;
  const result = await query(checkSql) as Array<{ count: number }>;

  if (result[0]?.count === 0) {
    const sql = `INSERT INTO mounts (name, description, particles, icon) VALUES ('unicorn', 'A sturdy unicorn for traveling.', NULL, 'mount_unicorn')`;
    await query(sql);
  } else {
    log.debug("Default mount 'unicorn' already exists - skipping");
  }
};

const createCollectablesTable = async () => {
  log.info("Creating collectables table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS collectables (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      type VARCHAR(255) NOT NULL,
      item VARCHAR(255) NOT NULL,
      username VARCHAR(255) NOT NULL
    )
  `;
  await query(sql);
}

const createLearnedSpellsTable = async () => {
  log.info("Creating learned_spells table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS learned_spells (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      spell VARCHAR(255) NOT NULL,
      username VARCHAR(255) NOT NULL
    )
  `;
  await query(sql);
}

const createEquipmentTable = async () => {
  log.info("Creating equipment table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS equipment (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      username VARCHAR(255) NOT NULL UNIQUE,
      head VARCHAR(255) DEFAULT 'player_head_default',
      body VARCHAR(255) DEFAULT 'player_body_default',
      helmet VARCHAR(255) DEFAULT NULL,
      necklace VARCHAR(255) DEFAULT NULL,
      shoulderguards VARCHAR(255) DEFAULT NULL,
      cape VARCHAR(255) DEFAULT NULL,
      chestplate VARCHAR(255) DEFAULT NULL,
      wristguards VARCHAR(255) DEFAULT NULL,
      gloves VARCHAR(255) DEFAULT NULL,
      belt VARCHAR(255) DEFAULT NULL,
      pants VARCHAR(255) DEFAULT NULL,
      boots VARCHAR(255) DEFAULT NULL,
      ring_1 VARCHAR(255) DEFAULT NULL,
      ring_2 VARCHAR(255) DEFAULT NULL,
      trinket_1 VARCHAR(255) DEFAULT NULL,
      trinket_2 VARCHAR(255) DEFAULT NULL,
      weapon VARCHAR(255) DEFAULT NULL,
      off_hand_weapon VARCHAR(255) DEFAULT NULL
    )
  `;
  await query(sql);
};

const createBagsTable = async () => {
  log.info("Creating bags table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS bags (
      id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
      username VARCHAR(255) NOT NULL UNIQUE,
      slot_1 VARCHAR(255) DEFAULT NULL,
      slot_2 VARCHAR(255) DEFAULT NULL,
      slot_3 VARCHAR(255) DEFAULT NULL,
      slot_4 VARCHAR(255) DEFAULT NULL
    )
  `;
  await query(sql);
};

const createLootTablesTable = async () => {
  log.info("Creating loot_tables table...");
  await query(`CREATE TABLE IF NOT EXISTS loot_tables (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    name VARCHAR(255) NOT NULL UNIQUE,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    gear_min INT NOT NULL DEFAULT 0
  )`);
};

const createLootTableItemsTable = async () => {
  log.info("Creating loot_table_items table...");
  await query(`CREATE TABLE IF NOT EXISTS loot_table_items (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    loot_table_id INT NOT NULL,
    item_name VARCHAR(255) NOT NULL,
    min_quantity INT DEFAULT 1,
    max_quantity INT DEFAULT 1,
    drop_chance DECIMAL(5,2) DEFAULT 100.00,
    quality VARCHAR(50) DEFAULT 'common'
  )`);
};

const addVendorColumns = async () => {
  const columns = [
    { table: "items", name: "sell_price", type: "INT NOT NULL DEFAULT 1" },
    { table: "npcs", name: "vendor_items", type: "TEXT" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [database, col.table, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const addBuyPriceColumn = async () => {
  const exists = (await query(
    `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'items' AND COLUMN_NAME = 'buy_price'`,
    [database]
  )) as any[];
  if (exists[0] && Number(exists[0].count) > 0) return;
  await query("ALTER TABLE items ADD COLUMN buy_price INT NOT NULL DEFAULT 0");
  await query("UPDATE items SET buy_price = sell_price * 4");
};

const addConsumableColumns = async () => {
  const columns = [
    { table: "items", name: "restore_health", type: "INT NOT NULL DEFAULT 0" },
    { table: "items", name: "restore_mana", type: "INT NOT NULL DEFAULT 0" },
    { table: "items", name: "no_combat", type: "INT NOT NULL DEFAULT 0" },
    { table: "items", name: "teleports_home", type: "INT NOT NULL DEFAULT 0" },
    // How long a consumable gives its stats, and which effects replace each other.
    { table: "items", name: "effect_seconds", type: "INT NOT NULL DEFAULT 0" },
    { table: "items", name: "effect_group", type: "VARCHAR(64) DEFAULT NULL" },
    // Soulbound items cannot be traded or mailed. Added with mail.
    { table: "items", name: "soulbound", type: "INT NOT NULL DEFAULT 0" },
    // The sprite sheet an equipped item is drawn with. Nothing set is the sheet named after the item.
    { table: "items", name: "sprite_sheet", type: "VARCHAR(255) DEFAULT NULL" },
    { table: "npcs", name: "innkeeper", type: "INT NOT NULL DEFAULT 0" },
    // The title under an NPC's name.
    { table: "npcs", name: "subname", type: "VARCHAR(255) DEFAULT NULL" },
    // Sound NPCs: an audio file played to players within sound_radius pixels. Added with sound NPCs.
    // Trainers: the profession an NPC teaches and how many of its ranks. Added with professions.
    { table: "npcs", name: "trainer_profession", type: "INT NULL" },
    { table: "npcs", name: "trainer_ranks", type: "INT NULL" },
    { table: "npcs", name: "sound_npc", type: "INT NOT NULL DEFAULT 0" },
    { table: "npcs", name: "sound", type: "VARCHAR(255) DEFAULT NULL" },
    { table: "npcs", name: "sound_radius", type: "INT NOT NULL DEFAULT 0" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
      [database, col.table, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE ${col.table} ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

/** The home item every player is given, made when no item is it yet. Its name and look are the item editor's to change. */
const insertHomeItem = async () => {
  const held = (await query("SELECT COUNT(*) as count FROM items WHERE teleports_home = 1")) as any[];
  if (held[0] && Number(held[0].count) > 0) return;
  log.info("Creating the home item...");
  await query(
    `INSERT IGNORE INTO items (name, type, quality, description, icon, sell_price, teleports_home)
     VALUES ('Home Stone', 'consumable', 'uncommon', 'Returns you to your home inn.', 'home_stone', 0, 1)`
  );
};

/** Columns added to creature_templates after its first release. */
const addCreatureTemplateColumns = async () => {
  const columns = [
    { name: "sprite_type", type: "VARCHAR(20) NOT NULL DEFAULT 'none'" },
    { name: "sprite_head", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_helmet", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_shoulderguards", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_neck", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_hands", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_chest", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_feet", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_legs", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_weapon", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_off_hand_weapon", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_belt", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_cape", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "sprite_wristguards", type: "VARCHAR(255) DEFAULT NULL" },
    { name: "can_move", type: "TINYINT(1) NOT NULL DEFAULT 1" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'creature_templates' AND COLUMN_NAME = ?`,
      [database, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE creature_templates ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

/** Patrol pause settings. Added with continuous patrols; paths made before walk continuously. */
const addPatrolPathColumns = async () => {
  const columns = [
    { name: "pause_mode", type: "VARCHAR(20) NOT NULL DEFAULT 'continuous'" },
    { name: "pause_ms", type: "INT NOT NULL DEFAULT 2000" },
    { name: "end_pause_ms", type: "INT NOT NULL DEFAULT 0" },
  ];
  for (const col of columns) {
    const exists = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'creature_patrol_paths' AND COLUMN_NAME = ?`,
      [database, col.name]
    )) as any[];
    if (!exists[0] || Number(exists[0].count) === 0) {
      await query(`ALTER TABLE creature_patrol_paths ADD COLUMN ${col.name} ${col.type}`);
    }
  }
};

const createCreatureTables = async () => {
  log.info("Creating creature tables...");
  await query(`CREATE TABLE IF NOT EXISTS creature_templates (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    name VARCHAR(255) NOT NULL,
    subname VARCHAR(255) DEFAULT NULL,
    level_min INT NOT NULL DEFAULT 1,
    level_max INT NOT NULL DEFAULT 1,
    \`rank\` VARCHAR(20) NOT NULL DEFAULT 'normal',
    creature_type VARCHAR(50) NOT NULL DEFAULT 'beast',
    stance VARCHAR(20) NOT NULL DEFAULT 'aggressive',
    health_base INT NOT NULL DEFAULT 50,
    health_per_level INT NOT NULL DEFAULT 10,
    armor INT NOT NULL DEFAULT 0,
    resist_json TEXT DEFAULT NULL,
    damage_min INT NOT NULL DEFAULT 1,
    damage_max INT NOT NULL DEFAULT 3,
    attack_speed_ms INT NOT NULL DEFAULT 2000,
    ranged TINYINT(1) NOT NULL DEFAULT 0,
    move_speed_walk DECIMAL(6,2) NOT NULL DEFAULT 2.50,
    move_speed_run DECIMAL(6,2) NOT NULL DEFAULT 7.00,
    can_move TINYINT(1) NOT NULL DEFAULT 1,
    aggro_radius_override DECIMAL(6,2) DEFAULT NULL,
    assist_radius DECIMAL(6,2) NOT NULL DEFAULT 10.00,
    call_for_help_radius DECIMAL(6,2) NOT NULL DEFAULT 15.00,
    flee_at_hp_pct INT NOT NULL DEFAULT 0,
    flee_duration_ms INT NOT NULL DEFAULT 4000,
    leash_override DECIMAL(6,2) DEFAULT NULL,
    regen_ooc TINYINT(1) NOT NULL DEFAULT 1,
    xp_mult DECIMAL(6,2) NOT NULL DEFAULT 1.00,
    loot_table_id INT DEFAULT NULL,
    heroic_loot_table_id INT DEFAULT NULL,
    mythic_loot_table_id INT DEFAULT NULL,
    gold_min INT NOT NULL DEFAULT 0,
    gold_max INT NOT NULL DEFAULT 0,
    sprite_type VARCHAR(20) NOT NULL DEFAULT 'none',
    sprite VARCHAR(255) DEFAULT NULL,
    sprite_head VARCHAR(255) DEFAULT NULL,
    scale DECIMAL(5,2) NOT NULL DEFAULT 1.00,
    flags INT NOT NULL DEFAULT 0,
    created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_abilities (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    template_id INT NOT NULL,
    spell_id INT NOT NULL,
    \`trigger\` VARCHAR(30) NOT NULL DEFAULT 'combat_timer',
    trigger_value DECIMAL(10,2) NOT NULL DEFAULT 0,
    initial_cd_min_ms INT NOT NULL DEFAULT 0,
    initial_cd_max_ms INT NOT NULL DEFAULT 0,
    cooldown_min_ms INT NOT NULL DEFAULT 10000,
    cooldown_max_ms INT NOT NULL DEFAULT 10000,
    chance_pct INT NOT NULL DEFAULT 100,
    target_mode VARCHAR(30) NOT NULL DEFAULT 'current',
    max_range DECIMAL(6,2) NOT NULL DEFAULT 30.00,
    interruptible TINYINT(1) NOT NULL DEFAULT 1,
    priority INT NOT NULL DEFAULT 0,
    damage_pct DECIMAL(7,2) NOT NULL DEFAULT 100,
    min_mode VARCHAR(8) DEFAULT 'normal',
    area_shape VARCHAR(20) NOT NULL DEFAULT '',
    area_size DECIMAL(6,2) NOT NULL DEFAULT 0,
    area_width DECIMAL(6,2) NOT NULL DEFAULT 0,
    area_count INT NOT NULL DEFAULT 1,
    area_follows TINYINT(1) NOT NULL DEFAULT 0,
    area_health_pct DECIMAL(6,2) NOT NULL DEFAULT 0,
    area_lasts_ms INT NOT NULL DEFAULT 0,
    area_tick_ms INT NOT NULL DEFAULT 1000,
    area_tick_pct DECIMAL(6,2) NOT NULL DEFAULT 0,
    warning VARCHAR(160) NOT NULL DEFAULT '',
    health_from DECIMAL(5,2) NOT NULL DEFAULT 100,
    health_to DECIMAL(5,2) NOT NULL DEFAULT 0,
    summon_template_id INT NULL,
    summon_count INT NOT NULL DEFAULT 0,
    summon_health_pct DECIMAL(7,2) NOT NULL DEFAULT 100,
    rage_pct DECIMAL(7,2) NOT NULL DEFAULT 100,
    FOREIGN KEY (template_id) REFERENCES creature_templates(id) ON DELETE CASCADE
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_patrol_paths (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    map VARCHAR(255) NOT NULL,
    \`loop\` TINYINT(1) NOT NULL DEFAULT 1,
    pause_mode VARCHAR(20) NOT NULL DEFAULT 'continuous',
    pause_ms INT NOT NULL DEFAULT 2000,
    end_pause_ms INT NOT NULL DEFAULT 0,
    points_json TEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_link_groups (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    name VARCHAR(255) NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_spawn_pools (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    max_active INT NOT NULL DEFAULT 1,
    rare_chance_pct DECIMAL(5,2) NOT NULL DEFAULT 0,
    rare_template_id INT DEFAULT NULL,
    spacing DECIMAL(6,2) NOT NULL DEFAULT 3
  )`);
  await query(`CREATE TABLE IF NOT EXISTS achievements (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(100) NOT NULL,
    description VARCHAR(500) NOT NULL DEFAULT '',
    icon VARCHAR(255) NULL,
    type VARCHAR(32) NOT NULL,
    target VARCHAR(255) NULL,
    count INT NOT NULL DEFAULT 1,
    reward_item VARCHAR(255) NULL,
    reward_quantity INT NOT NULL DEFAULT 1,
    reward_mount VARCHAR(255) NULL,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    UNIQUE KEY uq_achievements_name (name)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS player_achievements (
    username VARCHAR(191) NOT NULL,
    achievement_id INT NOT NULL,
    progress INT NOT NULL DEFAULT 0,
    completed_at VARCHAR(32) NULL,
    PRIMARY KEY (username, achievement_id),
    INDEX idx_player_achievements_achievement (achievement_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS gathering_areas (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    map VARCHAR(191) NOT NULL,
    x INT NOT NULL,
    y INT NOT NULL,
    radius INT NOT NULL DEFAULT 128,
    size INT NOT NULL DEFAULT 32,
    item VARCHAR(255) NOT NULL,
    quantity_min INT NOT NULL DEFAULT 1,
    quantity_max INT NOT NULL DEFAULT 1,
    max_nodes INT NOT NULL DEFAULT 5,
    respawn_min_s INT NOT NULL DEFAULT 60,
    respawn_max_s INT NOT NULL DEFAULT 120,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    profession_id INT NULL,
    required_skill INT NOT NULL DEFAULT 0,
    colors TEXT NULL,
    rule_id INT NULL,
    stays TINYINT(1) NOT NULL DEFAULT 0,
    INDEX idx_gathering_areas_map (map)
  )`);
  await makeActivityTables(query, "mysql");
  await query(`CREATE TABLE IF NOT EXISTS tile_footprints (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    style VARCHAR(16) NOT NULL,
    color VARCHAR(7) NOT NULL,
    opacity FLOAT NOT NULL,
    fade_s INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_waves (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    style VARCHAR(16) NOT NULL,
    strength INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_snow (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_snow_options (
    option_key VARCHAR(64) NOT NULL PRIMARY KEY,
    value TEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS tile_reflect (
    tileset VARCHAR(64) NOT NULL,
    tile_id INT NOT NULL,
    PRIMARY KEY (tileset, tile_id)
  )`);
  await query(`CREATE TABLE IF NOT EXISTS creature_spawns (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY UNIQUE,
    template_id INT NOT NULL,
    map VARCHAR(255) NOT NULL,
    x INT NOT NULL,
    y INT NOT NULL,
    direction VARCHAR(10) NOT NULL DEFAULT 'down',
    layer_policy VARCHAR(20) NOT NULL DEFAULT 'per_layer',
    respawn_min_s INT NOT NULL DEFAULT 300,
    respawn_max_s INT NOT NULL DEFAULT 300,
    wander_radius DECIMAL(6,2) NOT NULL DEFAULT 0,
    movement_type VARCHAR(20) NOT NULL DEFAULT 'idle',
    patrol_path_id INT DEFAULT NULL,
    link_group_id INT DEFAULT NULL,
    pool_id INT DEFAULT NULL,
    FOREIGN KEY (template_id) REFERENCES creature_templates(id) ON DELETE CASCADE
  )`);
};

const insertDemoQuests = async () => {
  log.info("Inserting demo quests...");
  const existing = (await query(`SELECT COUNT(*) as count FROM quests`)) as Array<{ count: number }>;
  if ((existing[0]?.count ?? 0) > 0) {
    log.debug("Quests already exist - skipping demo seed");
    return;
  }
  const first = (await query(
    `INSERT INTO quests (name, zone, offer_text, description, progress_text, completion_text, required_level, quest_level, xp_reward, copper_reward, repeatable, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, 1, 1, 50, 100, 'none', 0)`,
    [
      "Rats in the Cellar",
      "overworld",
      "The cellar is overrun with rats. Please, deal with them!",
      "Slay rats, gather their tails, and speak with the innkeeper.",
      "You still have work to do. Check your objectives.",
      "Thank you! The cellar is safe once more.",
    ]
  )) as any;
  const quest1Id = Number(first?.insertId ?? first?.lastInsertRowid ?? 1) || 1;
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 0, 'kill', ?, 3, ?)`, [quest1Id, "1", "Rats slain"]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 1, 'collect', ?, 2, ?)`, [quest1Id, "Rat Tail", "Rat tails collected"]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 2, 'talk', ?, 1, ?)`, [quest1Id, "1", "Speak with the innkeeper"]);
  await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count, description) VALUES (?, 3, 'explore', ?, 1, ?)`, [quest1Id, "overworld", "Explore the overworld"]);
  await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, ?, 1, 0, 0)`, [quest1Id, "Bread"]);
  const second = (await query(
    `INSERT INTO quests (name, zone, offer_text, description, progress_text, completion_text, required_level, quest_level, xp_reward, copper_reward, repeatable, next_quest_id, sort_order)
     VALUES (?, ?, ?, ?, ?, ?, 1, 2, 100, 200, 'none', NULL, 1)`,
    [
      "The Cellar Aftermath",
      "overworld",
      "Now that the rats are gone, take this bread to the traveler.",
      "A chained follow-up to the first quest.",
      "You have not finished helping yet.",
      "You have done well, traveler.",
    ]
  )) as any;
  const quest2Id = Number(second?.insertId ?? second?.lastInsertRowid ?? 2) || 2;
  if (quest2Id !== quest1Id) {
    await query(`INSERT INTO quest_prerequisites (quest_id, required_quest_id) VALUES (?, ?)`, [quest2Id, quest1Id]);
    await query(`UPDATE quests SET next_quest_id = ? WHERE id = ?`, [quest2Id, quest1Id]);
    await query(`INSERT INTO quest_objectives (quest_id, sort_order, type, target, required_count) VALUES (?, 0, 'talk', ?, 1)`, [quest2Id, "1"]);
    await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, ?, 1, 1, 0)`, [quest2Id, "Bread"]);
    await query(`INSERT INTO quest_rewards (quest_id, item_name, quantity, is_choice, sort_order) VALUES (?, ?, 1, 1, 1)`, [quest2Id, "Apple"]);
  }
};

const createWhitelistTable = async () => {
  log.info("Creating whitelist table...");
  const sql = `
    CREATE TABLE IF NOT EXISTS whitelist (
      realm VARCHAR(255) NOT NULL,
      username VARCHAR(255) NOT NULL,
      UNIQUE KEY unique_realm_username (realm, username)
    )
  `;
  await query(sql);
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



    ,{ name: "idx_loot_tables_name", sql: "CREATE INDEX idx_loot_tables_name ON loot_tables(name)" }
    ,{ name: "idx_creature_spawns_map", sql: "CREATE INDEX idx_creature_spawns_map ON creature_spawns(map)" }
    ,{ name: "idx_creature_abilities_template", sql: "CREATE INDEX idx_creature_abilities_template ON creature_abilities(template_id)" }
  ];

  for (const index of indexes) {
    try {

      const checkIndexSql = `
        SELECT COUNT(*) as count
        FROM INFORMATION_SCHEMA.STATISTICS
        WHERE table_schema = DATABASE()
        AND index_name = '${index.name}'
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

const dropLegacyQuestTables = async () => {
  let dropQuests = false;
  try {
    const questCols = (await query(
      `SELECT COLUMN_NAME as name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'quests'`,
      [database]
    )) as any[];
    const names = new Set((questCols || []).map((c: any) => String(c.name ?? c.COLUMN_NAME ?? "")));
    dropQuests = names.has("reward") || names.has("xp_gain") || names.has("required_quest");
  } catch (error) {
    log.warn(`Quest schema migration check failed: ${error}`);
  }
  try {
    const logCols = (await query(
      `SELECT COLUMN_NAME as name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'quest_log'`,
      [database]
    )) as any[];
    const names = new Set((logCols || []).map((c: any) => String(c.name ?? c.COLUMN_NAME ?? "")));
    if (names.has("completed_quests") || names.has("incomplete_quests") || dropQuests) {
      log.info("Dropping legacy quest tables...");
      await query(`DROP TABLE IF EXISTS quest_kill_progress`);
      await query(`DROP TABLE IF EXISTS quest_kill_objectives`);
      await query(`DROP TABLE IF EXISTS quest_objective_progress`);
      await query(`DROP TABLE IF EXISTS quest_rewards`);
      await query(`DROP TABLE IF EXISTS quest_objectives`);
      await query(`DROP TABLE IF EXISTS quest_prerequisites`);
      await query(`DROP TABLE IF EXISTS npc_quests`);
      await query(`DROP TABLE IF EXISTS quest_log`);
      if (dropQuests) {
        await query(`DROP TABLE IF EXISTS quests`);
      }
    }
  } catch (error) {
    log.warn(`Quest log migration check failed: ${error}`);
  }
  try {
    const npcCols = (await query(
      `SELECT COLUMN_NAME as name FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'npcs' AND COLUMN_NAME = 'quest'`,
      [database]
    )) as any[];
    if (npcCols && npcCols.length > 0) {
      await query(`ALTER TABLE npcs DROP COLUMN quest`);
      log.info("Dropped legacy npcs.quest column");
    }
  } catch (error) {
    log.warn(`npcs.quest drop failed (may not exist): ${error}`);
  }
  try {
    await query(`DROP TABLE IF EXISTS quest_kill_progress`);
    await query(`DROP TABLE IF EXISTS quest_kill_objectives`);
  } catch (error) {
    log.warn(`Legacy quest kill table drop failed: ${error}`);
  }
  try {
    await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.quest_editor')`);
    await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.spell_editor')`);
    await query(`INSERT IGNORE INTO permission_types (name) VALUES ('tools.weather_editor')`);
  } catch {
    // Ignore.
  }
};

const CHARACTER_KEY_SPECS: Record<string, { unique?: string[]; nameKey?: string[]; twins?: string[] }> = {
  inventory: {},
  stats: { unique: [] },
  clientconfig: { unique: [] },
  quest_log: { unique: ["quest_id"], nameKey: ["quest_id"] },
  quest_objective_progress: { unique: ["quest_id", "objective_id"], nameKey: ["quest_id", "objective_id"] },
  friendslist: { unique: [], twins: ["friend_id"], nameKey: [] },
  ignores: { unique: ["ignored_id"], twins: ["ignored_id"], nameKey: ["ignored"] },
  player_home: { unique: [], nameKey: [] },
  currency: { unique: [], nameKey: [] },
  guild_members: { unique: [], nameKey: [] },
  cutscene_views: { unique: ["cutscene"], nameKey: ["cutscene"] },
  collectables: {},
  learned_spells: {},
  equipment: { unique: [] },
  bags: { unique: [] },
  player_achievements: { unique: ["achievement_id"], nameKey: ["achievement_id"] },
  parties: { twins: ["leader_id"] },
  mail: { twins: ["sender_id", "recipient_id"] },
  trade_log: { twins: ["player_a_id", "player_b_id"] },
  reports: { twins: ["reporter_id", "target_id", "target_account_id"] },
};

const columnInfo = async (table: string, column: string): Promise<{ type: string; nullable: boolean } | null> => {
  const rows = (await query(
    `SELECT COLUMN_TYPE AS type, IS_NULLABLE AS nullable FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?`,
    [table, column]
  )) as any[];
  return rows[0] ? { type: String(rows[0].type), nullable: String(rows[0].nullable) === "YES" } : null;
};

const indexExists = async (table: string, name: string): Promise<boolean> => {
  const rows = (await query(
    `SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?`,
    [table, name]
  )) as any[];
  return Number(rows[0]?.count) > 0;
};

const foreignKeyExists = async (table: string, name: string): Promise<boolean> => {
  const rows = (await query(
    `SELECT COUNT(*) AS count FROM INFORMATION_SCHEMA.TABLE_CONSTRAINTS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND CONSTRAINT_NAME = ? AND CONSTRAINT_TYPE = 'FOREIGN KEY'`,
    [table, name]
  )) as any[];
  return Number(rows[0]?.count) > 0;
};

const addColumnIfMissing = async (table: string, column: string, definition: string) => {
  if (!(await columnInfo(table, column))) await query(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
};

const addIndexIfMissing = async (table: string, name: string, sql: string) => {
  if (!(await indexExists(table, name))) await query(sql);
};

/** Dungeons and raids: what the editor defines, and each character's entry window and the portal it came through. Needs characters, so addCharacterKeys runs it. */
const createDungeonTables = async () => {
  log.info("Creating dungeons and dungeon_characters tables...");
  await query(`CREATE TABLE IF NOT EXISTS dungeons (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(48) NOT NULL UNIQUE,
    map VARCHAR(255) NOT NULL UNIQUE,
    type VARCHAR(8) NOT NULL,
    sizes VARCHAR(16) NOT NULL,
    multipliers TEXT NOT NULL,
    entrance_x INT NOT NULL,
    entrance_y INT NOT NULL,
    enabled TINYINT NOT NULL DEFAULT 1,
    portal_color VARCHAR(7) NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS dungeon_characters (
    character_id BIGINT NOT NULL PRIMARY KEY,
    window_start BIGINT NOT NULL DEFAULT 0,
    used INT NOT NULL DEFAULT 0,
    portal_map VARCHAR(255) NULL,
    portal_x INT NULL,
    portal_y INT NULL,
    CONSTRAINT fk_dungeon_characters_character FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
  )`);
  await addColumnIfMissing("dungeons", "portal_color", "VARCHAR(7) NULL");
  await addColumnIfMissing("dungeons", "modes", "TEXT NULL");
  await query(`CREATE TABLE IF NOT EXISTS dungeon_gear (
    character_id BIGINT NOT NULL,
    template_id INT NOT NULL,
    mode VARCHAR(8) NOT NULL,
    period BIGINT NOT NULL,
    PRIMARY KEY (character_id, template_id, mode),
    CONSTRAINT fk_dungeon_gear_character FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
  )`);
  await query(`CREATE TABLE IF NOT EXISTS battlegrounds (
    id INT NOT NULL AUTO_INCREMENT PRIMARY KEY,
    name VARCHAR(48) NOT NULL UNIQUE,
    map VARCHAR(255) NOT NULL,
    enabled INT NOT NULL DEFAULT 1,
    config MEDIUMTEXT NOT NULL
  )`);
  await query(`CREATE TABLE IF NOT EXISTS battleground_characters (
    character_id BIGINT NOT NULL PRIMARY KEY,
    wins INT NOT NULL DEFAULT 0,
    losses INT NOT NULL DEFAULT 0,
    kills INT NOT NULL DEFAULT 0,
    deaths INT NOT NULL DEFAULT 0,
    locked_until BIGINT NOT NULL DEFAULT 0,
    FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE
  )`);
  await addColumnIfMissing("parties", "raid", "TINYINT NOT NULL DEFAULT 0");
  for (const table of ["parties", "dungeon_characters"]) await addColumnIfMissing(table, "dungeon_choice", "VARCHAR(80) NULL");
  await addColumnIfMissing("creature_spawn_pools", "spacing", "DECIMAL(6,2) NOT NULL DEFAULT 3");
};

const createGameSettingsTable = async () => {
  log.info("Creating game_settings table...");
  await query(`CREATE TABLE IF NOT EXISTS game_settings (
    setting_key VARCHAR(64) NOT NULL PRIMARY KEY,
    value TEXT NOT NULL,
    updated_by VARCHAR(255) NULL,
    updated_at BIGINT NOT NULL
  )`);
};

const addCharacterKeys = async () => {
  log.info("Adding characters table and character_id keys...");
  // accounts.id is INT here, and a foreign key must match its column's type.
  await query(`
    CREATE TABLE IF NOT EXISTS characters (
      id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
      account_id INT NOT NULL,
      name VARCHAR(255) NOT NULL,
      name_key VARCHAR(191) NOT NULL,
      class_id INT DEFAULT NULL,
      map VARCHAR(255) DEFAULT 'overworld' NOT NULL,
      position VARCHAR(255) DEFAULT '0,0' NOT NULL,
      direction VARCHAR(10) DEFAULT 'down' NOT NULL,
      is_dead TINYINT DEFAULT 0 NOT NULL,
      corpse_map VARCHAR(64) DEFAULT NULL,
      corpse_x INT DEFAULT NULL,
      corpse_y INT DEFAULT NULL,
      stealth INT DEFAULT 0 NOT NULL,
      noclip INT DEFAULT 0 NOT NULL,
      party_id INT DEFAULT NULL,
      guild_id INT DEFAULT NULL,
      created_at BIGINT NOT NULL,
      deleted_at BIGINT DEFAULT NULL,
      UNIQUE KEY uk_characters_name_key (name_key),
      INDEX idx_characters_account (account_id),
      CONSTRAINT fk_characters_account FOREIGN KEY (account_id) REFERENCES accounts(id) ON DELETE CASCADE
    )
  `);
  // Existing account names are kept whole (guest names are 30 characters): a table made narrower is widened. The 3-15 rule is for names players pick later.
  for (const [column, width] of [["name", 255], ["name_key", 191]] as const) {
    const info = await columnInfo("characters", column);
    const now = /varchar\((\d+)\)/i.exec(info?.type || "");
    if (now && Number(now[1]) < width) await query(`ALTER TABLE characters MODIFY ${column} VARCHAR(${width}) NOT NULL`);
  }
  await addIndexIfMissing("characters", "idx_characters_account", "CREATE INDEX idx_characters_account ON characters (account_id)");

  await addColumnIfMissing("accounts", "active_character_id", "BIGINT NULL DEFAULT NULL");
  if (!(await foreignKeyExists("accounts", "fk_accounts_active_character"))) {
    await query(`ALTER TABLE accounts ADD CONSTRAINT fk_accounts_active_character FOREIGN KEY (active_character_id) REFERENCES characters(id) ON DELETE SET NULL`);
  }

  for (const table of CHARACTER_TABLES) {
    const spec = CHARACTER_KEY_SPECS[table] || {};
    await addColumnIfMissing(table, "character_id", "BIGINT NULL DEFAULT NULL");
    for (const twin of spec.twins || []) await addColumnIfMissing(table, twin, "BIGINT NULL DEFAULT NULL");

    // The account name: a primary key on it (with the columns in spec.nameKey) becomes a unique key, then the column may be NULL.
    const name = await columnInfo(table, "username");
    if (name) {
      if (spec.nameKey && (await indexExists(table, "PRIMARY"))) {
        const columns = ["username", ...spec.nameKey].join(", ");
        await query(`ALTER TABLE ${table} DROP PRIMARY KEY, ADD UNIQUE KEY uk_${table}_username (${columns})`);
      }
      if (!name.nullable) await query(`ALTER TABLE ${table} MODIFY COLUMN username ${name.type} NULL DEFAULT NULL`);
    }

    await addIndexIfMissing(table, `idx_${table}_character`, `CREATE INDEX idx_${table}_character ON ${table} (character_id)`);
    if (spec.unique) {
      await addIndexIfMissing(table, `uk_${table}_character`, `CREATE UNIQUE INDEX uk_${table}_character ON ${table} (${["character_id", ...spec.unique].join(", ")})`);
    }
    if (!(await foreignKeyExists(table, `fk_${table}_character`))) {
      await query(`ALTER TABLE ${table} ADD CONSTRAINT fk_${table}_character FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE`);
    }
  }

  await addColumnIfMissing("guilds", "leader_id", "BIGINT NULL DEFAULT NULL");
  await addIndexIfMissing("guilds", "idx_guilds_leader_id", "CREATE INDEX idx_guilds_leader_id ON guilds (leader_id)");
  await addIndexIfMissing("mail", "idx_mail_recipient_id", "CREATE INDEX idx_mail_recipient_id ON mail (recipient_id)");
  await addIndexIfMissing("parties", "idx_parties_leader_id", "CREATE INDEX idx_parties_leader_id ON parties (leader_id)");
  await createDungeonTables();
  await createGameSettingsTable();
};

const setupDatabase = async () => {
  await createDatabase();
  await useDatabase();
  // (before a column of the new name is added beside the old one)
  await renameStaminaToMana(false);
  await createAccountsTable();
  await addDeathColumns();
  await addSubscriptionColumns();
  await createSubscriptionTables();
  await createInventoryTable();
  await createItemsTable();
  await createStatsTable();
  await createClientConfig();
  await createSpellsTable();
  await widenSpellCastTime();
  await insertDefaultSpell();
  await createPermissionsTable();
  await createPermissionTypesTable();
  await createNpcTable();
  await addNpcQuestGiverColumn();
  await addNpcGossipColumn();
  await addNpcWornSpriteColumns();
  await createParticleTable();
  await createWeatherTable();
  await createDefaultWeather();
  await fillDefaultWeatherSounds();
  // Character classes (systems/classes.ts), and accounts.class_id on a database made before it
  await query(CLASSES_TABLE.mysql);
  await query(SUBCLASSES_TABLE.mysql);
  await query(SUBCLASS_HOTBARS_TABLE.mysql);
  await query(CHARACTER_TALENTS_TABLE.mysql);
  await addClassColumn();
  await createWorldTable();
  await createWorld('overworld', 'rainy');
  await dropLegacyQuestTables();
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
  await createWhitelistTable();
  await createCollectablesTable();
  await createLearnedSpellsTable();
  await createEquipmentTable();
  await createBagsTable();
  await createLootTablesTable();
  await createLootTableItemsTable();
  await createCreatureTables();
  await addCreatureTemplateColumns();
  await addPatrolPathColumns();
  await addVendorColumns();
  await addConsumableColumns();
  await addBuyPriceColumn();
  await createPlayerHomeTable();
  await insertHomeItem();
  await insertDemoQuests();
  await createIndexes();
  await addCharacterKeys();
};

try {
  log.info("Setting up database...");
  // An ALTER TABLE on a large table (bags) rebuilds it, which can take minutes.
  setQueryTimeout(15 * 60 * 1000);
  await setupDatabase();
  log.success("Database setup complete!");
  process.exit(0);
} catch (error) {
  log.error(`Error setting up database: ${error}`);
  process.exit(1);
}
