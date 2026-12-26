export const CLASSES_TABLE = {
  mysql: `CREATE TABLE IF NOT EXISTS classes (
      id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
      name VARCHAR(45) NOT NULL UNIQUE,
      description TEXT DEFAULT NULL,
      max_health INT NOT NULL DEFAULT 100,
      max_stamina INT NOT NULL DEFAULT 100,
      stat_damage INT NOT NULL DEFAULT 0,
      stat_healing INT NOT NULL DEFAULT 0,
      stat_armor INT NOT NULL DEFAULT 0,
      stat_critical_chance INT NOT NULL DEFAULT 10,
      stat_critical_damage INT NOT NULL DEFAULT 10,
      stat_avoidance INT NOT NULL DEFAULT 0,
      spells TEXT DEFAULT NULL,
      items TEXT DEFAULT NULL,
      look TEXT DEFAULT NULL,
      look_style TEXT DEFAULT NULL,
      default_subclass INT DEFAULT NULL
    )`,
  sqlite: `CREATE TABLE IF NOT EXISTS classes (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      name TEXT NOT NULL UNIQUE,
      description TEXT DEFAULT NULL,
      max_health INTEGER NOT NULL DEFAULT 100,
      max_stamina INTEGER NOT NULL DEFAULT 100,
      stat_damage INTEGER NOT NULL DEFAULT 0,
      stat_healing INTEGER NOT NULL DEFAULT 0,
      stat_armor INTEGER NOT NULL DEFAULT 0,
      stat_critical_chance INTEGER NOT NULL DEFAULT 10,
      stat_critical_damage INTEGER NOT NULL DEFAULT 10,
      stat_avoidance INTEGER NOT NULL DEFAULT 0,
      spells TEXT DEFAULT NULL,
      items TEXT DEFAULT NULL,
      look TEXT DEFAULT NULL,
      look_style TEXT DEFAULT NULL,
      default_subclass INTEGER DEFAULT NULL
    )`,
};

export const SUBCLASSES_TABLE = {
  mysql: `CREATE TABLE IF NOT EXISTS subclasses (
      id INT AUTO_INCREMENT PRIMARY KEY UNIQUE NOT NULL,
      class_id INT NOT NULL,
      name VARCHAR(45) NOT NULL,
      role VARCHAR(45) NOT NULL DEFAULT '',
      description TEXT DEFAULT NULL,
      passive_name VARCHAR(45) NOT NULL DEFAULT '',
      passive_text TEXT DEFAULT NULL,
      passives TEXT DEFAULT NULL,
      resource TEXT DEFAULT NULL,
      spells TEXT DEFAULT NULL,
      look TEXT DEFAULT NULL,
      look_style TEXT DEFAULT NULL,
      talents TEXT DEFAULT NULL,
      UNIQUE KEY class_subclass (class_id, name)
    )`,
  sqlite: `CREATE TABLE IF NOT EXISTS subclasses (
      id INTEGER PRIMARY KEY AUTOINCREMENT UNIQUE NOT NULL,
      class_id INTEGER NOT NULL,
      name TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT '',
      description TEXT DEFAULT NULL,
      passive_name TEXT NOT NULL DEFAULT '',
      passive_text TEXT DEFAULT NULL,
      passives TEXT DEFAULT NULL,
      resource TEXT DEFAULT NULL,
      spells TEXT DEFAULT NULL,
      look TEXT DEFAULT NULL,
      look_style TEXT DEFAULT NULL,
      talents TEXT DEFAULT NULL,
      UNIQUE (class_id, name)
    )`,
};

/** The talents a character has taken of a subclass's tree. */
export const CHARACTER_TALENTS_TABLE = {
  mysql: "CREATE TABLE IF NOT EXISTS character_talents (character_id INT NOT NULL, subclass_id INT NOT NULL, picks TEXT DEFAULT NULL, PRIMARY KEY (character_id, subclass_id))",
  sqlite: "CREATE TABLE IF NOT EXISTS character_talents (character_id INTEGER NOT NULL, subclass_id INTEGER NOT NULL, picks TEXT DEFAULT NULL, PRIMARY KEY (character_id, subclass_id))",
};

/** The hotbar a character left behind with a subclass; subclass 0 is none. The one in use is clientconfig's. */
export const SUBCLASS_HOTBARS_TABLE = {
  mysql: "CREATE TABLE IF NOT EXISTS subclass_hotbars (character_id INT NOT NULL, subclass_id INT NOT NULL, hotbar_config TEXT DEFAULT NULL, PRIMARY KEY (character_id, subclass_id))",
  sqlite: "CREATE TABLE IF NOT EXISTS subclass_hotbars (character_id INTEGER NOT NULL, subclass_id INTEGER NOT NULL, hotbar_config TEXT DEFAULT NULL, PRIMARY KEY (character_id, subclass_id))",
};
