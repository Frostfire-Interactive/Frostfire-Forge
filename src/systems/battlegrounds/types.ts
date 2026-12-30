/** A battleground as it is kept: everything about it is set in the battleground editor. Two sides, 0 and 1, fight over places on a map. */
export type Side = 0 | 1;
export const SIDES: readonly Side[] = [0, 1];
export const otherSide = (side: Side): Side => (side === 0 ? 1 : 0);

export interface Spot { x: number; y: number }

/**
 * camp: where a side starts, behind a gate; nobody can take it. graveyard: the dead of the side that has it rise there.
 * tower: only its enemy can use its flag, which destroys it. supply: gives its owner reinforcements.
 * captain, commander: a creature of a side whose death costs reinforcements, or the battle.
 */
export const PLACE_KINDS = ["camp", "graveyard", "tower", "supply", "captain", "commander"] as const;
export type PlaceKind = (typeof PLACE_KINDS)[number];
/** The places with a flag to use. */
export const FLAG_KINDS: readonly PlaceKind[] = ["graveyard", "tower", "supply"];

export interface Place extends Spot {
    id: string; name: string; kind: PlaceKind;
    /** Who has it when the battle starts; null for nobody. */
    side: Side | null;
    /** Where the dead rise (camp, graveyard). */
    rise?: Spot;
    /** Where the players of a side appear (camp). */
    start?: Spot[];
    /** What keeps a camp closed until the start: a box this wide around its middle. */
    gate?: Spot & { width: number };
    /** The creature that is the captain or commander; for a tower, the one that stands at `post` while the tower does. */
    creature?: number;
    post?: Spot;
    /** Where the owner's guards stand. */
    guards?: Spot[];
}

export interface SideDef {
    name: string;
    /** "#rrggbb": its names, places and score. */
    color: string;
    /** The particle that burns at a place the side has. */
    particle: string | null;
    /** The creature that guards its places. */
    guard: number | null;
}

export interface BattleRules {
    teamSize: number;
    /** Players a side needs before a battle opens. */
    minPlayers: number;
    levelMin: number; levelMax: number;
    prepareSeconds: number; battleSeconds: number; closeSeconds: number;
    reinforcements: number; deathCost: number; towerCost: number; captainCost: number;
    supplySeconds: number; supplyGain: number;
    flagSeconds: number; contestSeconds: number; riseSeconds: number;
    /** How long a player may stand idle, how long the place of one who lost their connection is kept, and how long one who leaves cannot queue. */
    idleSeconds: number; awaySeconds: number; leaverSeconds: number;
}

export interface BattleRewards {
    /** Coins for the winners, in copper. */
    winCoins: number;
    /** How likely a winner gets a piece of gear from the list, for their class and role (percent). */
    winGearPercent: number;
    /** How likely a winner gets consumables from the list, for their class and role (percent). */
    winConsumablePercent: number;
    /** The least part of the battle a player was in it for (percent), and the least time (seconds). */
    leastPercent: number; leastSeconds: number;
}

export const ROLES = ["tank", "healer", "damage"] as const;
export type BattleRole = (typeof ROLES)[number];
/** A piece of gear winners can get. `className` and `role`: whom it is for, null for everyone; `label`: the heading it stands under. */
export interface GearOffer { item: string; className: string | null; role: BattleRole | null; label: string }
export interface ConsumableOffer extends GearOffer { quantity: number }

export interface Battleground {
    id: number; name: string; map: string; description: string; enabled: boolean;
    sides: [SideDef, SideDef];
    rules: BattleRules; rewards: BattleRewards;
    places: Place[];
    /** The particle that burns at a place nobody has. */
    neutralParticle: string | null;
    gear: GearOffer[];
    consumables: ConsumableOffer[];
}

export const DEFAULT_RULES: BattleRules = {
    teamSize: 40, minPlayers: 10, levelMin: 1, levelMax: 999,
    prepareSeconds: 120, battleSeconds: 2700, closeSeconds: 60,
    reinforcements: 500, deathCost: 1, towerCost: 60, captainCost: 80,
    supplySeconds: 45, supplyGain: 1,
    flagSeconds: 8, contestSeconds: 180, riseSeconds: 30,
    idleSeconds: 180, awaySeconds: 120, leaverSeconds: 900,
};
export const DEFAULT_REWARDS: BattleRewards = {
    winCoins: 0, winGearPercent: 0, winConsumablePercent: 0, leastPercent: 25, leastSeconds: 180,
};

/** The least and the most each number may be. */
export const RULE_LIMITS: Record<keyof BattleRules, [number, number]> = {
    teamSize: [1, 100], minPlayers: [1, 100], levelMin: [1, 999], levelMax: [1, 999],
    prepareSeconds: [0, 1800], battleSeconds: [60, 14_400], closeSeconds: [5, 600],
    reinforcements: [1, 100_000], deathCost: [0, 1000], towerCost: [0, 100_000], captainCost: [0, 100_000],
    supplySeconds: [1, 3600], supplyGain: [0, 1000],
    flagSeconds: [0, 60], contestSeconds: [0, 1800], riseSeconds: [1, 300],
    idleSeconds: [0, 3600], awaySeconds: [0, 3600], leaverSeconds: [0, 86_400],
};
export const REWARD_LIMITS: Record<keyof BattleRewards, [number, number]> = {
    winCoins: [0, 1_000_000_000], winGearPercent: [0, 100], winConsumablePercent: [0, 100], leastPercent: [0, 100], leastSeconds: [0, 14_400],
};
