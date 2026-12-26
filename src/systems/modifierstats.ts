/** What a "modifier" effect can change, and in which direction that harms who has it. A flag has no amount: it is on while the effect lasts. */
export interface ModifierStat { key: string; label: string; harms: "less" | "more" | "on" | null; flag?: boolean }

export const MODIFIER_STATS: readonly ModifierStat[] = [
  { key: "damage_dealt", label: "Damage dealt", harms: "less" },
  { key: "damage_taken", label: "Damage taken", harms: "more" },
  { key: "healing_done", label: "Healing done", harms: "less" },
  { key: "dot_leech", label: "Healed by own damage over time", harms: "less" },
  { key: "health", label: "Most health", harms: "less" },
  { key: "armor", label: "Armor", harms: "less" },
  { key: "avoidance", label: "Avoidance", harms: "less" },
  { key: "avoid_chance", label: "Chance to avoid hits", harms: "less" },
  { key: "hurt_low", label: "Less damage taken the lower the health, up to", harms: "less" },
  { key: "crit_taken", label: "Damage taken from critical hits", harms: "more" },
  { key: "move_speed", label: "Walking speed", harms: "less" },
  { key: "cast_time", label: "Cast time", harms: "more" },
  { key: "cooldowns", label: "Length of cooldowns", harms: "more" },
  { key: "damage_leech", label: "Healed by own damage", harms: "less" },
  { key: "hurt_leech", label: "Healed by damage taken", harms: "less" },
  { key: "healing_taken", label: "Healing received", harms: "less" },
  { key: "slow_taken", label: "Strength of slows received", harms: "more" },
  { key: "minion_damage", label: "Damage of minions", harms: "less" },
  { key: "minion_health", label: "Health of minions", harms: "less" },
  { key: "minion_speed", label: "Attack speed of minions", harms: "less" },
  { key: "range", label: "Range", harms: "less" },
  { key: "heal_range", label: "Range of heals", harms: "less" },
  { key: "hit_chance", label: "Chance to hit", harms: "less" },
  { key: "body_size", label: "Size", harms: null },
  { key: "no_stun", label: "Cannot be stunned", harms: null, flag: true },
  { key: "no_slow", label: "Cannot be slowed", harms: null, flag: true },
  { key: "no_push", label: "Cannot be pushed or pulled", harms: null, flag: true },
  { key: "dots_heal", label: "Healed by damage over time", harms: null, flag: true },
  { key: "no_root", label: "Cannot be rooted", harms: null, flag: true },
  { key: "no_ground", label: "Not affected by harmful areas on the ground", harms: null, flag: true },
  { key: "no_damage", label: "Takes no damage", harms: null, flag: true },
  { key: "no_death", label: "Cannot fall below 1 health", harms: null, flag: true },
  { key: "keep_resource", label: "Uses up none of the resource", harms: null, flag: true },
  { key: "no_target", label: "Cannot be attacked", harms: null, flag: true },
  { key: "no_hide", label: "Cannot be invisible", harms: "on", flag: true },
  { key: "no_stop", label: "Cannot stop walking", harms: null, flag: true },
  { key: "no_move", label: "Cannot move", harms: "on", flag: true },
  { key: "no_dash", label: "Cannot dash, leap or teleport", harms: "on", flag: true },
  { key: "no_cast", label: "Cannot cast", harms: "on", flag: true },
];

const byKey = new Map(MODIFIER_STATS.map((s) => [s.key, s]));
export const modifierStat = (key: unknown): ModifierStat | undefined => byKey.get(String(key));

/** Whether a modifier of this stat by `value` percent is bad for who has it. */
export function modifierHarms(stat: unknown, value: unknown): boolean {
  const harms = modifierStat(stat)?.harms;
  const amount = Number(value) || 0;
  return harms === "less" ? amount < 0 : harms === "more" ? amount > 0 : harms === "on";
}

/** What it does, in words: "Damage dealt +20%". */
export function modifierText(stat: unknown, value: unknown): string {
  const of = modifierStat(stat);
  if (!of) return "";
  const amount = Number(value) || 0;
  return of.flag ? of.label : `${of.label} ${amount > 0 ? "+" : ""}${amount}%`;
}

/** The percent changes of one stat that run, added up. */
export function modifierSum(list: readonly { stat: string; value: number; expiresAt: number }[] | undefined, stat: string, now: number): number {
  let sum = 0;
  for (const m of list ?? []) if (m.stat === stat && m.expiresAt > now) sum += m.value;
  return sum;
}

/** What a change is when it is given again: `most` times itself in all, or only itself without that. */
export const addsUp = (had: number, value: number, most = 0): number =>
  !(most > 0) ? value : value < 0 ? Math.max(had + value, value * most) : Math.min(had + value, value * most);

/** What damage over time makes of a stat of its target. `least`: only with so many stacks of it, or for `any` so many of its caster's on the target. `each`: for each stack. */
export interface BroughtStat { stat: string; value: number; least?: number; any?: boolean; each?: boolean }
/** When damage over time is stronger: in its second half ("late"), while its target walks or attacks someone else ("elsewhere"), or is above `threshold` percent health ("healthy"). */
export interface LaterDot { when: string; value: number; threshold?: number }

/** What the damage over time on someone makes of a stat, in percent: the strongest counts, not their sum. */
export function strongestBrought(dots: readonly { casterId: string; stacks: number; expiresAt: number; brings?: BroughtStat[] }[], stat: string, now: number): number {
  let most = 0;
  for (const d of dots) {
    if (!d.brings || d.expiresAt <= now) continue;
    for (const b of d.brings) {
      const value = b.each ? b.value * d.stacks : b.value;
      if (b.stat !== stat || Math.abs(value) <= Math.abs(most)) continue;
      if (b.least && (b.any ? dots.filter((o) => o.casterId === d.casterId && o.brings && o.expiresAt > now).length : d.stacks) < b.least) continue;
      most = value;
    }
  }
  return most;
}

/** What a tick of damage over time is multiplied by for the moment it comes in. */
export const momentOf = (later: LaterDot[] | undefined, leftMs: number, durationMs: number, walking: boolean, healthPct: number, elsewhere = false): number =>
  1 + (later ?? []).reduce((sum, l) => sum + ((l.when === "late" ? leftMs < durationMs / 2 : l.when === "healthy" ? healthPct > (l.threshold ?? 100) : l.when === "elsewhere" ? elsewhere : walking) ? l.value : 0), 0) / 100;

export const hasFlag = (list: readonly { stat: string; expiresAt: number }[] | undefined, stat: string, now: number): boolean =>
  !!list?.some((m) => m.stat === stat && m.expiresAt > now);
