// The rules of profession skill, apart from where it is kept: what ranks allow, the color of a recipe or a fishing
// ground at a skill, what a try at it gives, and reading ranks and gains from an editor. The names and numbers are the
// developer's: those here are only what a new profession is filled in with. No imports.

export const COLORS = ["orange", "yellow", "green", "gray"] as const;
export type Color = (typeof COLORS)[number];

/** What a color gives: it begins `after` past the skill needed, and gives `points` in `chance` percent of tries. */
export interface Gain {
  after: number;
  chance: number;
  points: number;
}
export type Gains = Record<Color, Gain>;

export interface Rank {
  name: string;
  /** How much the most skill a player can have grows with this rank. */
  raise: number;
  /** The skill needed to train it. */
  skill: number;
  /** The character level needed to train it. */
  level: number;
  /** What a trainer asks for it, in copper. */
  cost: number;
}

/** Only guards against nonsense. */
export const SKILL_LIMITS = { ranks: 50, raise: 100_000, level: 10_000, cost: 1_000_000_000, name: 64, points: 1000 };

/** What a new profession is filled in with. */
export const DEFAULT_GAINS: Gains = {
  orange: { after: 0, chance: 100, points: 1 },
  yellow: { after: 20, chance: 75, points: 1 },
  green: { after: 30, chance: 25, points: 1 },
  gray: { after: 40, chance: 0, points: 0 },
};
export const DEFAULT_RANKS: Rank[] = [
  { name: "Apprentice", raise: 75, skill: 0, level: 1, cost: 0 },
  { name: "Journeyman", raise: 75, skill: 50, level: 10, cost: 500 },
  { name: "Expert", raise: 75, skill: 125, level: 20, cost: 5000 },
  { name: "Artisan", raise: 75, skill: 200, level: 35, cost: 50000 },
];

/** The most skill a player can have with the first `trained` ranks. */
export function capOf(ranks: Rank[], trained: number): number {
  return ranks.slice(0, Math.max(0, trained)).reduce((sum, rank) => sum + rank.raise, 0);
}

/** The color of something that needs `required` skill, at `skill`. */
export function colorAt(gains: Gains, required: number, skill: number): Color {
  let color: Color = "orange";
  for (const next of COLORS) if (skill - required >= gains[next].after) color = next;
  return color;
}

/** The points a try gives, for a `roll` from 0 up to 1: never past the cap, and none at it or over it. */
export function pointsFor(gains: Gains, required: number, skill: number, cap: number, roll: number): number {
  if (skill >= cap) return 0;
  const gain = gains[colorAt(gains, required, skill)];
  return roll * 100 < gain.chance ? Math.min(gain.points, cap - skill) : 0;
}

const whole = (value: unknown, min: number, max: number): boolean => Number.isInteger(value) && (value as number) >= min && (value as number) <= max;

/** A profession's ranks as an editor sends them, checked. */
export function readRanks(raw: unknown): { ok: true; ranks: Rank[] } | { ok: false; message: string } {
  const refuse = (message: string) => ({ ok: false as const, message });
  if (!Array.isArray(raw) || raw.length === 0) return refuse("A profession needs at least one rank.");
  if (raw.length > SKILL_LIMITS.ranks) return refuse(`A profession has at most ${SKILL_LIMITS.ranks} ranks.`);
  const ranks: Rank[] = [];
  for (const [at, given] of raw.entries()) {
    const name = String(given?.name ?? "").trim();
    if (!name) return refuse(`Rank ${at + 1} needs a name.`);
    if (name.length > SKILL_LIMITS.name) return refuse(`A rank's name is ${SKILL_LIMITS.name} characters at most.`);
    const raise = Number(given.raise), skill = at === 0 ? 0 : Number(given.skill), level = Number(given.level), cost = Number(given.cost);
    if (!whole(raise, 1, SKILL_LIMITS.raise)) return refuse(`${name} must raise the skill by 1 to ${SKILL_LIMITS.raise}.`);
    if (!whole(level, 1, SKILL_LIMITS.level)) return refuse(`${name} needs a character level of 1 to ${SKILL_LIMITS.level}.`);
    if (!whole(cost, 0, SKILL_LIMITS.cost)) return refuse(`What ${name} costs is not an amount of coin.`);
    if (!whole(skill, 0, Number.MAX_SAFE_INTEGER)) return refuse(`The skill ${name} needs is not a whole number.`);
    const reached = capOf(ranks, ranks.length);
    if (skill > reached) return refuse(`${name} needs ${skill} skill, but the ranks before it only reach ${reached}.`);
    ranks.push({ name, raise, skill, level, cost });
  }
  return { ok: true, ranks };
}

/** The gain of each color as an editor sends them, checked. Orange always begins at once. */
export function readGains(raw: unknown): { ok: true; gains: Gains } | { ok: false; message: string } {
  const refuse = (message: string) => ({ ok: false as const, message });
  const gains = {} as Gains;
  let before = 0;
  for (const color of COLORS) {
    const given = (raw as any)?.[color];
    if (!given || typeof given !== "object") return refuse(`The skill gain of ${color} is missing.`);
    const after = color === "orange" ? 0 : Number(given.after), chance = Number(given.chance), points = Number(given.points);
    if (!whole(after, 0, Number.MAX_SAFE_INTEGER)) return refuse(`Where ${color} begins is not a whole number.`);
    if (!(chance >= 0 && chance <= 100)) return refuse(`The chance of ${color} is 0 to 100.`);
    if (!whole(points, 0, SKILL_LIMITS.points)) return refuse(`The points of ${color} are 0 to ${SKILL_LIMITS.points}.`);
    if (after < before) return refuse("Colors must begin in order.");
    before = after;
    gains[color] = { after, chance, points };
  }
  return { ok: true, gains };
}
