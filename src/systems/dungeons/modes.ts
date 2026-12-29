import type { DungeonDef, DungeonSize, ModeMultiplier } from "./types";

/** How hard a copy is, easiest first. Every dungeon has "normal"; the others are what its editor sets up. */
export const DUNGEON_MODES = ["normal", "heroic", "mythic"] as const;
export type DungeonMode = (typeof DUNGEON_MODES)[number];
export type HardMode = Exclude<DungeonMode, "normal">;
export const HARD_MODES: readonly HardMode[] = ["heroic", "mythic"];
export const MODE_LABELS: Record<DungeonMode, string> = { normal: "Normal", heroic: "Heroic", mythic: "Mythic" };

/** How often a character can get gear from the same boss of a mode. */
export const GEAR_RESETS = ["none", "daily", "weekly"] as const;
export type GearReset = (typeof GEAR_RESETS)[number];

export interface ModeRules {
    enabled: boolean;
    /** The character level a player needs to go in. */
    minLevel: number;
    /** The level every creature has; null keeps their own. */
    level: number | null;
    /** What the health, swings and spells of ordinary creatures are multiplied by, on top of the group size's. */
    health: number;
    damage: number;
    spells: number;
    /** The same for bosses. */
    bossHealth: number;
    bossDamage: number;
    bossSpells: number;
    /** What the share of health that marked attacks take is multiplied by. */
    mechanics: number;
    /** What the creatures' waits between abilities are multiplied by: below 1 they use them more often. */
    cooldowns: number;
    /** What the money of bosses is multiplied by. */
    bossMoney: number;
    gearReset: GearReset;
}
export type DungeonModes = Record<HardMode, ModeRules>;

export const DEFAULT_MODES: DungeonModes = {
    heroic: { enabled: false, minLevel: 1, level: null, health: 1.5, damage: 1.25, spells: 1.25, bossHealth: 1.5, bossDamage: 1.25, bossSpells: 1.25, mechanics: 1, cooldowns: 1, bossMoney: 1, gearReset: "none" },
    mythic: { enabled: false, minLevel: 1, level: null, health: 2, damage: 1.5, spells: 1.5, bossHealth: 2, bossDamage: 1.5, bossSpells: 1.5, mechanics: 1, cooldowns: 1, bossMoney: 1, gearReset: "none" },
};

/** The limits of each number, for the editor and for what is read. */
export const MODE_LIMITS = {
    minLevel: [1, 1000], level: [1, 1000],
    health: [0.1, 1000], damage: [0.1, 100], spells: [0.1, 100], bossHealth: [0.1, 1000], bossDamage: [0.1, 100], bossSpells: [0.1, 100], mechanics: [0.1, 10], cooldowns: [0.1, 10], bossMoney: [0, 1000],
} as const satisfies Record<string, readonly [number, number]>;

export const asMode = (value: unknown): DungeonMode | null => (DUNGEON_MODES as readonly unknown[]).includes(value) ? value as DungeonMode : null;
/** The mode a copy was opened in: one kept before there were modes is normal. */
export const modeOf = (copy: { mode?: DungeonMode }): DungeonMode => asMode(copy.mode) ?? "normal";
/** Whether something that is there from `from` on is there in `mode`. */
export const modeReaches = (mode: DungeonMode, from: DungeonMode): boolean => DUNGEON_MODES.indexOf(mode) >= DUNGEON_MODES.indexOf(from);

const inside = (value: unknown, [min, max]: readonly [number, number], fallback: number): number => {
    const n = value === null || value === undefined || value === "" ? NaN : Number(value);
    return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

/** The modes column: JSON text or parsed. What is missing or unreadable has the default, which is off. */
export function parseModes(raw: unknown): DungeonModes {
    let value: any = raw;
    if (typeof raw === "string") {
        try { value = JSON.parse(raw); } catch { value = null; }
    }
    const read = (mode: HardMode): ModeRules => {
        const given = value?.[mode] ?? {}, base = DEFAULT_MODES[mode];
        return {
            enabled: given.enabled === true,
            minLevel: Math.trunc(inside(given.minLevel, MODE_LIMITS.minLevel, base.minLevel)),
            level: Math.trunc(inside(given.level, MODE_LIMITS.level, 0)) || null,
            health: inside(given.health, MODE_LIMITS.health, base.health),
            damage: inside(given.damage, MODE_LIMITS.damage, base.damage),
            spells: inside(given.spells, MODE_LIMITS.spells, base.spells),
            bossHealth: inside(given.bossHealth, MODE_LIMITS.bossHealth, base.bossHealth),
            bossDamage: inside(given.bossDamage, MODE_LIMITS.bossDamage, base.bossDamage),
            bossSpells: inside(given.bossSpells, MODE_LIMITS.bossSpells, base.bossSpells),
            mechanics: inside(given.mechanics, MODE_LIMITS.mechanics, base.mechanics),
            cooldowns: inside(given.cooldowns, MODE_LIMITS.cooldowns, base.cooldowns),
            bossMoney: inside(given.bossMoney, MODE_LIMITS.bossMoney, base.bossMoney),
            gearReset: GEAR_RESETS.includes(given.gearReset) ? given.gearReset : base.gearReset,
        };
    };
    return { heroic: read("heroic"), mythic: read("mythic") };
}

/** What a character brings to a dungeon's door: its level. */
export interface ModeCharacter { level: number }

export type ModeLock =
    | { reason: "mode_closed" }
    | { reason: "mode_level"; level: number };

/** Why a character cannot go into a mode; null when it can. */
export function modeLock(def: Pick<DungeonDef, "modes">, mode: DungeonMode, who: ModeCharacter): ModeLock | null {
    if (mode === "normal") return null;
    const rules = def.modes?.[mode];
    if (!rules?.enabled) return { reason: "mode_closed" };
    if (who.level < rules.minLevel) return { reason: "mode_level", level: rules.minLevel };
    return null;
}

export function modeLockText(lock: ModeLock): string {
    switch (lock.reason) {
        case "mode_closed": return "This difficulty is closed.";
        case "mode_level": return `Requires level ${lock.level}`;
    }
}

/** One choice in the window at the portal. `locked` says why it cannot be picked. */
export interface ModeOffer { mode: DungeonMode; label: string; locked: string | null }

/** The modes to choose from, or none when only normal is open to the character: it goes straight in. */
export function modeOffers(def: Pick<DungeonDef, "modes">, who: ModeCharacter): ModeOffer[] {
    const offers = DUNGEON_MODES.filter((mode) => mode === "normal" || def.modes?.[mode].enabled)
        .map((mode) => {
            const lock = modeLock(def, mode, who);
            return { mode, label: MODE_LABELS[mode], locked: lock && modeLockText(lock) };
        });
    return offers.some((o) => o.mode !== "normal" && !o.locked) ? offers : [];
}

/** How a copy's creatures differ from the map's own. `boss` is for its bosses, where they have numbers of their own. */
export interface CopyScale extends ModeMultiplier {
    boss?: ModeMultiplier & { spells: number }; level?: number | null; spells?: number; mechanics?: number; cooldowns?: number; bossMoney?: number; mode?: DungeonMode; gearReset?: GearReset;
}

export function copyScale(def: Pick<DungeonDef, "multipliers" | "modes">, size: DungeonSize, mode: DungeonMode): CopyScale {
    const base = def.multipliers[String(size) as "5" | "10" | "20"];
    const rules = mode === "normal" ? undefined : def.modes?.[mode];
    if (!rules) return { ...base };
    return {
        health: base.health * rules.health, damage: base.damage * rules.damage, spells: base.damage * rules.spells,
        boss: { health: base.health * rules.bossHealth, damage: base.damage * rules.bossDamage, spells: base.damage * rules.bossSpells },
        mechanics: rules.mechanics, cooldowns: rules.cooldowns, bossMoney: rules.bossMoney, level: rules.level, mode, gearReset: rules.gearReset,
    };
}

const HOUR_MS = 3_600_000, DAY_MS = 24 * HOUR_MS;
/** January 1, 1970 was a Thursday. */
const EPOCH_WEEKDAY = 4;

/** When the running day or week began (ms), for a reset at `hour` UTC, weekly on `weekday` (0 is Sunday). Null when there is no limit. */
export function gearPeriod(reset: GearReset | undefined, now: number, at: { hour: number; weekday: number }): number | null {
    if (!reset || reset === "none") return null;
    const offset = at.hour * HOUR_MS;
    const day = Math.floor((now - offset) / DAY_MS);
    if (reset === "daily") return day * DAY_MS + offset;
    const since = (((day + EPOCH_WEEKDAY - at.weekday) % 7) + 7) % 7;
    return (day - since) * DAY_MS + offset;
}

/** The loot table a creature drops from in a mode: that mode's own, else the one below it. */
export function lootTableIn(template: { loot_table_id: number | null; heroic_loot_table_id?: number | null; mythic_loot_table_id?: number | null }, mode: DungeonMode | undefined): number | null {
    if (mode === "mythic" && template.mythic_loot_table_id) return template.mythic_loot_table_id;
    if (mode && mode !== "normal" && template.heroic_loot_table_id) return template.heroic_loot_table_id;
    return template.loot_table_id;
}
