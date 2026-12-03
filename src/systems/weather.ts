import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import assetCache from "../services/assetCache";
import { parseSounds, soundsText } from "./weathersounds";

// The weathers a WHERE on a name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: string, b: string) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

/** The weathers held: every row of the table, read at startup and kept in step by each write of it. */
async function held(): Promise<WeatherData[]> {
  return ((await assetCache.get("weather")) || []) as WeatherData[];
}

/**
 * Whether the table has the clouds column (how much of the sky is cloud, 0 to 100, or NULL to have the client guess it from
 * the weather's look), added at start by ensureCloudsColumn. Without it, a weather's clouds are neither written nor kept.
 */
let cloudsColumn = false;

/** The clouds a weather is written with: a number from 0 to 100, or null for none (the client guesses). */
const cloudsOf = (weather: WeatherData): number | null => {
  const clouds = weather.clouds == null ? NaN : Number(weather.clouds);
  return Number.isFinite(clouds) ? Math.min(100, Math.max(0, clouds)) : null;
};

/** Adds the clouds column to the weather table when it is missing. Whether it is there now; never throws. */
export async function ensureCloudsColumn(): Promise<boolean> {
  const lite = (process.env.DATABASE_ENGINE || "mysql") === "sqlite";
  const has = async () => {
    if (lite) {
      const rows = (await query(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'weather'`)) as any[];
      return /\bclouds\b/.test(String(rows?.[0]?.sql || ""));
    }
    const rows = (await query(
      `SELECT COUNT(*) as count FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'weather' AND COLUMN_NAME = 'clouds'`
    )) as any[];
    return Number(rows?.[0]?.count) > 0;
  };
  try {
    if (!(await has())) {
      try {
        await query(`ALTER TABLE weather ADD COLUMN clouds FLOAT DEFAULT NULL`);
      } catch (error) {
        // another realm starting at the same moment may have added it first
        if (!(await has())) throw error;
      }
    }
    cloudsColumn = true;
  } catch (error) {
    log.warn(`[Weather] The clouds column could not be added to the weather table, so a weather's clouds are not saved: ${error}`);
    cloudsColumn = false;
  }
  return cloudsColumn;
}

/** A weather as its row keeps it: the columns a statement here writes. */
const rowOf = (weather: WeatherData): WeatherData => ({
  name: weather.name, temperature: weather.temperature, humidity: weather.humidity, wind_speed: weather.wind_speed,
  wind_direction: weather.wind_direction, precipitation: weather.precipitation, ambience: weather.ambience,
  ...(cloudsColumn ? { clouds: cloudsOf(weather) } : {}),
  sounds: parseSounds(weather.sounds ?? null),
});

async function write(sql: string, values: any[], change: (list: WeatherData[]) => WeatherData[]): Promise<any> {
  let response;
  try {
    response = await query(sql, values);
  } catch (error) {
    try {
      await hold((await weather.list()) as WeatherData[]);
    } catch (again) {
      log.error(`Could not read the weather again after a write that failed: ${again}`);
    }
    throw error;
  }
  await hold(change(await held()));
  return response;
}

/** Puts `next` into the list held, in place. */
async function hold(next: WeatherData[]): Promise<void> {
  const list = await held();
  list.splice(0, list.length, ...next);
  await assetCache.set("weather", list);
}

const weather = {
  async add(weather: WeatherData) {
    if (!weather?.name) return;
    if (cloudsColumn) {
      return await write(
        "INSERT INTO weather (name, temperature, humidity, wind_speed, wind_direction, precipitation, ambience, clouds, sounds) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
        [weather.name, weather.temperature, weather.humidity, weather.wind_speed, weather.wind_direction, weather.precipitation, weather.ambience, cloudsOf(weather), soundsText(weather.sounds)],
        (list) => [...list, rowOf(weather)]
      );
    }
    return await write(
      "INSERT INTO weather (name, temperature, humidity, wind_speed, wind_direction, precipitation, ambience, sounds) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      [weather.name, weather.temperature, weather.humidity, weather.wind_speed, weather.wind_direction, weather.precipitation, weather.ambience, soundsText(weather.sounds)],
      (list) => [...list, rowOf(weather)]
    );
  },
  async remove(weather: WeatherData) {
    if (!weather?.name) return;
    return await write("DELETE FROM weather WHERE name = ?", [weather.name], (list) => list.filter((w) => !sameName(w.name, weather.name)));
  },
  async find(weather: WeatherData) {
    if (!weather?.name) return;
    const weathers = await assetCache.get("weather") as WeatherData[];
    return weathers.find((w) => w.name === weather.name);
  },
  async update(weather: WeatherData) {
    if (!weather?.name) return;
    if (cloudsColumn) {
      return await write(
        "UPDATE weather SET temperature = ?, humidity = ?, wind_speed = ?, wind_direction = ?, precipitation = ?, ambience = ?, clouds = ?, sounds = ? WHERE name = ?",
        [weather.temperature, weather.humidity, weather.wind_speed, weather.wind_direction, weather.precipitation, weather.ambience, cloudsOf(weather), soundsText(weather.sounds), weather.name],
        (list) => list.map((w) => (sameName(w.name, weather.name) ? { ...rowOf(weather), name: w.name } : w))
      );
    }
    return await write(
      "UPDATE weather SET temperature = ?, humidity = ?, wind_speed = ?, wind_direction = ?, precipitation = ?, ambience = ?, sounds = ? WHERE name = ?",
      [weather.temperature, weather.humidity, weather.wind_speed, weather.wind_direction, weather.precipitation, weather.ambience, soundsText(weather.sounds), weather.name],
      // The statement changes the rows of that name, but for the name itself, and adds none.
      (list) => list.map((w) => (sameName(w.name, weather.name) ? { ...rowOf(weather), name: w.name } : w))
    );
  },
  /** Every row, its sounds read from the column's text. */
  async list() {
    const rows = await query("SELECT * FROM weather");
    return Array.isArray(rows) ? rows.map((row: any) => ({ ...row, sounds: parseSounds(row?.sounds ?? null) })) : rows;
  },
  async random() {
    const weathers = await assetCache.get("weather") as WeatherData[];
    if (!weathers?.length) return null;
    return weathers[Math.floor(Math.random() * weathers.length)];
  }
};

export default weather;
