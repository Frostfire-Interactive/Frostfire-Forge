import query from "../controllers/sqldatabase";
import assetCache from "../services/assetCache";
import log from "../modules/logger";
import weather from "./weather";
import worlds from "./worlds";
import npcs from "./npcs";
import mounts from "./mounts";
import spells from "./spells";
import * as settings from "../config/settings.json";
const worldList = await worlds.list();
const world = worldList.find((w) => w.name === settings.world);

const weatherNow = performance.now();
await assetCache.add("weather", await weather.list());
const weathers = await assetCache.get("weather") as WeatherData[];
log.success(`Loaded ${weathers.length} weather(s) from the database in ${(performance.now() - weatherNow).toFixed(2)}ms`);

const resolveWeather = (weatherName: string | undefined) => {
  if (weatherName === "random") {
    return weathers.length ? weathers[Math.floor(Math.random() * weathers.length)] : 'none';
  }
  return weathers.find((w) => w.name === weatherName) || 'none';
};

const particlesNow = performance.now();

/** A comma-separated particle list with one name swapped for another (other names and their order kept). */
export function renameInList(list: string, from: string, to: string): string {
  return list.split(",").map((n) => (n.trim() === from ? to : n.trim())).filter(Boolean).join(",");
}

/** A particle's brightness: 1 when unset (rows saved before the column existed), never negative. */
function brightnessOf(v: unknown): number {
  const n = Number(v);
  return v === null || v === undefined || v === "" || !Number.isFinite(n) ? 1 : Math.max(0, n);
}

export function imageOf(v: unknown): string | null {
  const name = typeof v === "string" ? v.trim() : "";
  return name && name.length <= 255 && !/[\\/]|\.\./.test(name) && !name.includes("\0") ? name : null;
}

/** How far a particle floats up and down from its place, in pixels: 0 keeps it still. */
export const hoverOf = (v: unknown): number => Math.max(0, Number(v) || 0);
/** The seconds one float up and down takes. */
export const hoverTimeOf = (v: unknown): number => (Number(v) > 0 ? Number(v) : 4);

/** What a particle without an image is drawn as: a soft round dot (the default), a glint with four points, a whole ring, or one of
 *  the shapes with a hard edge. */
const SHAPES: ReadonlySet<string> = new Set<ParticleShape>(["round", "star", "ring", "spark", "flame", "drop", "bolt", "shard", "slash", "orb", "nova", "wisp", "leaf", "chip", "smolder", "ray", "rune", "toll"]);
export const shapeOf = (v: unknown): ParticleShape => (typeof v === "string" && SHAPES.has(v) ? (v as ParticleShape) : "round");

/** A number that is never below 0: how hard it bursts, how much the air slows it, how fast it tumbles. */
const upOf = (v: unknown): number => Math.max(0, Number(v) || 0);
const anyOf = (v: unknown): number => (Number.isFinite(Number(v)) ? Number(v) || 0 : 0);
/** How much of a shape is white hot; half of it where none is given. */
const coreOf = (v: unknown): number => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? 0.5 : shareOf(v));

/** How a particle is drawn over what is behind it: "light" (the default, and rows saved before the column existed) adds
 *  its light, "normal" lays its colour over it. */
export function blendOf(v: unknown): "light" | "normal" {
  return v === "normal" ? "normal" : "light";
}

/** The color a particle ends its life in; null when it keeps the one it has. */
export function colorOf(v: unknown): string | null {
  const color = typeof v === "string" ? v.trim() : "";
  return color && color.length <= 32 ? color : null;
}

/** Where it sits when the character it is on faces each way; null leaves it out that way. Null when it does not turn with them. */
export function directionsOf(v: unknown): ParticleDirections | null {
  let given: any = v;
  if (typeof v === "string") {
    try { given = JSON.parse(v); } catch { return null; }
  }
  if (!given || typeof given !== "object") return null;
  const px = (n: unknown) => Math.max(-FACING_REACH, Math.min(FACING_REACH, Math.round(Number(n) || 0)));
  const out: ParticleDirections = {};
  for (const way of ["up", "down", "left", "right"] as const) {
    if (given[way] === undefined) continue;
    out[way] = given[way] && typeof given[way] === "object" ? { x: px(given[way].x), y: px(given[way].y) } : null;
  }
  return Object.keys(out).length > 0 ? out : null;
}
/** The furthest from the character a particle sits, in px. */
const FACING_REACH = 1000;

/** A share, 0 to 1. */
function shareOf(v: unknown): number {
  return Math.min(1, Math.max(0, Number(v) || 0));
}

// The particles a WHERE on a name picks: MySQL compares text without regard to case, the other engines exactly.
const sameName = (a: unknown, b: unknown) =>
  (process.env.DATABASE_ENGINE || "mysql") === "mysql" ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;

/** The share of its life a particle takes to appear, 0 to 1; 0.4 where none is given, as every particle had before it could be set. */
const fadeInOf = (value: unknown): number => (value === null || value === undefined || value === "" || !Number.isFinite(Number(value)) ? 0.4 : shareOf(value));

/** A particles row as the server holds it. `row` is what the table gives, or what was just written to it. */
function fromRow(particle: any): Particle {
  const weather = resolveWeather(world?.weather);
  return {
    name: particle?.name,
    size: particle?.size,
    color: particle?.color,
    lifetime: particle?.lifetime,
    opacity: particle?.opacity,
    visible: particle?.visible === 1,
    gravity: {
      x: Number(particle?.gravity?.split(",")[0]) || 0,
      y: Number(particle?.gravity?.split(",")[1]) || 0,
    },
    localposition: {
      x: Number(particle?.localposition?.split(",")[0]) || 0,
      y: Number(particle?.localposition?.split(",")[1]) || 0,
    },
    velocity: {
      x: Number(particle?.velocity?.split(",")[0]) || 0,
      y: Number(particle?.velocity?.split(",")[1]) || 0,
    },
    interval: particle?.interval,
    amount: particle?.amount,
    staggertime: particle?.staggertime,
    spread: {
      x: Number(particle?.spread?.split(",")[0]) || 0,
      y: Number(particle?.spread?.split(",")[1]) || 0,
    },
    currentLife: null,
    initialVelocity: null,
    weather: particle?.affected_by_weather ? weather : 'none',
    affected_by_weather: particle?.affected_by_weather === 1,
    zIndex: particle?.zIndex || 0,
    glow_intensity: Number(particle?.glow_intensity) || 0,
    glow_radius: Number(particle?.glow_radius) || 0,
    static_light: particle?.static_light === 1 || particle?.static_light === true,
    brightness: brightnessOf(particle?.brightness),
    affected_by_time: particle?.affected_by_time === 1,
    time_on: particle?.time_on || null,
    time_off: particle?.time_off || null,
    image: imageOf(particle?.image),
    blend: blendOf(particle?.blend),
    color_end: colorOf(particle?.color_end),
    size_end: Math.max(0, Math.round(Number(particle?.size_end) || 0)),
    flicker: shareOf(particle?.flicker),
    ground_light: shareOf(particle?.ground_light),
    fade_in: fadeInOf(particle?.fade_in),
    directions: directionsOf(particle?.directions),
    ring: particle?.ring === 1 || particle?.ring === true,
    shape: shapeOf(particle?.shape),
    hover: hoverOf(particle?.hover),
    hover_time: hoverTimeOf(particle?.hover_time),
    burst: anyOf(particle?.burst),
    drag: upOf(particle?.drag),
    spin: upOf(particle?.spin),
    vary: shareOf(particle?.vary),
    core: coreOf(particle?.core),
    aim: shareOf(particle?.aim),
    orbit: anyOf(particle?.orbit),
    weave: upOf(particle?.weave),
    delay: upOf(particle?.delay),
  };
}

/** The columns add() and update() write, in the order their statements name them. */
const COLUMNS = [
  "size", "color", "velocity", "lifetime", "opacity", "visible", "gravity", "name", "localposition", "interval", "amount", "staggertime", "spread",
  "affected_by_weather", "zIndex", "glow_intensity", "glow_radius", "static_light", "brightness", "affected_by_time", "time_on", "time_off", "image", "blend",
  "color_end", "size_end", "flicker", "ground_light", "fade_in", "directions", "ring", "shape", "hover", "hover_time",
  "burst", "drag", "spin", "vary", "core", "aim", "orbit", "weave", "delay",
] as const;
/** The columns that keep a whole number, and those that keep any number: the rest keep text. */
const WHOLE = new Set<string>(["size", "lifetime", "visible", "interval", "amount", "affected_by_weather", "zIndex", "static_light", "affected_by_time", "size_end", "ring"]);
const FRACTION = new Set<string>(["opacity", "staggertime", "glow_intensity", "glow_radius", "brightness", "flicker", "ground_light", "fade_in", "hover", "hover_time", "burst", "drag", "spin", "vary", "core", "aim", "orbit", "weave", "delay"]);

const directionsText = (v: unknown): string | null => {
  const directions = directionsOf(v);
  return directions ? JSON.stringify(directions) : null;
};

/** What add() and update() write for a particle, in the order of COLUMNS. */
function values(particle: Particle): unknown[] {
  return [particle.size, particle.color, particle.velocity, particle.lifetime, particle.opacity, particle.visible ? 1 : 0, particle.gravity, particle.name, particle.localposition, particle.interval, particle.amount, particle.staggertime, particle.spread, particle.affected_by_weather ? 1 : 0, particle.zIndex || 0, particle.glow_intensity || 0, particle.glow_radius || 0, particle.static_light ? 1 : 0, brightnessOf(particle.brightness), particle.affected_by_time ? 1 : 0, particle.time_on || null, particle.time_off || null, imageOf(particle.image), blendOf(particle.blend), colorOf(particle.color_end), Math.max(0, Math.round(Number(particle.size_end) || 0)), shareOf(particle.flicker), shareOf(particle.ground_light), fadeInOf(particle.fade_in), directionsText(particle.directions), particle.ring ? 1 : 0, shapeOf(particle.shape), hoverOf(particle.hover), hoverTimeOf(particle.hover_time), anyOf(particle.burst), upOf(particle.drag), upOf(particle.spin), shareOf(particle.vary), coreOf(particle.core), shareOf(particle.aim), anyOf(particle.orbit), upOf(particle.weave), upOf(particle.delay)];
}

function asWritten(written: unknown[]): Particle {
  const row: Record<string, unknown> = {};
  COLUMNS.forEach((column, i) => {
    const value = typeof written[i] === "boolean" ? (written[i] ? 1 : 0) : written[i];
    if (value === null || value === undefined) row[column] = null;
    else if (!WHOLE.has(column) && !FRACTION.has(column)) row[column] = String(value);
    else {
      const n = Number(value);
      row[column] = !Number.isFinite(n) ? value : WHOLE.has(column) ? Math.sign(n) * Math.round(Math.abs(n)) : n;
    }
  });
  return fromRow(row);
}

let sure = true;

/** The particles held: every row of the table, read at startup and kept in step by each write here. */
async function held(): Promise<Particle[]> {
  const list = await assetCache.get("particles");
  return Array.isArray(list) ? (list as Particle[]) : [];
}

/** Reads the table and holds what it has: at startup, and after a write whose outcome is not known. */
async function load(): Promise<Particle[]> {
  const response = await query("SELECT * FROM particles") as any[];
  const list = response.map(fromRow);
  await assetCache.set("particles", list);
  sure = true;
  return list;
}

// One write at a time: each changes the particles held and puts them back.
let writing: Promise<unknown> = Promise.resolve();

function write(sql: string, written: unknown[], change: (list: Particle[]) => Particle[]): Promise<any> {
  const work = async () => {
    let response;
    try {
      response = await query(sql, written as any[]);
    } catch (error) {
      sure = false;
      await load().catch((again) => log.error(`Could not read the particles again after a write that failed: ${again}`));
      throw error;
    }
    await assetCache.set("particles", change(await held()));
    return response;
  };
  const run = writing.then(work, work);
  writing = run.catch(() => {});
  return run;
}

const particles = {
  async add(particle: Particle) {
    const written = values(particle);
    return await write(
      "INSERT INTO particles (size, color, velocity, lifetime, opacity, visible, gravity, name, localposition, `interval`, amount, staggertime, spread, affected_by_weather, zIndex, glow_intensity, glow_radius, static_light, brightness, affected_by_time, time_on, time_off, image, blend, color_end, size_end, flicker, ground_light, fade_in, directions, ring, shape, hover, hover_time, burst, drag, spin, vary, core, aim, orbit, weave, delay) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      written,
      // The name is the table's key: a row of it that was held would have refused the statement.
      (list) => [...list.filter((p) => !sameName(p.name, particle.name)), asWritten(written)]
    );
  },

  async remove(particle: Particle) {
    return await write("DELETE FROM particles WHERE name = ?", [particle.name], (list) => list.filter((p) => !sameName(p.name, particle.name)));
  },

  async update(particle: Particle) {
    const written = values(particle);
    return await write(
      "UPDATE particles SET size = ?, color = ?, velocity = ?, lifetime = ?, opacity = ?, visible = ?, gravity = ?, name = ?, localposition = ?, `interval` = ?, amount = ?, staggertime = ?, spread = ?, affected_by_weather = ?, zIndex = ?, glow_intensity = ?, glow_radius = ?, static_light = ?, brightness = ?, affected_by_time = ?, time_on = ?, time_off = ?, image = ?, blend = ?, color_end = ?, size_end = ?, flicker = ?, ground_light = ?, fade_in = ?, directions = ?, ring = ?, shape = ?, hover = ?, hover_time = ?, burst = ?, drag = ?, spin = ?, vary = ?, core = ?, aim = ?, orbit = ?, weave = ?, delay = ? WHERE name = ?",
      [...written, particle.name],
      // The statement changes the row of that name and adds none.
      (list) => list.map((p) => (sameName(p.name, particle.name) ? asWritten(written) : p))
    );
  },

  /** Every particle: the particles held. The table itself is read at startup, and here only when what is held is in doubt. */
  async list() {
    if (!sure || !Array.isArray(await assetCache.get("particles"))) return load();
    return held();
  },

  /** Reads the table again and holds what it has. */
  async reload() {
    return load();
  },

  async rename(from: string, to: string): Promise<{ npcs: number; spells: number; mounts: number }> {
    await write("UPDATE particles SET name = ? WHERE name = ?", [to, from], (list) => list.map((p) => (sameName(p.name, from) ? { ...p, name: to } : p)));
    const counts = { npcs: 0, spells: 0, mounts: 0 };
    const tables: Array<[keyof typeof counts, string]> = [["npcs", "id"], ["spells", "name"], ["mounts", "name"]];
    try {
      for (const [table, key] of tables) {
        const list = await assetCache.get(table);
        if (!Array.isArray(list)) continue;
        for (const row of list) {
          if (typeof row?.particles !== "string") continue;
          const names = row.particles.split(",").map((n: string) => n.trim());
          if (!names.includes(from)) continue;
          // A row of the database has the id it gave it: a map's NPC has a negative one of its own, a plugin's spell none.
          if (table === "npcs" ? npcs.isMapNpc(row) : table === "spells" && (row.id === null || row.id === undefined)) continue;
          const renamed = renameInList(row.particles, from, to);
          await query(`UPDATE ${table} SET particles = ? WHERE ${key} = ?`, [renamed, row[key]]);
          row.particles = renamed;
          counts[table]++;
        }
        await assetCache.set(table, list);
      }
    } catch (error) {
      await rereadReferences();
      throw error;
    }
    return counts;
  },

  /** The particle of that name as held. When there is none, one with no name. */
  async find(particle: Particle) {
    return (await this.list()).find((p) => sameName(p.name, particle.name)) ?? fromRow(undefined);
  },
}

async function rereadReferences(): Promise<void> {
  const again = async (what: string, read: () => Promise<unknown>) => {
    try {
      await read();
    } catch (error) {
      log.error(`Could not read the ${what} again after a particle rename that failed: ${error}`);
    }
  };
  await again("particles", async () => {
    sure = false;
    await load();
  });
  await again("NPCs", () => npcs.reload());
  await again("mounts", async () => assetCache.set("mounts", await mounts.list()));
  await again("spells", async () => {
    const rows = (await spells.list()) as any[];
    const list = await assetCache.get("spells");
    if (!Array.isArray(list)) return;
    for (const spell of list) {
      const row = spell?.id === null || spell?.id === undefined ? null : rows.find((r) => Number(r.id) === Number(spell.id));
      if (row) spell.particles = row.particles;
    }
    await assetCache.set("spells", list);
  });
}

for (const col of [
  { name: "glow_radius", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "static_light", type: "INT NOT NULL DEFAULT 0" },
  { name: "brightness", type: "FLOAT NOT NULL DEFAULT 1" },
  { name: "image", type: "VARCHAR(255) DEFAULT NULL" },
  { name: "blend", type: "VARCHAR(16) NOT NULL DEFAULT 'light'" },
  { name: "color_end", type: "VARCHAR(32) DEFAULT NULL" },
  { name: "size_end", type: "INT NOT NULL DEFAULT 0" },
  { name: "flicker", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "ground_light", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "fade_in", type: "FLOAT NOT NULL DEFAULT 0.4" },
  { name: "directions", type: "TEXT DEFAULT NULL" },
  { name: "ring", type: "INT NOT NULL DEFAULT 0" },
  { name: "shape", type: "VARCHAR(16) NOT NULL DEFAULT 'round'" },
  { name: "hover", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "hover_time", type: "FLOAT NOT NULL DEFAULT 4" },
  { name: "burst", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "drag", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "spin", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "vary", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "core", type: "FLOAT NOT NULL DEFAULT 0.5" },
  { name: "aim", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "orbit", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "weave", type: "FLOAT NOT NULL DEFAULT 0" },
  { name: "delay", type: "FLOAT NOT NULL DEFAULT 0" },
]) {
  try {
    await query(`SELECT ${col.name} FROM particles LIMIT 1`);
  } catch {
    try {
      await query(`ALTER TABLE particles ADD COLUMN ${col.name} ${col.type}`);
      log.info(`Added the ${col.name} column to the particles table`);
    } catch (e) {
      log.warn(`Could not add the ${col.name} column to the particles table: ${e}`);
    }
  }
}

// Initialize particles cache on startup
await load();
log.success(`Loaded particles into cache in ${(performance.now() - particlesNow).toFixed(2)}ms`);

export default particles;
