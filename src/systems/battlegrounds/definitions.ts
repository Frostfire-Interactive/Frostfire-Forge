import query from "../../controllers/sqldatabase";
import log from "../../modules/logger";
import { tableCache } from "../../services/datacache";
import { sqlite } from "../columns";
import { bareName, templateOf } from "../dungeons/copykey";
import { DEFAULT_REWARDS, DEFAULT_RULES, PLACE_KINDS, REWARD_LIMITS, ROLES, RULE_LIMITS, type Battleground, type ConsumableOffer, type GearOffer, type Place, type Side, type SideDef, type Spot } from "./types";

/** The battlegrounds as they are kept: a row each, everything but its name and map in one JSON column. */

const text = (value: unknown, most: number): string => (typeof value === "string" ? value.trim().slice(0, most) : "");
const whole = (value: unknown): number | null => { const n = Number(value); return value !== null && value !== "" && Number.isFinite(n) ? Math.round(n) : null; };
const spot = (value: any): Spot | null => { const x = whole(value?.x), y = whole(value?.y); return x === null || y === null ? null : { x, y }; };
const spots = (value: unknown): Spot[] => (Array.isArray(value) ? value.map(spot).filter((one): one is Spot => !!one) : []);
const COLOR = /^#[0-9a-f]{6}$/i;

/** Numbers with a default for what is missing, held within their limits. */
export function numbersOf<T extends object>(raw: any, defaults: T, limits: Record<keyof T, [number, number]>): T {
    return Object.fromEntries(Object.entries(defaults).map(([key, standard]) => {
        const [least, most] = limits[key as keyof T], value = whole(raw?.[key]);
        return [key, value === null ? standard : Math.min(most, Math.max(least, value))];
    })) as T;
}

function sideDef(raw: any, at: Side): SideDef {
    return {
        name: text(raw?.name, 32) || `Side ${at + 1}`, color: COLOR.test(raw?.color) ? raw.color.toLowerCase() : at === 0 ? "#6eaaff" : "#ff8a3d",
        particle: text(raw?.particle, 64) || null, guard: whole(raw?.guard),
    };
}

function placeDef(raw: any): Place | null {
    const at = spot(raw), id = text(raw?.id, 48), kind = PLACE_KINDS.find((one) => one === raw?.kind);
    if (!at || !id || !kind) return null;
    const gate = spot(raw.gate), width = whole(raw.gate?.width), creature = whole(raw.creature), rise = spot(raw.rise), post = spot(raw.post), start = spots(raw.start), guards = spots(raw.guards);
    return {
        id, kind, ...at, name: text(raw.name, 48) || id, side: raw.side === 0 || raw.side === 1 ? raw.side : null,
        ...(rise && { rise }), ...(start.length && { start }), ...(gate && width && { gate: { ...gate, width } }),
        ...(creature !== null && { creature }), ...(post && { post }), ...(guards.length && { guards }),
    };
}

const gearDef = (raw: any): GearOffer | null => {
    const item = text(raw?.item, 255);
    return item ? { item, className: text(raw.className, 48) || null, role: ROLES.find((one) => one === raw.role) ?? null, label: text(raw.label, 48) } : null;
};

const consumableDef = (raw: any): ConsumableOffer | null => { const one = gearDef(raw); return one && { ...one, quantity: Math.min(100, Math.max(1, whole(raw.quantity) ?? 1)) }; };

/** A battleground from what is kept or sent by the editor: only what it can be, with a default for what is missing. */
export function battlegroundOf(row: { id: unknown; name: unknown; map: unknown; enabled: unknown; config: unknown }): Battleground {
    let config: any = row.config;
    if (typeof config === "string") { try { config = JSON.parse(config); } catch { config = null; } }
    const places = (Array.isArray(config?.places) ? config.places : []).map(placeDef).filter((one: Place | null): one is Place => !!one);
    return {
        id: Number(row.id), name: text(row.name, 48), map: text(row.map, 255).replace(/\.json$/, ""), enabled: Number(row.enabled) === 1 || row.enabled === true,
        description: text(config?.description, 400), sides: [sideDef(config?.sides?.[0], 0), sideDef(config?.sides?.[1], 1)],
        rules: numbersOf(config?.rules, DEFAULT_RULES, RULE_LIMITS), rewards: numbersOf(config?.rewards, DEFAULT_REWARDS, REWARD_LIMITS),
        places: places.filter((one: Place, i: number) => places.findIndex((other: Place) => other.id === one.id) === i),
        neutralParticle: text(config?.neutralParticle, 64) || null,
        gear: (Array.isArray(config?.gear) ? config.gear : []).map(gearDef).filter((one: GearOffer | null): one is GearOffer => !!one),
        consumables: (Array.isArray(config?.consumables) ? config.consumables : []).map(consumableDef).filter((one: ConsumableOffer | null): one is ConsumableOffer => !!one),
    };
}

/** Why a battle cannot be fought on it; empty when it can. */
export function problemsOf(def: Battleground): string[] {
    const out: string[] = [];
    if (!def.name) out.push("Give the battleground a name.");
    if (!def.map) out.push("Pick a map.");
    if (def.rules.minPlayers > def.rules.teamSize) out.push("A battle cannot need more players than fit on a side.");
    if (def.rules.levelMin > def.rules.levelMax) out.push("The lowest level is above the highest.");
    for (const side of [0, 1] as const) {
        const camp = def.places.find((place) => place.kind === "camp" && place.side === side);
        if (!camp) out.push(`${def.sides[side].name} needs a camp to start in.`);
        else if (!camp.rise) out.push(`${camp.name} needs a spot where the dead rise.`);
    }
    for (const place of def.places) {
        if (place.kind === "graveyard" && !place.rise) out.push(`${place.name} needs a spot where the dead rise.`);
        if ((place.kind === "captain" || place.kind === "commander") && (place.side === null || place.creature === undefined)) out.push(`${place.name} needs a side and a creature.`);
        if (place.kind === "tower" && place.side === null) out.push(`${place.name} needs a side: a tower is only defended or destroyed.`);
    }
    return out;
}

const rows = tableCache<Battleground>("battlegrounds", async () => {
    try {
        return ((await query("SELECT id, name, map, enabled, config FROM battlegrounds")) as any[]).map(battlegroundOf);
    } catch (error) {
        if (!/no such table|doesn't exist|does not exist/i.test(String((error as Error)?.message ?? error))) throw error;
        log.warn(`Could not read the battlegrounds: ${error}`);
        return [];
    }
});

export const battlegroundDefs = {
    /** Every battleground, by level. The same list for everyone until one is changed: only to be read. */
    all: rows.view((list) => [...list].sort((a, b) => a.rules.levelMin - b.rules.levelMin || a.name.localeCompare(b.name))),
    get: async (id: number): Promise<Battleground | null> => (await rows.find((one) => one.id === id)) ?? null,
    /** Inserts (id null) or updates. The id. */
    async save(def: Omit<Battleground, "id"> & { id: number | null }): Promise<number> {
        const { id, name, map, enabled, ...config } = def, values = [name, map, enabled ? 1 : 0, JSON.stringify(config)];
        try {
            if (id !== null) await query("UPDATE battlegrounds SET name = ?, map = ?, enabled = ?, config = ? WHERE id = ?", [...values, id]);
            else await query("INSERT INTO battlegrounds (name, map, enabled, config) VALUES (?, ?, ?, ?)", values);
        } finally {
            await rows.reload();
        }
        const saved = await rows.find((one) => (id === null ? one.name === name : one.id === id));
        if (!saved) throw new Error("The battleground was not kept.");
        return saved.id;
    },
    async remove(id: number): Promise<void> {
        try { await query("DELETE FROM battlegrounds WHERE id = ?", [id]); } finally { await rows.reload(); }
    },
};

/** The name of the battleground a map (or a battle's copy of it) belongs to, or null. */
export async function battlegroundTitle(map: string): Promise<string | null> {
    const template = templateOf(bareName(map));
    return (await rows.find((one) => one.map === template))?.name || null;
}

/** The tables, for a database set up before there were battlegrounds. */
export async function ensureBattlegrounds(): Promise<void> {
    const lite = sqlite(), int = lite ? "INTEGER" : "INT", big = lite ? "INTEGER" : "BIGINT";
    try {
        await query(`CREATE TABLE IF NOT EXISTS battlegrounds (
            id ${lite ? "INTEGER PRIMARY KEY AUTOINCREMENT" : "INT NOT NULL AUTO_INCREMENT PRIMARY KEY"},
            name ${lite ? "TEXT" : "VARCHAR(48)"} NOT NULL UNIQUE, map ${lite ? "TEXT" : "VARCHAR(255)"} NOT NULL,
            enabled ${int} NOT NULL DEFAULT 1, config ${lite ? "TEXT" : "MEDIUMTEXT"} NOT NULL)`);
        await query(`CREATE TABLE IF NOT EXISTS battleground_characters (
            character_id ${big} NOT NULL PRIMARY KEY, wins ${int} NOT NULL DEFAULT 0, losses ${int} NOT NULL DEFAULT 0,
            kills ${int} NOT NULL DEFAULT 0, deaths ${int} NOT NULL DEFAULT 0, locked_until ${big} NOT NULL DEFAULT 0,
            FOREIGN KEY (character_id) REFERENCES characters(id) ON DELETE CASCADE)`);
    } catch (error) {
        log.error(`[Battlegrounds] the tables are not in place, so there are no battles until they are: ${error}`);
    }
}
