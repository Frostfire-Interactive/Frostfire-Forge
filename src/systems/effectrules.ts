import { isColor, TRANSPARENCY_MAX } from "./bodylook";
import { MODIFIER_STATS } from "./modifierstats";

// The kinds of effect a spell can have (the Spell Editor's) and of rule a subclass's passive can have (the Class
// Editor's): what fields each has, how a sent one is shaped, and what is wrong with it.

export interface EffectFieldRule {
  key: string;
  /** None: a number, or by their keys the `stackable` flag and the `target_particles` list. */
  kind?: "choice" | "flag" | "spell" | "color" | "creature";
  label: string;
  hint: string;
  /** For numbers: the range allowed and the decimal places kept. */
  min?: number;
  max?: number;
  decimals?: number;
  /** A number that can be left out, which is the same as 0, or a spell that can be. */
  optional?: boolean;
  /** What a newly added effect starts with. */
  initial?: number | boolean | string;
  /** Only used, and only shown, while the effect's `stackable` is on. */
  whenStackable?: boolean;
  /** For a choice. */
  options?: { value: string; label: string }[];
  /** Only used, and only shown, while the choice `key` has one of `values`. */
  whenOption?: { key: string; values: string[] };
}

export interface EffectTypeRule {
  type: string;
  label: string;
  summary: string;
  fields: EffectFieldRule[];
  /** More than one is allowed, each with another value of this field. */
  repeatable?: string;
  /** Two with the same value of `repeatable` are allowed too, when this field differs. */
  repeatableBy?: string;
}

const seconds = (label: string, hint: string, min: number, initial: number): EffectFieldRule =>
  ({ key: "duration", label, hint, min, max: 3600, decimals: 2, initial });
const percent = (label: string, hint: string, min: number, max: number, initial: number): EffectFieldRule =>
  ({ key: "value", label, hint, min, max, decimals: 0, initial });
const radius = (hint: string, initial: number): EffectFieldRule => ({ key: "radius", label: "Radius (px)", hint, min: 1, max: 2000, decimals: 0, initial });
const targetParticles: EffectFieldRule = {
  key: "target_particles", label: "Particles on the target", hint: "Shown on the affected target while the effect lasts.",
};
const periodic = (what: string): EffectFieldRule[] => [
  { key: "value", label: `${what} per tick`, hint: `${what} each tick, per stack. The caster's damage stat adds a share on top.`, min: 1, max: 100000, decimals: 0, initial: 5 },
  seconds("Duration (seconds)", "How long it lasts. Casting it again restarts the timer.", 0.1, 10),
  { key: "interval", label: "Tick every (seconds)", hint: "Seconds between ticks.", min: 0.25, max: 3600, decimals: 2, initial: 2 },
  { key: "stackable", label: "Stacks", hint: "Casting it again adds a stack instead of only restarting the timer.", initial: false },
  { key: "max_stacks", label: "Most stacks", hint: "Each stack ticks for the full amount.", min: 1, max: 100, decimals: 0, initial: 5, whenStackable: true },
  { key: "stacks", label: "Stacks at once", hint: "How many stacks one cast puts on the target. 0 is one.", min: 0, max: 100, decimals: 0, initial: 0, optional: true, whenStackable: true },
  { key: "as", kind: "spell", label: "Counts as that of", hint: "Another spell: both put their stacks on the same one. Without one it is its own.", initial: "", optional: true },
  targetParticles,
];

export const TARGET_STATES = [
  { value: "slowed", label: "Slowed" },
  { value: "stunned", label: "Stunned" },
  { value: "held", label: "Slowed or stunned" },
  { value: "walking", label: "Walking" },
  { value: "low_health", label: "Low on health" },
  { value: "high_health", label: "High on health" },
  { value: "distant", label: "Far from the caster" },
  { value: "close", label: "Close to the caster" },
  { value: "my_dot", label: "Under the caster's damage over time" },
  { value: "dotted", label: "Under anybody's damage over time" },
  { value: "my_hot", label: "Under the caster's heal over time" },
  { value: "my_spell", label: "Under one of the caster's spells" },
  { value: "my_area", label: "In one of the caster's areas" },
  { value: "alone", label: "The only one hit" },
];
const underSpell = (key: string): EffectFieldRule => ({
  key: "of", kind: "spell", label: "Which of the caster's spells", hint: "It counts while anything the spell leaves on a target lasts, or while the target is in its area.", initial: "",
  whenOption: { key, values: ["my_spell", "my_area"] },
});
const threshold: EffectFieldRule = {
  key: "threshold", label: "Health %", hint: "Low is less of its health than this, high is more.", min: 1, max: 100, decimals: 0, initial: 35,
  whenOption: { key: "state", values: ["low_health", "high_health"] },
};
const near = (key: string, values: string[]): EffectFieldRule =>
  ({ key: "near", label: "How near (px)", hint: "What is nearer than this is close, what is farther away is far.", min: 1, max: 2000, decimals: 0, initial: 300, whenOption: { key, values } });
/** What the states of a target need besides, for a rule that names one in `key`. */
const stateFields = (key: string): EffectFieldRule[] => [{ ...threshold, whenOption: { key, values: ["low_health", "high_health"] } }, underSpell(key), near(key, ["distant", "close"])];

const READY_GIVES = [
  { value: "power", label: "Increased damage and healing" }, { value: "cast_time", label: "Reduced cast time" }, { value: "splash", label: "Also hits those near" },
  { value: "slow", label: "Also slows" }, { value: "cost", label: "Reduced cost" }, { value: "range", label: "Increased range" }, { value: "cooldown", label: "Reduced cooldown" },
];

export const READY_KINDS: ReadonlySet<string> = new Set([...READY_GIVES.map((g) => g.value), "walk", "stacks"]);

/** Effects of a spell that a talent cannot add to one: they decide what the spell is. */
const OWN_ONLY = new Set([
  "condition", "spend_resource", "strikes", "echo", "vanish", "feign_death", "visual", "crowd", "health_cost", "way_back", "corpse", "line", "follows", "trap",
  "sips", "minion", "burst_minion", "dot_when", "dot_holds", "joins", "bursts", "trail", "wall", "gather", "channel", "on_cast", "closed_in", "rift", "grows", "returns",
  "shelters", "tether", "blows_up", "solid", "only_casts", "ends_again", "collects", "river", "binds", "hurls", "mirrors", "takes_over", "ticks_sooner", "keeps_going", "becomes", "bottles_dots", "minions_leap", "promotes", "rides", "deaths", "holds_on", "health_damage",
]);
/** Of these a talent can add one all the same: they change how a spell goes, not what it is. */
const STILL_ADDED = new Set(["crowd", "dot_when", "dot_holds", "grows", "returns", "joins"]);

/** What has to be so of a target for an effect to happen to it. */
const whenFields: EffectFieldRule[] = [
  { key: "when", kind: "choice", label: "When", hint: "What the target has to be for it to happen.", initial: "", options: [{ value: "", label: "Always" }, ...TARGET_STATES, { value: "near_my_dot", label: "Near an enemy under the caster's damage over time" }] },
  { ...threshold, whenOption: { key: "when", values: ["low_health", "high_health"] } },
  underSpell("when"),
  near("when", ["near_my_dot", "distant", "close"]),
];
const once: EffectFieldRule = { key: "once", kind: "flag", label: "Only the first time", hint: "For a spell whose area stays: only when somebody is caught in it for the first time.", initial: false };

/** Whom another spell lands on, for a rule that makes one land: `key` has one of `values` then. */
const LANDS_ON = [
  { value: "target", label: "The target" }, { value: "around", label: "Enemies near the target" }, { value: "dotted", label: "Enemies near under the character's damage over time" }, { value: "near", label: "Enemies near the character" }, { value: "caster", label: "The character" },
  { value: "party", label: "The party near the character" }, { value: "lowest", label: "The one of the party near who is hurt most" },
];

const SPELL_EFFECTS: EffectTypeRule[] = [
  { type: "damage_over_time", label: "Damage over time", summary: "Hurts the target every tick.", fields: periodic("Damage") },
  { type: "heal_over_time", label: "Heal over time", summary: "Heals the target every tick.", fields: periodic("Healing") },
  {
    type: "absorbtion", label: "Absorb shield", summary: "A shield that soaks up damage before health is touched.",
    fields: [
      { key: "value", label: "Absorbs", hint: "Damage soaked up before it breaks. Never more than the target's max health.", min: 1, max: 1000000, decimals: 0, initial: 50 },
      seconds("Duration (seconds)", "0 lasts until it is used up, and is then not shown on the buff bar.", 0, 8),
      targetParticles,
    ],
  },
  {
    type: "stun", label: "Stun", summary: "The target cannot move or cast.",
    fields: [seconds("Duration (seconds)", "How long the target is stunned.", 0.1, 3), once, targetParticles],
  },
  {
    type: "slow", label: "Slow", summary: "The target moves slower. The strongest slow on a target wins.",
    fields: [
      { key: "value", label: "Slow %", hint: "50 halves movement speed.", min: 1, max: 99, decimals: 0, initial: 50 },
      { key: "most", label: "Adds up to %", hint: "Each hit adds the slow again, up to this. 0: it does not add up.", min: 0, max: 99, decimals: 0, initial: 0, optional: true },
      seconds("Duration (seconds)", "How long the target is slowed.", 0.1, 5),
      once,
      targetParticles,
    ],
  },
  {
    type: "vanish", label: "Vanish", summary: "Hides the target from everyone but admins and their party. Damage or a hostile cast breaks it.",
    fields: [seconds("Duration (seconds)", "0 lasts until it is broken.", 0, 0), targetParticles],
  },
  {
    type: "interrupt", label: "Interrupt", summary: "Stops a cast in progress and locks the target's spells.",
    fields: [seconds("Lockout (seconds)", "How long their spells stay locked. 0 uses 3 seconds.", 0, 3)],
  },
  {
    type: "visual", label: "Visual only", summary: "Plays particles on the target, or changes how they look. No effect on the game.",
    fields: [
      seconds("Duration (seconds)", "How long it shows.", 0.1, 5), targetParticles,
      { key: "body_color", kind: "color", label: "Color of the body", hint: "The target is colored all over. Without one they keep their own colors.", initial: "" },
      { key: "body_strength", label: "Strength of the color (%)", hint: "At 100 nothing is left of their own colors, only the light and dark of them.", min: 0, max: 100, decimals: 0, initial: 0 },
      { key: "body_transparency", label: "Transparency (%)", hint: "0 is solid. 50 shows half of what is behind them.", min: 0, max: TRANSPARENCY_MAX, decimals: 0, initial: 0 },
      { key: "body_edge", kind: "color", label: "Color of the edge", hint: "A soft edge around the target. A dark color makes it smoke, a light one a glow.", initial: "" },
      { key: "body_edge_strength", label: "Strength of the edge (%)", hint: "How much the edge covers what is behind it.", min: 0, max: 100, decimals: 0, initial: 0 },
      { key: "body_flames", kind: "color", label: "Color of the flames", hint: "Ragged smoke that rises off the lower body.", initial: "" },
      { key: "body_flames_light", kind: "color", label: "Color of the streaks", hint: "The lit streaks in the flames. They shine at night.", initial: "" },
      { key: "body_flames_light2", kind: "color", label: "Second color of the streaks", hint: "Some of the streaks have this one.", initial: "" },
      { key: "body_flames_strength", label: "Strength of the flames (%)", hint: "How much the flames cover what is behind them.", min: 0, max: 100, decimals: 0, initial: 0 },
      { key: "body_eyes", kind: "color", label: "Color of the eyes", hint: "The eyes burn in it, with wisps that rise off them. They shine at night.", initial: "" },
      { key: "body_eyes_strength", label: "Strength of the eyes (%)", hint: "How strongly the eyes burn.", min: 0, max: 100, decimals: 0, initial: 0 },
    ],
  },
  {
    type: "taunt", label: "Taunt", summary: "Forces a creature to attack the caster. Does nothing to players.",
    fields: [
      seconds("Duration (seconds)", "How long the creature is forced onto the caster. 0 uses 3 seconds.", 0, 3),
      { key: "value", label: "Threat lead %", hint: "How far above everyone else's threat the caster is put, so the creature stays on them afterwards. 0 only matches the highest.", min: 0, max: 1000, decimals: 0, initial: 0 },
    ],
  },
  {
    type: "feign_death", label: "Feign death", summary: "The caster drops off the threat list of every creature they are fighting. Higher-level creatures can resist.",
    fields: [],
  },
  {
    type: "lose_target", label: "Enemies lose their target", summary: "Enemy players near the caster no longer have them as their target.",
    fields: [radius("How near they are.", 600)],
  },
  {
    type: "threat", label: "Threat change", summary: "Changes the caster's threat: on the creature hit, or on every creature they are fighting when cast on themself.",
    fields: [{ key: "value", label: "Threat %", hint: "-50 halves the caster's threat, -100 clears it, 100 doubles it.", min: -100, max: 1000, decimals: 0, initial: -50 }],
  },
  {
    type: "gain_resource", label: "Fill the resource", summary: "The caster gets this much of their subclass's resource. Does nothing for a caster without one.",
    fields: [{ key: "value", label: "Amount", hint: "How much they get for each cast.", min: 1, max: 1000, decimals: 0, initial: 1 }],
  },
  {
    type: "spend_resource", label: "Spend the resource", summary: "Uses up all of the caster's resource. The spell has its full effect with all of it, and is reduced by the share that is missing.",
    fields: [{ key: "value", label: "Least needed", hint: "With less than this the spell cannot be cast.", min: 1, max: 1000, decimals: 0, initial: 1 }],
  },
  {
    type: "condition", label: "Increased on a target that is", summary: "More damage or healing on a target in a state.", repeatable: "state",
    fields: [
      { key: "state", kind: "choice", label: "State", hint: "What the target has to be. Lost health counts by how much of it is gone: at none left the change is whole.", options: [
        ...TARGET_STATES, { value: "each_dot", label: "For each of the caster's damage over time on it" }, { value: "lost_health", label: "The more health it has lost" }, { value: "each_harm", label: "For each harmful effect on it" },
      ], initial: "slowed" },
      ...stateFields("state"),
      percent("Increased by %", "100 doubles the damage or healing. 0 changes nothing: for a spell that only works on such targets.", 0, 1000, 100),
      { key: "most", label: "That count at most", hint: "0: all of them.", min: 0, max: 100, decimals: 0, initial: 0, optional: true, whenOption: { key: "state", values: ["each_dot", "each_harm"] } },
      { key: "required", kind: "flag", label: "Only on such targets", hint: "Every other target is left alone.", initial: false },
      { key: "consume", kind: "flag", label: "Ends the state", hint: "The slow, the stun or the damage over time is over once the spell has hit.", initial: false },
    ],
  },
  {
    type: "drain", label: "Drain", summary: "Heals the caster by a share of the damage dealt, or of the healing done to someone else.",
    fields: [percent("Share of it %", "50 heals the caster by half of what the spell took or healed.", 1, 1000, 50)],
  },
  {
    type: "modifier", label: "Change a stat for a time", repeatable: "stat", repeatableBy: "who",
    summary: "Raises or lowers something about the target for a time. On a spell that harms, a change for the better goes to the caster instead.",
    fields: [
      { key: "stat", kind: "choice", label: "What changes", hint: "Add the effect again to change something else with the same spell.", options: MODIFIER_STATS.map((s) => ({ value: s.key, label: s.label })), initial: "damage_dealt" },
      { ...percent("By %", "20 is a fifth more, -20 a fifth less.", -100, 1000, 20), whenOption: { key: "stat", values: MODIFIER_STATS.filter((s) => !s.flag).map((s) => s.key) } },
      seconds("Duration (seconds)", "How long it lasts. Casting it again restarts the timer.", 0.1, 10),
      { key: "who", kind: "choice", label: "Who gets it", hint: "Inside: for a spell whose area stays, they have it while they stand there.", initial: "", options: [
        { value: "", label: "The target" }, { value: "caster", label: "The caster" }, { value: "inside", label: "The caster, inside the area" }, { value: "party", label: "The caster and their party, inside the area" },
      ] },
      { key: "most", label: "Adds up to (times)", hint: "Given again while it lasts, it adds up, to so many times the change. 0: it only starts anew.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      targetParticles,
    ],
  },
  {
    type: "splash", label: "Splash", summary: "The spell also reaches those around the target: enemies for one that harms, the party for one that helps.",
    fields: [
      radius("How far from the target.", 120), percent("Share of it %", "100 hits the others as hard as the target.", 1, 1000, 50),
      { key: "count", label: "How many", hint: "The nearest first. 0: all of them.", min: 0, max: 50, decimals: 0, initial: 0, optional: true },
      { key: "carries", kind: "flag", label: "With its other effects", hint: "The others also get what the spell leaves on a target. Damage and healing over time are worth the share, the rest is the same.", initial: false },
      { key: "alone", label: "If nobody is near %", hint: "The target itself is hit again for this share when there is nobody else to reach. 0: it is not.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "again", label: "Hits again", summary: "A moment later the spell hits the same target, or the same area, once more.",
    fields: [
      percent("Share of it %", "50 hits half as hard the second time.", 1, 1000, 25),
      { key: "delay", label: "After (seconds)", hint: "How long until then.", min: 0.1, max: 30, decimals: 2, initial: 1 },
      { key: "only_alone", kind: "flag", label: "Only when alone", hint: "Not when another enemy stands near the target.", initial: false },
      { ...radius("How near another enemy has to be to count.", 250), whenOption: { key: "only_alone", values: ["true"] } },
    ],
  },
  {
    type: "also_cast", label: "Adds another spell", summary: "The target also gets a share of another spell the caster knows: its damage or healing, and what it does over time.",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank. The highest rank the caster knows is used.", initial: "" },
      percent("Share of it %", "50 adds half of the other spell.", 1, 1000, 50),
      { key: "stacks", label: "Stacks at once", hint: "For damage or healing over time that stacks. 0: as many as the other spell gives.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      { key: "sealed", label: "Cannot be removed for (seconds)", hint: "Nothing takes its damage over time off a player before that. 0: it can be removed.", min: 0, max: 3600, decimals: 2, initial: 0, optional: true },
      { key: "radius", label: "Also those near (px)", hint: "Enemies this near to the target get it too. 0: only the target.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
      { key: "count", label: "How many of them", hint: "The nearest first. 0: all of them.", min: 0, max: 50, decimals: 0, initial: 0, optional: true },
      { key: "skip", kind: "flag", label: "Not the target itself", hint: "Only those near it.", initial: false },
    ],
  },
  {
    type: "overheal", label: "Healing over full health shields", summary: "What the spell heals beyond full health becomes a shield.",
    fields: [
      percent("At most, % of health", "The shield never holds more than this share of the healed one's most health.", 1, 100, 10),
      seconds("Duration (seconds)", "How long the shield holds.", 0.1, 10),
      { key: "more", label: "Increased by %", hint: "The shield is so much more than the healing that was too much, and can hold as much more.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "ready_spell", label: "Readies a spell", summary: "The caster's next casts of a spell are better for a time.", repeatable: "gives",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank. Any rank of it is better. Without one: every spell that harms.", initial: "", optional: true },
      { key: "gives", kind: "choice", label: "How", hint: "What is better about it.", initial: "power", options: READY_GIVES },
      percent("By %", "How much the damage and healing are increased, the cast time is reduced, or the target is slowed. For a splash: the share the others get. Less than 0 reduces the damage and healing.", -100, 1000, 25),
      { key: "seconds", label: "Slowed for (seconds)", hint: "How long the one it hits is slowed.", min: 0.1, max: 60, decimals: 2, initial: 4, whenOption: { key: "gives", values: ["slow"] } },
      { ...radius("How far from the target.", 150), whenOption: { key: "gives", values: ["splash"] } },
      { key: "alone", label: "If nobody is near %", hint: "The target itself is hit again for this share when there is nobody else to reach.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true, whenOption: { key: "gives", values: ["splash"] } },
      { key: "same_target", kind: "flag", label: "Only on this target", hint: "Casts at anyone else are as usual.", initial: false },
      { key: "count", label: "Casts", hint: "How many casts it is for. 0: all until the time is over.", min: 0, max: 100, decimals: 0, initial: 1 },
      seconds("Duration (seconds)", "What is not used up by then is lost.", 0.1, 10),
    ],
  },
  {
    type: "on_break", label: "When the shield breaks", summary: "For a spell with an absorb shield: something happens once damage has used it up.", repeatable: "does",
    fields: [
      { key: "does", kind: "choice", label: "What happens", hint: "To or around the one who had the shield.", initial: "slow", options: [
        { value: "slow", label: "Enemies near are slowed" }, { value: "cast_time", label: "The next cast is faster" }, { value: "heal", label: "Healed by a share of health" },
      ] },
      percent("By %", "How much slower, how much faster, or of the most health.", 1, 100, 40),
      { ...seconds("Duration (seconds)", "How long the slow lasts, or how long the faster cast can be waited with.", 0.1, 3), whenOption: { key: "does", values: ["slow", "cast_time"] } },
      { ...radius("How near the enemies have to be.", 200), whenOption: { key: "does", values: ["slow"] } },
    ],
  },
  {
    type: "chain", label: "Chain", summary: "Jumps from the target to the nearest enemy in the fight, and on from there. Nobody is hit twice.",
    fields: [
      { key: "count", label: "Jumps", hint: "How many more enemies it can hit.", min: 1, max: 20, decimals: 0, initial: 3 },
      radius("How far it can jump.", 200),
      percent("Reduced by % for each jump", "20 takes a fifth off at every jump.", 0, 100, 20),
    ],
  },
  {
    type: "strikes", label: "Many strikes", summary: "The spell falls apart into strikes of the same size, dealt in turn to the target and the enemies in the fight near it. One that heals goes to whoever of the party is hurt most, each time anew.",
    fields: [
      { key: "count", label: "Strikes", hint: "0: one for each of the resource the spell used up.", min: 0, max: 50, decimals: 0, initial: 0 },
      radius("How far from the target the others can be.", 200),
    ],
  },
  {
    type: "spread_dots", label: "Spread damage over time", summary: "Puts the caster's damage over time on the target on every enemy in the fight near it too.",
    fields: [radius("How far from the target.", 200)],
  },
  {
    type: "jump_on_death", label: "Jump on death", summary: "When a creature dies with this spell's damage over time on it, what is left of it goes to the nearest enemy in the fight.",
    fields: [radius("How far it can jump.", 250)],
  },
  {
    type: "detonate", label: "Set off damage over time", summary: "Ends the caster's damage over time on the target, and adds the damage it had left to the hit.",
    fields: [
      percent("Share of what was left %", "100 deals all of it at once.", 1, 1000, 100),
      { key: "keeps", kind: "flag", label: "Without ending it", hint: "The damage over time goes on as if nothing had happened.", initial: false },
    ],
  },
  {
    type: "extend", label: "Extend what is on the target", summary: "What the caster's spells left on the target lasts longer.", repeatable: "what",
    fields: [
      { key: "what", kind: "choice", label: "What", hint: "Only what is the caster's own.", initial: "dot", options: [
        { value: "dot", label: "Damage over time" }, { value: "slow", label: "Slows" }, { value: "all", label: "Everything harmful" }, { value: "hot", label: "Heals over time" }, { value: "link", label: "Links to the caster" },
      ] },
      { key: "value", label: "By (seconds)", hint: "How much longer it lasts.", min: 0, max: 600, decimals: 2, initial: 1 },
      { key: "each", kind: "flag", label: "For each of the resource used up", hint: "For a spell that spends the resource: that many times as much.", initial: false },
      { key: "restart", kind: "flag", label: "Starts it over", hint: "It has its whole duration again first.", initial: false },
    ],
  },
  {
    type: "dot_holds", label: "Damage over time does not run out", summary: "The spell's damage over time stays for as long as its target is low on health.",
    fields: [{ ...threshold, whenOption: undefined }],
  },
  {
    type: "sure_crits", label: "Hits become critical", summary: "The caster's next hits on the target are critical hits.",
    fields: [{ key: "count", label: "Hits", hint: "How many hits.", min: 1, max: 100, decimals: 0, initial: 3 }, seconds("Duration (seconds)", "What is not used up by then is lost.", 0.1, 8), targetParticles],
  },
  {
    type: "doll", label: "Bound to a doll", summary: "A share of the damage the caster deals to others is dealt to the target too.",
    fields: [percent("Share of it %", "25 adds a quarter of it.", 1, 1000, 25), seconds("Duration (seconds)", "How long it lasts.", 0.1, 8), targetParticles],
  },
  {
    type: "burst_area", label: "Sets off an area", summary: "The caster's area of another spell deals what it has left at once, where the spell hits it, and is gone.",
    fields: [{ key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" }, percent("Share of what was left %", "100 deals all of it.", 1, 1000, 100)],
  },
  {
    type: "joins", label: "Joins another spell", summary: "For a time, each cast of a spell of the caster's also gives its target a second one.",
    fields: [
      { key: "spell", kind: "spell", label: "Each cast of", hint: "Its first rank.", initial: "" }, { key: "cast", kind: "spell", label: "Also gives", hint: "Its first rank. The caster has to know it.", initial: "" },
      percent("Share of it %", "100 is the whole spell.", 1, 1000, 100),
      { key: "radius", label: "Also those near (px)", hint: "Enemies this near to the target get it too. 0: only the target.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
      { key: "count", label: "Casts", hint: "It is used up after so many. 0: no limit.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 12),
    ],
  },
  {
    type: "gather", label: "Gathers strikes", summary: "For a time, each cast of a spell of the caster's adds a strike that waits. When the time is over they all strike whoever that spell hit last.",
    fields: [
      { key: "spell", kind: "spell", label: "Each cast of", hint: "Its first rank.", initial: "" }, { key: "cast", kind: "spell", label: "Each strike is a share of", hint: "A spell of the caster's.", initial: "" },
      percent("Share of it %", "What one strike is worth.", 1, 1000, 50),
      { key: "most", label: "At most", hint: "How many can wait.", min: 1, max: 50, decimals: 0, initial: 5 },
      seconds("Duration (seconds)", "When they strike.", 0.1, 10),
    ],
  },
  {
    type: "channel", label: "Comes again and again", summary: "The spell lands once, and anew every so often while the caster keeps casting it. An interrupt or a stun ends it, and so does a step unless it can be cast while walking.",
    fields: [seconds("Duration (seconds)", "How long the caster keeps casting.", 0.2, 4), { key: "interval", label: "Every (seconds)", hint: "Seconds between two hits.", min: 0.2, max: 60, decimals: 2, initial: 0.5 }],
  },
  {
    type: "holds_on", label: "Holds on to the target", summary: "For a spell that comes again and again: the caster goes where the target goes.",
    fields: [],
  },
  {
    type: "bursts", label: "Bursts at its end", summary: "For a spell whose area stays: it does nothing until its time is over. Then it hits everyone in it, once.",
    fields: [
      { key: "cast", kind: "spell", label: "Set off early by", hint: "A spell of the caster's that hits it. Without one it always waits for its time.", initial: "", optional: true },
      { key: "value", label: "Then increased by %", hint: "100 doubles it when that spell sets it off.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "trail", label: "Leaves a trail", summary: "For a spell with a step whose area stays: the area is the way the caster went. The radius of the spell is how wide it is to each side.",
    fields: [],
  },
  {
    type: "wall", label: "A wall", summary: "For a spell whose area stays: it is a line across the caster's aim. The spell hits whoever crosses it, not those who stand in it.",
    fields: [
      { key: "value", label: "Length (px)", hint: "How long it is. The spell's radius is how thick it is to each side.", min: 10, max: 2000, decimals: 0, initial: 400 },
      { key: "every", label: "At most every (seconds)", hint: "For each who crosses it.", min: 0.5, max: 60, decimals: 2, initial: 2 },
    ],
  },
  {
    type: "on_cast", label: "Waits for a cast", summary: "For a spell whose area stays: it does nothing by itself. What it leaves on a target lands on an enemy in it that casts a spell, once for each.",
    fields: [],
  },
  {
    type: "closed_in", label: "Closes in", summary: "For a spell whose area stays: enemies in it cannot target anyone outside of it.",
    fields: [],
  },
  {
    type: "rift", label: "Opens a passage", summary: "For a spell whose area stays: a second one opens where the caster stands. The caster and their party go from one to the other by walking into it.",
    fields: [],
  },
  {
    type: "grows", label: "Stronger each time", summary: "For a spell whose area stays: each hit makes the next one on the same target stronger.",
    fields: [percent("Increased by %", "For each hit before.", 1, 1000, 10), { key: "most", label: "Hits that count", hint: "It does not grow any more after so many.", min: 1, max: 100, decimals: 0, initial: 5 }],
  },
  {
    type: "returns", label: "The shield strikes back", summary: "A share of what the spell's absorb shield takes is dealt to the attacker.",
    fields: [percent("Share of it %", "15 gives back about a seventh.", 1, 1000, 15)],
  },
  {
    type: "echo", label: "Echo", summary: "For a ground spell that stays: each time the caster casts the named spell, every enemy in the area is hit as well.",
    fields: [
      { key: "spell", kind: "spell", label: "Spell", hint: "The spell that sets it off. Any rank of it does.", initial: "" },
      percent("Share of its damage %", "50 hits those in the area half as hard.", 1, 1000, 50),
    ],
  },
  {
    type: "cleanse", label: "Cleanse", summary: "Takes harmful effects off the target.", repeatable: "only",
    fields: [
      { key: "count", label: "How many", hint: "The ones with the longest left go first.", min: 1, max: 20, decimals: 0, initial: 1 },
      { key: "only", kind: "choice", label: "Which", hint: "Everything else is left on the target.", initial: "", options: [
        { value: "", label: "Any" }, { value: "slow", label: "Slows" }, { value: "stun", label: "Stuns" }, { value: "dot", label: "Damage over time" }, { value: "modifier", label: "Changed stats" },
      ] },
      { key: "who", kind: "choice", label: "Who", hint: "From whom they are taken.", initial: "", options: [{ value: "", label: "The target" }, { value: "caster", label: "The caster" }] },
      { key: "stronger", label: "If it removed any, increased by %", hint: "Increases the spell's own healing when something was removed.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true },
      { key: "throws", label: "Thrown at an enemy within (px)", hint: "What was taken off goes to the nearest enemy that close. 0: it is gone.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "heal_when_hit", label: "Heal when hit", summary: "The next hits on the target each heal it.",
    fields: [
      { key: "value", label: "Healing for each hit", hint: "Grows with the caster's level and Healing as a heal does.", min: 1, max: 100000, decimals: 0, initial: 20 },
      { key: "count", label: "Hits", hint: "How many hits it answers before it is used up.", min: 1, max: 100, decimals: 0, initial: 3 },
      seconds("Duration (seconds)", "What is not used up by then is lost.", 0.1, 15),
      targetParticles,
    ],
  },
  {
    type: "step", label: "Step", summary: "The caster is somewhere else at once. Walls stop it.",
    fields: [
      { key: "value", label: "Distance (px)", hint: "How far at most.", min: 1, max: 2000, decimals: 0, initial: 300 },
      { key: "to", kind: "choice", label: "Where to", hint: "Straight ahead is the way the caster faces.", initial: "", options: [{ value: "", label: "Straight ahead" }, { value: "backward", label: "Backward" }, { value: "target", label: "Beside the target" }, { value: "behind", label: "Behind the target" }, { value: "swap", label: "Where the target is, and the target where the caster was" }] },
      { key: "passes", kind: "flag", label: "Hits those it passes", hint: "A spell around the caster or in a line lands from where they stood, not from where they are then.", initial: false, optional: true, whenOption: { key: "to", values: [""] } },
    ],
  },
  {
    type: "push", label: "Push or pull", summary: "Throws the target away. Walls stop it. Creatures immune to push and pull stay where they are.",
    fields: [
      { key: "value", label: "Distance (px)", hint: "Less than 0 pulls.", min: -2000, max: 2000, decimals: 0, initial: 150 },
      { key: "from", kind: "choice", label: "Away from", hint: "The spell's target: moves those a splash with its other effects reaches, and leaves the target where it is.", initial: "", options: [{ value: "", label: "The caster" }, { value: "target", label: "The spell's target" }] },
    ],
  },
  {
    type: "heal_percent", label: "Heal by a share of health", summary: "Heals the target by a share of its most health, on top of what the spell heals.",
    fields: [percent("Share of health %", "10 heals a tenth of its most health.", 1, 100, 10)],
  },
  {
    type: "heal_from_damage", label: "Heal back damage taken", summary: "Heals the target by a share of the damage it took a moment ago.",
    fields: [percent("Share of it %", "50 gives back half.", 1, 1000, 30), seconds("Looks back (seconds)", "Damage taken longer ago does not count.", 0.1, 5)],
  },
  {
    type: "health_cost", label: "Costs health", summary: "The caster pays with their health too. It never takes the last of it.",
    fields: [percent("Share of health %", "10 costs a tenth of the caster's most health.", 1, 99, 10)],
  },
  {
    type: "health_damage", label: "Damage from the health paid", summary: "For a spell that costs health: its damage is that health times this. Level and Damage add nothing to it.",
    fields: [percent("Of the health paid %", "200 is twice as much.", 1, 2000, 200)],
  },
  {
    type: "crowd", label: "Increased by how many it hits", summary: "For a spell that hits an area or falls apart into strikes.", repeatable: "how",
    fields: [
      { key: "how", kind: "choice", label: "How", hint: "Who is hit or healed for more.", initial: "others", options: [
        { value: "others", label: "Everyone after the first" }, { value: "each", label: "All, for each one after the first" }, { value: "few", label: "All, when they are one or two" }, { value: "hurt", label: "The one hurt most" },
        { value: "split", label: "All share it evenly" },
      ] },
      { ...percent("Increased by %", "20 is a fifth more.", 1, 1000, 15), whenOption: { key: "how", values: ["others", "each", "few", "hurt"] } },
    ],
  },
  {
    type: "dot_when", label: "Increased damage over time", summary: "The spell's damage over time deals more at the right moment.", repeatable: "moment",
    fields: [
      { key: "moment", kind: "choice", label: "When", hint: "Looked at for each tick.", initial: "late", options: [{ value: "late", label: "In its second half" }, { value: "walking", label: "While the target walks" }, { value: "healthy", label: "While the target is high on health" }, { value: "elsewhere", label: "While the target attacks someone else" }] },
      { ...threshold, label: "Above health %", hint: "How much of its health the target has at least.", initial: 80, whenOption: { key: "moment", values: ["healthy"] } },
      percent("Increased by %", "50 is half as much more.", 1, 1000, 50),
    ],
  },
  {
    type: "hasten_dots", label: "Faster damage over time", summary: "The caster's damage over time on the target ticks faster for a while. It does not end sooner.",
    fields: [percent("Faster by %", "100 ticks twice as often.", 1, 1000, 100), seconds("Duration (seconds)", "How long it lasts.", 0.1, 8), targetParticles],
  },
  {
    type: "carrier", label: "Carrier", summary: "For a while every enemy that comes near the target catches the caster's damage over time from it.",
    fields: [radius("How near they have to come.", 150), seconds("Duration (seconds)", "How long the target is a carrier.", 0.1, 8), targetParticles],
  },
  {
    type: "mark", label: "Mark", summary: "The target is under the spell for a time. By itself that does nothing: other effects can ask for it.",
    fields: [seconds("Duration (seconds)", "How long it lasts.", 0.1, 10), targetParticles],
  },
  {
    type: "death_resource", label: "Death fills the resource", summary: "When the target dies under the spell's damage over time, the caster gets some of their subclass's resource.",
    fields: [{ key: "value", label: "Amount", hint: "How much they get.", min: 1, max: 1000, decimals: 0, initial: 1 }],
  },
  {
    type: "kill_resets", label: "Ready again after a kill", summary: "When the spell kills its target, it can be cast again at once.",
    fields: [],
  },
  {
    type: "later", label: "Strikes later", summary: "Another spell lands on the target when the time is over, wherever it is then.",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" },
      percent("Share of it %", "100 is the whole spell.", 1, 1000, 100), seconds("After (seconds)", "How long the target has.", 0.5, 6),
      { key: "behind", kind: "flag", label: "The caster appears behind the target", hint: "Right before the spell lands. Walls stop it.", initial: false }, targetParticles,
    ],
  },
  {
    type: "sooner", label: "Reduces a cooldown", summary: "What is left of the cooldown of another spell of the caster's gets less.", repeatable: "cast",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" },
      { key: "value", label: "By (seconds)", hint: "What is left after that still has to pass.", min: 0.1, max: 3600, decimals: 1, initial: 10 },
    ],
  },
  {
    type: "flee", label: "Makes flee", summary: "Creatures run away from the caster for a time. Players are pushed away instead.",
    fields: [
      seconds("Duration (seconds)", "How long creatures run.", 0.1, 2),
      { key: "value", label: "Pushes players (px)", hint: "Players cannot be made to run: they are pushed this far. 0: nothing happens to them.", min: 0, max: 1000, decimals: 0, initial: 120, optional: true },
    ],
  },
  {
    type: "delay_damage", label: "Put damage off", summary: "A share of the damage the target takes does not land at once: it comes in even parts afterwards. It can kill.",
    fields: [
      percent("Share put off %", "50 puts half of it off.", 1, 100, 50), seconds("Duration (seconds)", "How long hits are put off.", 0.1, 5),
      { key: "over", label: "Comes over (seconds)", hint: "How long it takes until all of it has come.", min: 1, max: 600, decimals: 0, initial: 10 },
      { key: "gone", label: "Never comes %", hint: "So much of what was put off is forgiven.", min: 0, max: 100, decimals: 1, initial: 0, optional: true }, targetParticles,
    ],
  },
  {
    type: "debt", label: "Written down, paid at once", summary: "A share of the damage the caster deals to the target is added up. When the time is over it is dealt at once. A splash of the spell reaches those near then.",
    fields: [percent("Share of it %", "25 adds a quarter on top.", 1, 1000, 25), seconds("Duration (seconds)", "When it is paid.", 0.1, 8), targetParticles],
  },
  {
    type: "heal_below", label: "Heal in need", summary: "The target carries a heal that works by itself the moment its health falls too low. A splash of the spell reaches those near then.",
    fields: [
      { key: "value", label: "Healing", hint: "Grows with the caster's level and Healing as a heal does.", min: 1, max: 100000, decimals: 0, initial: 50 },
      { key: "below", label: "Below health %", hint: "When it works.", min: 1, max: 99, decimals: 0, initial: 50 },
      seconds("Duration (seconds)", "What is not used by then is lost.", 0.1, 30),
      { key: "hops", label: "Moves on (times)", hint: "Each time it heals, it goes to the party member with the lowest health.", min: 0, max: 20, decimals: 0, initial: 0, optional: true },
      { key: "reach", label: "Moves how far (px)", hint: "How far away the next one can be.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
      { key: "unused", label: "Not used, worth %", hint: "When its time runs out and it never healed, the target gets this share of it.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      { key: "second", label: "A second one, worth %", hint: "One more can be carried with the first, for this share of it. 0: only one.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      targetParticles,
    ],
  },
  {
    type: "struck", label: "Answers whoever strikes", summary: "For a time, whoever strikes the target gets a spell of the caster's back.",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "The caster does not have to know it.", initial: "" }, percent("Share of it %", "100 is the whole spell.", 1, 1000, 100),
      { key: "every", label: "At most every (seconds)", hint: "For each attacker. 0: for each blow.", min: 0, max: 60, decimals: 2, initial: 1 },
      { key: "count", label: "Answers", hint: "It is used up after so many. 0: no limit.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 10), targetParticles,
    ],
  },
  {
    type: "mirrors", label: "Gives damage back", summary: "For a time, whoever strikes the target takes a share of the damage of the blow.",
    fields: [
      percent("Share of it %", "100 is as much as the blow.", 1, 1000, 100), { key: "players", label: "Of that, players %", hint: "Players take only this much of it.", min: 0, max: 100, decimals: 0, initial: 30 },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 6), targetParticles,
    ],
  },
  {
    type: "link", label: "Link to the caster", summary: "The target takes a share of the damage the caster takes. The caster takes no less for it.",
    fields: [percent("Share of it %", "20 passes on a fifth.", 1, 1000, 15), seconds("Duration (seconds)", "How long it lasts.", 0.1, 10), targetParticles],
  },
  {
    type: "binds", label: "Binds linked enemies", summary: "Every enemy linked to the caster is bound to the others: a share of the damage one of them takes is dealt to the rest.",
    fields: [percent("Share of it %", "20 passes on a fifth.", 1, 1000, 20), seconds("Duration (seconds)", "How long it lasts.", 0.1, 6)],
  },
  {
    type: "takes_over", label: "Takes over harm", summary: "Every harmful effect on the target goes to the caster instead.",
    fields: [{ ...percent("Heals by % for each", "Of the caster's most health, for each effect taken. 0: it does not heal.", 0, 100, 5) }],
  },
  {
    type: "keeps_dots", label: "Damage over time goes on", summary: "While the caster stays near the target, their damage over time on it does not run out.",
    fields: [radius("How near the caster has to be.", 600), seconds("Duration (seconds)", "How long it lasts.", 0.1, 12), targetParticles],
  },
  {
    type: "ticks_sooner", label: "Damage over time reduces cooldowns", summary: "For a time, each time the caster's damage over time hits, the cooldowns of their subclass's other spells are reduced.",
    fields: [{ key: "value", label: "By (seconds)", hint: "Each time it hits.", min: 0.05, max: 60, decimals: 2, initial: 0.5 }, seconds("Duration (seconds)", "How long it lasts.", 0.1, 8), targetParticles],
  },
  {
    type: "keeps_going", label: "Keeps a spell going", summary: "For a time, another spell on the caster does not end while they deal damage, but the damage they take grows.",
    fields: [
      { key: "spell", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" }, percent("More damage taken each second %", "It adds up.", 0, 100, 2),
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 12), targetParticles,
    ],
  },
  {
    type: "hurls", label: "Throws an enemy there", summary: "For a spell aimed at the ground: the enemy the caster fights, or the nearest one, is thrown to the spot first. One that cannot be moved is hit where it stands.",
    fields: [radius("How near to the caster the enemy has to be.", 150)],
  },
  {
    type: "share_damage", label: "Share damage", summary: "For a time others take a part of the damage the target takes, and the target that much less. Without any of them nothing happens.",
    fields: [
      { key: "with", kind: "choice", label: "Who takes it", hint: "Linked enemies each take the share. Minions split it between them.", initial: "minions", options: [{ value: "minions", label: "The caster's minions" }, { value: "linked", label: "Enemies linked to the caster" }, { value: "party", label: "Everyone under the same cast, in equal parts" }, { value: "caster", label: "The caster" }] },
      percent("Share of it %", "50 is half.", 1, 100, 50),
      { key: "of", kind: "spell", label: "Only minions of", hint: "The spell that called them. Without one: all of them.", initial: "", optional: true, whenOption: { key: "with", values: ["minions"] } },
      { key: "count", label: "For so many hits", hint: "It is over after them. 0: as long as it lasts.", min: 0, max: 100, decimals: 0, initial: 0, optional: true, whenOption: { key: "with", values: ["caster"] } },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 8), targetParticles,
    ],
  },
  {
    type: "shorter_next", label: "Shortens the next harm", summary: "The next harmful effect on the target lasts less long.",
    fields: [percent("Shorter by %", "50 halves it.", 1, 100, 50), seconds("Duration (seconds)", "What is not used by then is lost.", 0.1, 15), targetParticles],
  },
  {
    type: "dispel", label: "Take off help", summary: "Takes helpful effects off the target: shields, healing over time, changed stats.",
    fields: [
      { key: "count", label: "How many", hint: "The ones with the longest left go first.", min: 1, max: 20, decimals: 0, initial: 1 },
      { key: "only", kind: "choice", label: "Of which kind", hint: "Any of them, or only shields.", initial: "", optional: true, options: [{ value: "", label: "Any" }, { value: "shield", label: "Shields" }] },
    ],
  },
  {
    type: "bottles_dots", label: "Bottles damage over time", summary: "Takes the caster's damage over time of one spell off the target. The next cast of that spell puts all of it on its target.",
    fields: [
      { key: "cast", kind: "spell", label: "Of which spell", hint: "Its first rank.", initial: "" },
      { key: "most", label: "Stacks at most", hint: "The next target can hold more stacks than the spell allows, up to this.", min: 1, max: 100, decimals: 0, initial: 10 },
      seconds("Duration (seconds)", "What is not used by then is lost.", 0.1, 20), targetParticles,
    ],
  },
  {
    type: "counts_as", label: "Counts as another spell", summary: "The target counts as under another spell of the caster's too.",
    fields: [{ key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" }, seconds("Duration (seconds)", "How long it counts.", 0.1, 10)],
  },
  {
    type: "afterwards", label: "Afterwards", summary: "When the time is over, a stat of the target changes for a time.",
    fields: [
      seconds("After (seconds)", "When it comes.", 0.1, 10),
      { key: "stat", kind: "choice", label: "What changes", hint: "After that time.", options: MODIFIER_STATS.map((s) => ({ value: s.key, label: s.label })), initial: "move_speed" },
      { ...percent("By %", "20 is a fifth more, -20 a fifth less.", -100, 1000, -10), whenOption: { key: "stat", values: MODIFIER_STATS.filter((s) => !s.flag).map((s) => s.key) } },
      { key: "lasts", label: "For (seconds)", hint: "How long it is changed then.", min: 0.1, max: 3600, decimals: 2, initial: 5 },
    ],
  },
  {
    type: "also_lands", label: "Another spell lands too", summary: "Another spell of the caster's lands with it, on the target or on others. One that nobody learns lands with all of its effects.", repeatable: "cast", repeatableBy: "to",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" },
      { key: "to", kind: "choice", label: "On whom", hint: "Near the caster is where they stood when they cast it.", options: LANDS_ON, initial: "near" },
      { key: "radius", label: "How near (px)", hint: "For those near.", min: 0, max: 2000, decimals: 0, initial: 160, optional: true },
      { key: "count", label: "How many", hint: "The nearest first. 0: all of them.", min: 0, max: 50, decimals: 0, initial: 0, optional: true },
      percent("Share of it %", "100 is the whole spell.", 1, 1000, 100),
      { key: "one_of", kind: "flag", label: "One of several", hint: "Of all that have this, each cast picks one at random.", initial: false },
    ],
  },
  {
    type: "way_back", label: "Way back", summary: "The first cast marks where the caster stands. While the mark lasts the spell can be cast again: the caster is back there at once.",
    fields: [seconds("Duration (seconds)", "How long the mark lasts.", 1, 10), { key: "count", label: "Times back", hint: "How often the caster can be back there.", min: 1, max: 10, decimals: 0, initial: 1, optional: true }],
  },
  {
    type: "corpse", label: "Uses a corpse", summary: "Increases the spell with a corpse near the caster or the spot it is aimed at, or needs one.",
    fields: [
      percent("Increased by %", "50 is half as much more. 0 changes nothing: for a spell that only needs one.", 0, 1000, 50), radius("How near the corpse has to be.", 250),
      { key: "required", kind: "flag", label: "Only with one", hint: "Without a corpse the spell cannot be cast.", initial: false },
      { key: "below", label: "Or a target below health %", hint: "An enemy with less health than this does instead of a corpse. 0: only a corpse does.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "leaves", label: "Leaves something on the ground", summary: "Where the spell hits, a share of a spell stays on the ground. It is spread evenly over the time.",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its damage or healing is what the share is of. Without one: this spell.", initial: "", optional: true },
      percent("Share of it %", "In all, not each second. 0: it deals nothing.", 0, 1000, 25), radius("How wide it is.", 100), seconds("Duration (seconds)", "How long it stays.", 1, 4),
      { key: "slow", label: "Slows by %", hint: "Enemies in it are slower. 0: it does not slow.", min: 0, max: 99, decimals: 0, initial: 0, optional: true },
      { key: "whole", kind: "flag", label: "As the spell itself", hint: "Each second it does what the spell does in a second, for the share, and leaves what the spell leaves.", initial: false },
    ],
  },
  {
    type: "line", label: "In a line", summary: "The spell's area is a line that goes out from the caster, toward the target or the way they face. Its length is the spell's radius.",
    fields: [{ key: "value", label: "Width (px)", hint: "How wide the line is.", min: 10, max: 2000, decimals: 0, initial: 120 }],
  },
  {
    type: "follows", label: "Stays around the caster", summary: "For a spell whose area stays: it goes where the caster goes.",
    fields: [{ key: "every", label: "Works every (seconds)", hint: "0: each second.", min: 0, max: 60, decimals: 2, initial: 0, optional: true }],
  },
  {
    type: "drifts", label: "Drifts", summary: "For a spell whose area stays: it moves over the ground.",
    fields: [
      { key: "value", label: "Speed (px a second)", hint: "A character walks a few hundred.", min: 1, max: 1000, decimals: 0, initial: 40 },
      { key: "to", kind: "choice", label: "Which way", hint: "Forward is the way the caster faced.", initial: "", optional: true, options: [{ value: "", label: "Forward" }, { value: "enemy", label: "To the nearest enemy" }] },
    ],
  },
  {
    type: "becomes", label: "Turns into another area", summary: "For a spell whose area stays: when the caster casts a spell in its reach, it turns into the area of another.",
    fields: [
      { key: "cast", kind: "spell", label: "Set off by", hint: "Its first rank.", initial: "" },
      { key: "into", kind: "spell", label: "The area of", hint: "The caster does not have to know it.", initial: "" },
    ],
  },
  {
    type: "trap", label: "Lies in wait", summary: "For a spell whose area stays: it does nothing until an enemy walks into it. Then it hits everyone in it, once, and is gone.",
    fields: [{ key: "cast", kind: "spell", label: "Also set off by", hint: "A spell of the caster's. Casting it sets off every one of these in its reach. Without one: only an enemy does.", initial: "", optional: true }],
  },
  {
    type: "deaths", label: "Deaths set it off", summary: "For a spell whose area stays: it does nothing by itself. Each minion of the caster's and each enemy that dies in it sets off the spell's damage around that spot.",
    fields: [radius("How far each goes off around who died.", 140)],
  },
  {
    type: "sips", label: "Used up", summary: "For a spell whose area stays and heals: it heals only who is hurt, and is gone after so many heals.",
    fields: [{ key: "count", label: "Heals", hint: "How many there are.", min: 1, max: 100, decimals: 0, initial: 5 }],
  },
  {
    type: "minion", label: "Calls minions", summary: "Creatures fight for the caster for a time. They go where the caster goes and attack what the caster attacks.",
    fields: [
      { key: "creature", kind: "creature", label: "Creature", hint: "Its look, its attack speed and whether it fights from afar. Its health, damage, spells and loot do not count.", initial: "" },
      { key: "cast", kind: "spell", label: "Its attack is a share of", hint: "A spell of the caster's: its damage at the caster's level.", initial: "" },
      percent("Share of it %", "What one hit of a minion is worth.", 1, 1000, 20),
      { key: "health", label: "Health, % of the caster's", hint: "Of the caster's most health.", min: 1, max: 1000, decimals: 0, initial: 30 },
      { key: "count", label: "How many", hint: "For each cast.", min: 1, max: 20, decimals: 0, initial: 1 },
      { key: "most", label: "At most", hint: "Of this spell at a time: one more takes the place of the oldest.", min: 1, max: 20, decimals: 0, initial: 1 },
      seconds("Duration (seconds)", "How long they stay.", 1, 60),
      { key: "draws", kind: "flag", label: "Draws creatures", hint: "What it hits attacks it.", initial: false },
      { key: "stays", kind: "flag", label: "Stays in place", hint: "It does not follow the caster.", initial: false },
      { key: "lures", label: "Creatures near attack it (px)", hint: "It stands still and does not attack: creatures in a fight this near attack it. 0: it fights.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
      { key: "own", kind: "flag", label: "Only the caster's attackers", hint: "Of the creatures near, only those that attack the caster attack it instead.", initial: false, optional: true },
      { key: "body", kind: "flag", label: "Is the caster's body", hint: "The caster takes the damage done to it, whatever protects them, and is back where it stands once it is gone.", initial: false, optional: true },
      { key: "copy", kind: "flag", label: "Looks like the caster", hint: "An image of the caster instead of the creature's own look.", initial: false },
      { key: "size", label: "Larger by %", hint: "Than its creature is. Looks only.", min: 0, max: 300, decimals: 0, initial: 0, optional: true },
      { key: "uses", label: "Made of others", hint: "It uses up at most so many of the caster's other minions, and its share and health are percent of all they had. 0: it needs none.", min: 0, max: 20, decimals: 0, initial: 0, optional: true },
      { key: "grows", label: "Larger for each by %", hint: "For each one more it is made of. Looks only.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
    ],
  },
  {
    type: "command_minions", label: "Commands minions", summary: "The caster's minions attack the target.",
    fields: [{ ...percent("They hit it harder by %", "20 is a fifth more. 0: only the command.", 0, 1000, 0), optional: true }, seconds("Duration (seconds)", "How long they hit it harder.", 0.1, 6)],
  },
  {
    type: "minions_leap", label: "Minions leap", summary: "The caster's minions are beside the target at once and attack it, and each of them slows it. Without a minion the spell cannot be cast.",
    fields: [percent("Slower by % for each", "15 with three minions is 45. Never more than 90.", 1, 90, 15), seconds("Duration (seconds)", "How long the target is slowed.", 0.1, 3)],
  },
  {
    type: "promotes", label: "One leads the others", summary: "The minion nearest to the caster leads for a time: the others near it deal more damage. Without a minion the spell cannot be cast.",
    fields: [
      percent("Their damage goes up by %", "20 is a fifth more.", 1, 1000, 15), radius("How near they have to be.", 250), seconds("Duration (seconds)", "How long it leads. It does not go before that.", 1, 20),
      { key: "size", label: "Larger by %", hint: "Looks only.", min: 0, max: 300, decimals: 0, initial: 25, optional: true },
    ],
  },
  {
    type: "rides", label: "Rides a minion", summary: "The minion of a spell is where the caster is for a time. The spell is over when the minion is gone. Without that minion it cannot be cast.",
    fields: [{ key: "cast", kind: "spell", label: "The minion of", hint: "The spell that calls it.", initial: "" }, seconds("Duration (seconds)", "How long the caster rides. The minion does not go before that.", 0.1, 8), targetParticles],
  },
  {
    type: "refuse_spell", label: "Refuses the next harmful spell", summary: "The next harmful spell cast on the target has no effect.",
    fields: [seconds("Duration (seconds)", "What is not used by then is lost.", 0.1, 8), targetParticles],
  },
  {
    type: "saves", label: "Saves from death", summary: "The first time the target would die, it is healed instead.",
    fields: [percent("Healed to % health", "30 leaves it with that share of its most health.", 1, 100, 30), seconds("Duration (seconds)", "What is not used by then is lost.", 0.1, 12), targetParticles],
  },
  {
    type: "shares_healing", label: "Healing is shared", summary: "For a time, a share of the caster's healing on the target also heals the party members near it.",
    fields: [percent("Share of it %", "40 gives each of them two fifths.", 1, 1000, 40), radius("How near they have to be.", 400),
      { key: "count", label: "How many", hint: "The nearest first. 0: all of them.", min: 0, max: 50, decimals: 0, initial: 0, optional: true },
      { key: "drained", kind: "flag", label: "Only what own damage heals", hint: "Of a player healed by a share of the damage they deal.", initial: false },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 10), targetParticles,
    ],
  },
  {
    type: "shelters", label: "Shelters from outside", summary: "For a spell whose area stays: the caster and their party take less damage in it from enemies who are not.",
    fields: [percent("Less damage %", "20 takes a fifth off.", 1, 100, 20)],
  },
  {
    type: "strikes_with", label: "Strikes with the caster", summary: "For a time, damage the caster deals to the target makes a spell strike it.",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "The caster does not have to know it.", initial: "" }, percent("Share of it %", "100 is the whole spell.", 1, 1000, 50),
      { key: "every", label: "At most every (seconds)", hint: "Damage sooner than that sets off none.", min: 0.25, max: 60, decimals: 2, initial: 1 },
      seconds("Duration (seconds)", "How long it lasts.", 0.1, 8), targetParticles,
    ],
  },
  {
    type: "only_casts", label: "Nothing but one spell", summary: "For a time the caster can cast only one of their spells.",
    fields: [{ key: "spell", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "" }, seconds("Duration (seconds)", "How long it lasts.", 0.1, 6)],
  },
  {
    type: "ends_again", label: "Cast again to end it", summary: "While the changed stats the spell gave the caster last, casting it again ends them.",
    fields: [],
  },
  {
    type: "tether", label: "A line to an area", summary: "For a time a line runs between the caster and their area of another spell. The spell hits every enemy that touches it. Without the area it cannot be cast.",
    fields: [
      { key: "cast", kind: "spell", label: "The area of", hint: "Its first rank.", initial: "" },
      { key: "width", label: "Width (px)", hint: "How wide the line is.", min: 10, max: 1000, decimals: 0, initial: 60 },
      { key: "every", label: "At most every (seconds)", hint: "For each enemy that touches it.", min: 0.25, max: 60, decimals: 2, initial: 1 },
      seconds("Duration (seconds)", "It ends sooner when the area does.", 0.25, 6),
    ],
  },
  {
    type: "collects", label: "Collects the resource", summary: "The spell's area holds 1 of the resource each time its caster damages an enemy in it. The caster takes them by touching its middle, and it is gone. Needs a spell that stays on the ground.",
    fields: [
      { key: "value", label: "At most", hint: "More than this it does not hold.", min: 1, max: 100, decimals: 0, initial: 5 },
      { key: "near", label: "Touched within (px)", hint: "How near its middle the caster has to be.", min: 1, max: 500, decimals: 0, initial: 48 },
    ],
  },
  {
    type: "river", label: "Flows across", summary: "The spell's area is a strip through the spot it is cast at, away from the caster. It carries enemies along at each tick. Needs a spell that stays on the ground: its radius is half the width.",
    fields: [
      { key: "value", label: "Length (px)", hint: "From one end to the other.", min: 10, max: 2000, decimals: 0, initial: 500 },
      { key: "pushes", label: "Carries along (px)", hint: "At each tick, once a second. Walls stop it.", min: 0, max: 1000, decimals: 0, initial: 60 },
    ],
  },
  {
    type: "blows_up", label: "Blows up an area", summary: "The spell hits everyone around the caster's area of another spell, which is gone then. Without the area it cannot be cast.",
    fields: [
      { key: "cast", kind: "spell", label: "The area of", hint: "Its first rank.", initial: "" },
      { key: "delay", label: "After (seconds)", hint: "0: at once.", min: 0, max: 60, decimals: 2, initial: 2, optional: true },
      { key: "value", label: "Increased by % for each echo", hint: "For each spell the area echoed.", min: 0, max: 1000, decimals: 0, initial: 10, optional: true },
      { key: "most", label: "Echoes that count", hint: "More of them change nothing.", min: 1, max: 100, decimals: 0, initial: 10 },
    ],
  },
  {
    type: "pierces", label: "Also those on the way", summary: "The spell also hits the enemies between the caster and the target.",
    fields: [percent("Share of it %", "100 hits them as hard as the target.", 1, 1000, 100), { key: "width", label: "Width (px)", hint: "How wide the way is.", min: 10, max: 1000, decimals: 0, initial: 80 }],
  },
  {
    type: "stores_damage", label: "Stores damage", summary: "Damage the target takes is added up. When the time is over it is dealt to every enemy near.",
    fields: [
      percent("Share of it %", "100 deals all of it.", 1, 1000, 100), radius("How near they have to be.", 200),
      { key: "most", label: "At most, % of health", hint: "Of the target's most health.", min: 1, max: 10000, decimals: 0, initial: 200 },
      seconds("Duration (seconds)", "When it is dealt.", 0.1, 6), targetParticles,
    ],
  },
  {
    type: "solid", label: "A solid stone", summary: "For a spell whose area stays: nobody can walk or cast through it.",
    fields: [{ key: "width", label: "Width (px)", hint: "How wide it stands. It is half as deep.", min: 16, max: 1000, decimals: 0, initial: 96 }],
  },
  {
    type: "burst_minion", label: "Bursts a minion", summary: "One of the caster's minions is used up, and the spell's area is around it. Without a minion the spell cannot be cast.",
    fields: [{ key: "count", label: "How many", hint: "More than one: each runs at the nearest enemy and they burst one after another.", min: 1, max: 20, decimals: 0, initial: 1, optional: true }],
  },
];

/** The kinds of effect a spell can have. All but those that decide what the spell is can wait for what a target is in. */
export const EFFECT_TYPES: EffectTypeRule[] = SPELL_EFFECTS.map((e) => {
  if (OWN_ONLY.has(e.type)) return e;
  const [particles, rest] = [e.fields.filter((f) => f.key === "target_particles"), e.fields.filter((f) => f.key !== "target_particles")];
  return { ...e, fields: [...rest, ...whenFields, ...particles] };
});

const share = (label: string, hint: string, max: number, initial: number, min = 0.1): EffectFieldRule => ({ key: "value", label, hint, min, max, decimals: 1, initial });

/** What a character is in, for the rules that wait for it. */
const SELF_STATES = [
  { value: "stunned", label: "Stunned" },
  { value: "slowed", label: "Slowed" },
  { value: "held", label: "Slowed or stunned" },
  { value: "behind", label: "Struck from behind" },
  { value: "one_attacker", label: "Struck by one enemy" },
  { value: "attackers", label: "Struck by two or more enemies" },
  { value: "guarded", label: "A minion that draws creatures stands" },
  { value: "my_spell", label: "Under one of their own spells" },
  { value: "own_area", label: "In an area of their own" },
  { value: "low_health", label: "Low on health" },
  { value: "delayed", label: "Damage that was put off is still to come" },
];
const landsOn = (key: string, values: string[], to: string[]): EffectFieldRule[] => [
  { key: "to", kind: "choice", label: "On whom", hint: "Who gets the other spell. Left out: the first of these.", optional: true, options: LANDS_ON.filter((o) => to.includes(o.value)), initial: to[0]!, whenOption: { key, values } },
  { key: "radius", label: "How near (px)", hint: "For those near.", min: 0, max: 2000, decimals: 0, initial: 160, optional: true, whenOption: { key, values } },
  { key: "count", label: "How many", hint: "The nearest first. 0: all of them.", min: 0, max: 50, decimals: 0, initial: 0, optional: true, whenOption: { key, values } },
];
/** An enemy that struck this long ago still counts as one of the attackers. */
export const ATTACKER_COUNTS_MS = 5000;

/** The stats a talent can change. Not walking speed: the client predicts movement, and would have to know. */
const TALENT_STATS = [
  ...MODIFIER_STATS.filter((s) => !s.flag && s.key !== "move_speed").map((s) => ({ value: s.key, label: s.label })),
  { value: "stamina", label: "Most stamina" },
  { value: "critical_chance", label: "Critical chance (points)" },
  { value: "critical_damage", label: "Critical damage (points)" },
];

/** What a target can be made while damage over time is on it. Armor counts at each hit: the character sheet does not show it. */
const DOT_STATS = MODIFIER_STATS.filter((s) => ["damage_dealt", "damage_taken", "healing_done", "healing_taken", "move_speed", "cast_time", "armor"].includes(s.key)).map((s) => ({ value: s.key, label: s.label }));

export const DOT_STAT_KEYS: ReadonlySet<string> = new Set(DOT_STATS.map((s) => s.value));

const ofSpell: EffectFieldRule = { key: "spell", kind: "spell", label: "Spell", hint: "Its first rank. The higher ranks change with it.", initial: "" };

/** What a subclass's passive can do. */
export const PASSIVE_TYPES: EffectTypeRule[] = [
  {
    type: "more_damage_to", label: "More damage to targets that are", summary: "Every spell deals more damage to a target in a state.", repeatable: "state",
    fields: [
      { key: "state", kind: "choice", label: "State", hint: "What the target has to be.", options: TARGET_STATES, initial: "held" },
      ...stateFields("state"),
      percent("More damage %", "5 is a twentieth more.", 1, 1000, 5),
    ],
  },
  {
    type: "more_healing_to", label: "More healing on targets that are", summary: "Every heal is increased on a target in a state.", repeatable: "state",
    fields: [
      { key: "state", kind: "choice", label: "State", hint: "What the target has to be.", options: TARGET_STATES, initial: "dotted" },
      ...stateFields("state"),
      percent("More healing %", "5 is a twentieth more.", 1, 1000, 5),
    ],
  },
  {
    type: "crit_resource", label: "Critical hits fill the resource", summary: "A critical hit gives more of the subclass's resource.",
    fields: [{ key: "value", label: "Amount", hint: "On top of what the spell gives.", min: 1, max: 1000, decimals: 0, initial: 1 }],
  },
  {
    type: "dot_leech", label: "Healed by damage over time", summary: "The character is healed by a share of the damage their damage over time deals.",
    fields: [percent("Share of the damage %", "10 heals by a tenth of it.", 1, 1000, 10)],
  },
  {
    type: "heal_low", label: "Increased healing on low health", summary: "Increases healing on a target that is low on health.",
    fields: [{ ...threshold, whenOption: undefined }, percent("Increased by %", "20 is a fifth more.", 1, 1000, 20)],
  },
  {
    type: "chain_keep", label: "Chains lose less", summary: "Spells that jump from enemy to enemy lose less strength at each jump.",
    fields: [percent("Points taken off the loss", "10 makes a loss of 20% one of 10%.", 1, 100, 10)],
  },
  {
    type: "threat", label: "Draws attention", summary: "The character's damage counts more for a creature that chooses whom to attack.",
    fields: [percent("More by %", "100 counts it twice.", 1, 1000, 100)],
  },
  {
    type: "when_struck", label: "When struck", summary: "Something happens when somebody strikes the character.", repeatable: "does",
    fields: [
      { key: "under", kind: "spell", label: "Only by enemies under", hint: "Another spell of the character's that has to be on the attacker. Without one: by any.", initial: "", optional: true },
      { key: "does", kind: "choice", label: "What happens", hint: "To the attacker, or for the character.", initial: "resource", options: [{ value: "cast", label: "The attacker gets a spell back" }, { value: "resource", label: "The resource fills" }, { value: "power", label: "A spell's next cast deals more (%)" }] },
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank. The highest rank the character knows is used.", initial: "", whenOption: { key: "does", values: ["cast", "power"] } },
      share("Share of it %, or how much", "Of the spell, or of the resource.", 1000, 1),
      { key: "most", label: "Adds up to (times)", hint: "So many blows add up for that cast.", min: 1, max: 100, decimals: 0, initial: 5, optional: true, whenOption: { key: "does", values: ["power"] } },
      { key: "every", label: "At most every (seconds)", hint: "0: for each blow.", min: 0, max: 60, decimals: 2, initial: 1 },
    ],
  },
  {
    type: "answers_more", label: "Gives back more when struck", summary: "Increases what an attacker gets back of a spell, while the character is under another one.", repeatable: "cast",
    fields: [
      { key: "cast", kind: "spell", label: "Which spell", hint: "The one the attacker gets.", initial: "" }, share("Increased by %", "100 doubles it.", 1000, 100),
      { key: "during", kind: "spell", label: "Only under", hint: "Another spell of the character's that has to be on them. Without one: always.", initial: "", optional: true },
    ],
  },
  {
    type: "when_hurt", label: "When badly hurt", summary: "Something happens when one hit takes much of the character's health, or when their health falls low.", repeatable: "when", repeatableBy: "does",
    fields: [
      { key: "when", kind: "choice", label: "When", hint: "What has to happen.", initial: "big", options: [{ value: "big", label: "One hit took more than" }, { value: "falls", label: "Health falls below" }] },
      { key: "threshold", label: "Health %", hint: "Of the character's most health.", min: 1, max: 100, decimals: 0, initial: 20 },
      { key: "does", kind: "choice", label: "What happens", hint: "For the character.", initial: "stat", options: [{ value: "stat", label: "A stat changes for a time" }, { value: "heal", label: "Healed by a share of health" }] },
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: MODIFIER_STATS.filter((s) => !s.flag).map((s) => ({ value: s.key, label: s.label })), initial: "damage_taken", whenOption: { key: "does", values: ["stat"] } },
      share("Amount %", "Of the stat, or of the most health.", 1000, 5, -100),
      { key: "duration", label: "Duration (seconds)", hint: "How long the stat is changed.", min: 0.1, max: 3600, decimals: 2, initial: 4, whenOption: { key: "does", values: ["stat"] } },
      { key: "every", label: "At most every (seconds)", hint: "0: each time.", min: 0, max: 3600, decimals: 1, initial: 0, optional: true },
    ],
  },
  {
    type: "link_alone", label: "Only one linked", summary: "One enemy that is linked to the character alone takes more of the damage passed on.",
    fields: [share("Increased by %", "100 doubles it.", 1000, 100)],
  },
  {
    type: "link_moves", label: "Links move on death", summary: "When an enemy linked to the character dies, its link goes to the nearest enemy without one.",
    fields: [radius("How near that one has to be.", 300)],
  },
  {
    type: "link_weakens", label: "Linked enemies hurt others less", summary: "Enemies linked to the character deal less damage to everyone but them.",
    fields: [share("Reduced by %", "10 takes away a tenth.", 100, 5)],
  },
  {
    type: "heal_harms", label: "A heal also harms", summary: "A share of what a spell heals the character by is dealt to the enemies near.", repeatable: "spell",
    fields: [ofSpell, share("Share of it %", "Each of them takes it.", 1000, 25), radius("How near they have to be.", 160)],
  },
  {
    type: "enemy_dies", label: "When an enemy dies", summary: "Something happens when the character kills an enemy, or when one dies near.", repeatable: "does",
    fields: [
      { key: "does", kind: "choice", label: "What happens", hint: "For the character.", initial: "resource", options: [
        { value: "resource", label: "The resource fills" }, { value: "heal", label: "Healed by a share of health" }, { value: "stat", label: "A stat changes for a time" },
        { value: "reset", label: "A cooldown is reset" }, { value: "cast", label: "Another spell lands (%)" }, { value: "longer", label: "A spell on the character lasts longer (seconds)" },
      ] },
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "", whenOption: { key: "does", values: ["reset", "cast", "longer"] } },
      ...landsOn("does", ["cast"], ["around", "caster", "near", "party", "lowest"]),
      { ...share("Amount", "Of the resource, or percent.", 1000, 1, -100), whenOption: { key: "does", values: ["resource", "heal", "stat", "cast", "longer"] } },
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: MODIFIER_STATS.filter((s) => !s.flag).map((s) => ({ value: s.key, label: s.label })), initial: "move_speed", whenOption: { key: "does", values: ["stat"] } },
      { key: "duration", label: "Duration (seconds)", hint: "How long the stat is changed.", min: 0.1, max: 3600, decimals: 2, initial: 6, whenOption: { key: "does", values: ["stat"] } },
      { key: "radius", label: "Near (px)", hint: "An enemy that dies this near counts, whoever killed it. 0: only the character's own kills.", min: 0, max: 2000, decimals: 0, initial: 0, optional: true },
      { key: "during", kind: "spell", label: "Only under", hint: "Another spell of the character's that has to be on them. Without one: always.", initial: "", optional: true },
    ],
  },
  {
    type: "dotted_dies", label: "When an enemy dies under damage over time", summary: "What the character's damage over time on it had left goes to others.", repeatable: "does",
    fields: [
      { key: "does", kind: "choice", label: "What happens", hint: "To the enemies near it.", initial: "burst", options: [{ value: "burst", label: "All near take what was left at once" }, { value: "move", label: "The nearest gets the damage over time" }, { value: "cast", label: "Another spell lands (%)" }] },
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "", whenOption: { key: "does", values: ["cast"] } },
      { ...share("Share of it %", "Of the damage it had left, or of the spell.", 1000, 100), whenOption: { key: "does", values: ["burst", "cast"] } },
      { key: "to", kind: "choice", label: "On whom", hint: "Who gets the other spell.", optional: true, options: LANDS_ON.filter((o) => ["around", "dotted"].includes(o.value)), initial: "around", whenOption: { key: "does", values: ["cast"] } },
      radius("How near they have to be.", 200),
    ],
  },
  {
    type: "when_stopped", label: "When stunned or interrupted", summary: "Whoever stuns or interrupts the character gets a spell of theirs back.",
    fields: [{ key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank. The highest rank the character knows is used.", initial: "" }, share("Share of it %", "100 is the whole spell.", 1000, 100)],
  },
  {
    type: "stat_each", label: "A stat changes for each", summary: "A stat changes by how many there are of something.", repeatable: "stat", repeatableBy: "each",
    fields: [
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: TALENT_STATS.filter((s) => ["damage_taken", "damage_dealt", "healing_done", "critical_chance"].includes(s.value)), initial: "damage_dealt" },
      { key: "each", kind: "choice", label: "For each", hint: "What is counted.", initial: "dotted", options: [
        { value: "dotted", label: "Enemy under the character's damage over time" }, { value: "gathered", label: "Gathered strike that waits" }, { value: "resource", label: "Of the resource the character holds" },
        { value: "close", label: "Enemy in the fight close to the character" }, { value: "minions", label: "Minion of the character" }, { value: "carriers", label: "Player who carries a heal in need of the character's" },
      ] },
      { key: "of", kind: "spell", label: "Of which spell", hint: "Without one: of any.", initial: "", optional: true, whenOption: { key: "each", values: ["carriers"] } },
      { ...near("each", ["close"]), hint: "Enemies nearer than this count.", initial: 150 },
      share("Change %", "Less than 0 takes away.", 1000, 1, -100),
      { key: "most", label: "That count at most", hint: "More of them change nothing.", min: 1, max: 100, decimals: 0, initial: 5 },
    ],
  },
  {
    type: "minion_leech", label: "Healed by minions", summary: "The character is healed by a share of the damage their minions deal.", repeatable: "who",
    fields: [
      percent("Share of the damage %", "5 heals by a twentieth of it.", 1, 1000, 5),
      { key: "who", kind: "choice", label: "Who is healed", hint: "Each of them by the whole share.", initial: "", options: [{ value: "", label: "The character" }, { value: "minions", label: "All their minions" }] },
    ],
  },
  {
    type: "heal_echo", label: "Heals come again", summary: "A share of every heal of the character's comes once more, over some seconds.",
    fields: [percent("Share of it %", "10 adds a tenth.", 1, 1000, 10), seconds("Over (seconds)", "How long that takes.", 1, 6)],
  },
  {
    type: "stat_when", label: "A stat changes at the right moment", summary: "A stat changes while something is so of the character. Of several that are so, the strongest counts.", repeatable: "when", repeatableBy: "stat",
    fields: [
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: MODIFIER_STATS.filter((s) => ["damage_taken", "damage_dealt", "healing_done", "healing_taken", "cast_time"].includes(s.key)).map((s) => ({ value: s.key, label: s.label })), initial: "damage_taken" },
      { key: "when", kind: "choice", label: "When", hint: "What has to be so. Being struck counts for damage taken.", options: SELF_STATES, initial: "stunned" },
      underSpell("when"),
      { ...threshold, hint: "Less of their health than this.", whenOption: { key: "when", values: ["low_health"] } },
      { key: "of", kind: "spell", label: "Of which spell", hint: "Without one: the area of any spell of theirs.", initial: "", optional: true, whenOption: { key: "when", values: ["own_area"] } },
      share("Change %", "Less than 0 takes away.", 1000, -10, -100),
    ],
  },
  {
    type: "hurt_near", label: "While a hurt enemy is near", summary: "A stat changes while an enemy low on health is near the character.", repeatable: "stat",
    fields: [
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: MODIFIER_STATS.filter((s) => !s.flag).map((s) => ({ value: s.key, label: s.label })), initial: "move_speed" },
      share("Change %", "Less than 0 takes away.", 1000, 10, -100), { ...threshold, hint: "Less of its health than this." }, radius("How near the enemy has to be.", 500),
    ],
  },
  {
    type: "full_resource", label: "While the resource is full", summary: "A stat changes while the character holds all of their resource they can.", repeatable: "stat",
    fields: [{ key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: MODIFIER_STATS.filter((s) => !s.flag).map((s) => ({ value: s.key, label: s.label })), initial: "move_speed" }, share("Change %", "Less than 0 takes away.", 1000, 10, -100)],
  },
  {
    type: "dot_brings", label: "With damage over time", summary: "A stat of every target changes while the character's damage over time is on it.", repeatable: "stat",
    fields: [
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: DOT_STATS, initial: "damage_dealt" }, share("Change %", "Less than 0 takes away.", 1000, -5, -100),
      { key: "of", kind: "spell", label: "Only of", hint: "Only the damage over time of this spell. Without one: of any.", initial: "", optional: true },
      { key: "least", label: "With at least", hint: "So many stacks of that spell, or without one so many different ones of the character's. 0: one is enough.", min: 0, max: 100, decimals: 0, initial: 0, optional: true },
      { key: "each", kind: "flag", label: "For each stack", hint: "The change counts once for every stack of it.", initial: false },
    ],
  },
  {
    type: "stat", label: "Change a stat", summary: "The character always has more or less of a stat.", repeatable: "stat",
    fields: [{ key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: TALENT_STATS, initial: "damage_dealt" }, share("Change %", "Less than 0 takes away.", 1000, 1, -100)],
  },
];


/** When a talent makes a spell better: what the target is in, or what the caster holds. */
const SPELL_WHEN = [
  ...TARGET_STATES.map((s) => ({ value: s.value, label: `The target is ${s.label.charAt(0).toLowerCase()}${s.label.slice(1)}` })),
  { value: "each_dot", label: "For each of the caster's damage over time on it" },
  { value: "dots", label: "The target has enough stacks of the caster's damage over time" },
  { value: "each_spell", label: "For each of the caster's spells on it" },
  { value: "resource", label: "The caster holds enough of their resource" },
  { value: "each_resource", label: "For each of the resource the caster holds" },
  { value: "streak", label: "For each cast at the same target in a row before" },
  { value: "walked", label: "For each second walked since the last cast of it" },
  { value: "own_spell", label: "The caster is under one of their own spells" },
  { value: "own_low", label: "The caster is low on health" },
];

const canAdd = (type: string): boolean => !OWN_ONLY.has(type) || STILL_ADDED.has(type);
const ADDS = "adds_";

/** The effects a talent can add to a spell, each a kind of rule of its own: "adds_slow" adds a slow. */
const ADDED_TYPES: EffectTypeRule[] = SPELL_EFFECTS.filter((e) => canAdd(e.type)).map((e) => ({
  type: `${ADDS}${e.type}`, label: `Also: ${e.label}`, summary: e.summary, repeatable: "spell", ...(e.repeatable ? { repeatableBy: e.repeatable } : {}),
  fields: [
    ofSpell,
    ...(OWN_ONLY.has(e.type) ? [] : whenFields),
    // (the spell the effect itself is about has a name of its own: "spell" is the one it is added to)
    ...e.fields.filter((f) => f.key !== "target_particles").map((f) => (f.key === "spell" ? { ...f, key: "which" } : f)),
  ],
}));

/** The effect a rule adds to its spell, or null for a rule that adds none. */
export function addedEffect(rule: any): any | null {
  if (!String(rule?.type ?? "").startsWith(ADDS)) return null;
  const { spell: _spell, which, ...effect } = rule;
  if (which) effect.spell = which;
  if (!effect.when) delete effect.when;
  return { ...effect, type: String(rule.type).slice(ADDS.length) };
}

/** Whether an effect another node says a talent added is one a talent can add. */
export function addedStillFits(effect: any): boolean {
  const rule = EFFECT_TYPES.find((e) => e.type === effect?.type);
  return !!rule && canAdd(rule.type) && effectErrors([rule], [effect], "effects", { of: "spell", spellExists: () => true }).length === 0;
}

/** What a talent can do: all a passive can, and more. The value of each counts once for every rank. */
export const TALENT_TYPES: EffectTypeRule[] = [
  { type: "spell_power", label: "Increased damage and healing", summary: "Increases the damage and healing of one spell.", repeatable: "spell", fields: [ofSpell, share("Increased by %", "For each rank. Less than 0 reduces it.", 1000, 5, -100)] },
  { type: "spell_cooldown", label: "Reduced cooldown", summary: "Reduces the cooldown of one spell.", repeatable: "spell", fields: [ofSpell, share("Reduced by %", "For each rank.", 100, 5)] },
  { type: "spell_cast", label: "Reduced cast time", summary: "Reduces the cast time of one spell.", repeatable: "spell", fields: [ofSpell, share("Reduced by %", "For each rank. 100 in all makes it instant. Less than 0 makes it longer.", 100, 5, -1000)] },
  { type: "spell_cost", label: "Reduced cost", summary: "Reduces the cost of one spell.", repeatable: "spell", fields: [ofSpell, share("Reduced by %", "For each rank.", 100, 5)] },
  { type: "spell_duration", label: "Increased duration", summary: "Increases the duration of what one spell leaves on a target or on the ground.", repeatable: "spell", fields: [ofSpell, share("Increased by %", "For each rank. Less than 0 reduces it.", 1000, 10, -90)] },
  { type: "spell_range", label: "Increased range", summary: "Increases the range and the area of one spell.", repeatable: "spell", fields: [ofSpell, share("Increased by %", "For each rank.", 1000, 10)] },
  {
    type: "spell_effect", label: "Increased effects", summary: "Increases what else one spell does: a slow, a drain, a changed stat, a push, a step, an echo.", repeatable: "spell",
    fields: [ofSpell, share("Increased by %", "For each rank. Less than 0 reduces them.", 1000, 10, -100)],
  },
  {
    type: "spell_number", label: "A number changes", summary: "One of the numbers of a spell's effects goes up or down.", repeatable: "spell", repeatableBy: "number",
    fields: [
      ofSpell,
      { key: "number", kind: "choice", label: "Which number", hint: "In every effect of the spell that has it.", initial: "threshold", options: [
        { value: "threshold", label: "Below health % (of the target)" }, { value: "below", label: "Below health % (a corpse, a heal in need)" }, { value: "count", label: "How many" }, { value: "most", label: "Minions at most" }, { value: "health", label: "Health of minions, % of the character's" },
        { value: "second", label: "A second heal in need, worth %" }, { value: "unused", label: "A heal in need that was not used, worth %" }, { value: "more", label: "A shield from healing over full health, increased by %" }, { value: "duration", label: "Duration of its effects (seconds)" }, { value: "stacks", label: "Stacks at once" },
          { value: "gone", label: "Damage put off that never comes (%)" },
      ] },
      share("Changes by", "For each rank. Less than 0 takes away.", 1000, 5, -1000),
    ],
  },
  {
    type: "dot_stacks", label: "Stacks higher", summary: "The damage over time of one spell stacks higher. All that counts as that spell's does so too.", repeatable: "spell",
    fields: [ofSpell, { key: "value", label: "More stacks", hint: "For each rank.", min: 1, max: 50, decimals: 0, initial: 1 }, { key: "change", label: "Each stack changes by %", hint: "Less than 0 reduces it.", min: -100, max: 1000, decimals: 1, initial: 0, optional: true }],
  },
  {
    type: "spell_walk", label: "Cast while walking", summary: "One spell can be cast while the character walks.", repeatable: "spell",
    fields: [ofSpell, { key: "during", kind: "spell", label: "Only under", hint: "Another spell of the character's that has to be on them. Without one: always.", initial: "", optional: true }],
  },
  {
    type: "spell_keeps", label: "Keeps some of the resource", summary: "One spell that spends the resource leaves some of it.", repeatable: "spell",
    fields: [ofSpell, share("Share kept %", "For each rank.", 100, 20)],
  },
  {
    type: "spell_chance", label: "May fill the resource more", summary: "One spell sometimes gives one more of the resource.", repeatable: "spell",
    fields: [ofSpell, share("Chance %", "For each rank.", 100, 10)],
  },
  {
    type: "spell_when", label: "Better at the right moment", summary: "Increases the damage and healing of one spell, or reduces its cast time, when something is so.", repeatable: "spell", repeatableBy: "when",
    fields: [
      ofSpell,
      { key: "gives", kind: "choice", label: "How", hint: "What is better about it.", initial: "power", options: [...READY_GIVES.filter((g) => g.value === "power" || g.value === "cast_time"), { value: "crit", label: "Increased critical chance (points)" }] },
      { key: "when", kind: "choice", label: "When", hint: "What has to be so.", initial: "slowed", options: SPELL_WHEN },
      { ...threshold, whenOption: { key: "when", values: ["low_health", "high_health", "own_low"] } },
      { ...underSpell("when"), whenOption: { key: "when", values: ["my_spell", "my_area", "own_spell"] } },
      near("when", ["distant", "close"]),
      { key: "most", label: "That count at most", hint: "0: all of them.", min: 0, max: 1000, decimals: 0, initial: 5, optional: true, whenOption: { key: "when", values: ["each_dot", "each_spell", "each_resource", "streak", "walked"] } },
      { key: "amount", label: "At least", hint: "How much of the resource the caster has to hold, or how many stacks the target has to have.", min: 1, max: 1000, decimals: 0, initial: 3, whenOption: { key: "when", values: ["resource", "dots"] } },
      share("By %", "For each rank.", 1000, 5),
    ],
  },
  {
    type: "while_casting", label: "While casting", summary: "A stat changes while the character casts one spell.", repeatable: "spell",
    fields: [ofSpell, { key: "stat", kind: "choice", label: "Stat", hint: "What changes.", options: TALENT_STATS.filter((s) => ["damage_taken", "damage_dealt", "healing_done"].includes(s.value)), initial: "damage_taken" }, share("Change %", "For each rank. Less than 0 takes away.", 1000, -10, -100)],
  },
  {
    type: "spell_then", label: "Something follows", summary: "When one spell is cast, hits or runs out, something else happens for the character.", repeatable: "spell", repeatableBy: "does",
    fields: [
      ofSpell,
      { key: "on", kind: "choice", label: "Follows", hint: "What of the spell it follows.", initial: "cast", options: [
        { value: "cast", label: "Each cast" }, { value: "hit", label: "Each enemy it hits" }, { value: "crit", label: "A critical hit" }, { value: "tick", label: "Each time its damage over time hits" },
        { value: "expires", label: "Its damage or heal over time ran its whole time" }, { value: "interrupts", label: "It interrupted a cast" },
        { value: "heal", label: "Each one it heals" }, { value: "several", label: "It hit or healed several at once" },
        { value: "kill", label: "It killed its target" }, { value: "ends", label: "What it gave the character is over" }, { value: "helps", label: "Its heal in need healed" },
      ] },
      { key: "least", label: "At least", hint: "How many it has to hit.", min: 2, max: 50, decimals: 0, initial: 3, whenOption: { key: "on", values: ["several"] } },
      ...whenFields,
      { key: "during", kind: "spell", label: "Only under", hint: "Another spell of the character's that has to be on them. Without one: always.", initial: "", optional: true },
      { key: "used", label: "With at least (resource)", hint: "Only for a cast that used up so much of the resource. 0: always.", min: 0, max: 1000, decimals: 0, initial: 0, optional: true, whenOption: { key: "on", values: ["cast"] } },
      { key: "chance", label: "Chance %", hint: "100: always.", min: 1, max: 100, decimals: 0, initial: 100 },
      { key: "does", kind: "choice", label: "What happens", hint: "For the character.", initial: "cooldown", options: [
        { value: "cooldown", label: "A cooldown is reduced (seconds)" }, { value: "reset", label: "A cooldown is reset" }, { value: "power", label: "A spell's next cast deals more (%)" }, { value: "cast_time", label: "A spell's next cast is faster (%)" },
        { value: "resource", label: "The resource fills" }, { value: "heal", label: "Healed by a share of health (%)" }, { value: "longer", label: "A spell on the character, or its minions, lasts longer (seconds)" },
        { value: "walk", label: "A spell's next cast can be made while walking" }, { value: "empties", label: "The resource is all gone" },
        { value: "strikes", label: "Another spell lands (%)" }, { value: "shield", label: "Its healing is a shield too (%)" }, { value: "extends", label: "Damage over time on the enemy hit lasts longer (seconds)" }, { value: "stat", label: "A stat changes for a time (%)" }, { value: "passes", label: "Its heal over time moves to the party member hurt most (%)" },
          { value: "at_least", label: "A spell on the character lasts at least so long (seconds)" }, { value: "raises", label: "Another minion is called, if there is room" }, { value: "spreads", label: "Damage over time on enemies spreads to all enemies near" },
      ] },
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank.", initial: "", whenOption: { key: "does", values: ["cooldown", "reset", "longer", "at_least", "raises", "strikes", "extends"] } },
      ...landsOn("does", ["strikes"], ["target", "around", "dotted", "caster", "near", "party", "lowest"]),
      { key: "stat", kind: "choice", label: "Stat", hint: "What changes for the character.", options: MODIFIER_STATS.map((s) => ({ value: s.key, label: s.label })), initial: "damage_dealt", whenOption: { key: "does", values: ["stat"] } },
      { key: "cast", kind: "spell", label: "Which spell", hint: "Its first rank. Without one: any spell.", initial: "", optional: true, whenOption: { key: "does", values: ["power", "cast_time", "walk"] } },
      { ...share("How much", "For each rank.", 1000, 1, -100), whenOption: { key: "does", values: ["cooldown", "power", "cast_time", "resource", "heal", "longer", "at_least", "strikes", "extends", "passes", "stat", "shield"] } },
      { ...radius("How far away they can be.", 600), whenOption: { key: "does", values: ["passes", "spreads"] } },
      { key: "keeps", kind: "flag", label: "Not used up", hint: "Casting the spell does not use it up. It is over when its time is.", initial: false, optional: true, whenOption: { key: "does", values: ["power"] } },
      { key: "most", label: "At most", hint: "Seconds for each cast, casts that add up, or seconds in all. 0: no limit, or one cast.", min: 0, max: 1000, decimals: 1, initial: 0, optional: true, whenOption: { key: "does", values: ["cooldown", "power", "longer", "stat", "resource"] } },
      { key: "each", kind: "flag", label: "For each used up", hint: "As much for each of the resource the cast used up.", initial: false, optional: true, whenOption: { key: "on", values: ["cast"] } },
      { key: "duration", label: "Waits or lasts for (seconds)", hint: "What is not used by then is lost.", min: 0.1, max: 3600, decimals: 2, initial: 10, whenOption: { key: "does", values: ["power", "cast_time", "walk", "stat", "shield"] } },
      { key: "ends_with", kind: "flag", label: "Ends with the spell it is under", hint: "Not later than that spell on the character.", initial: false, whenOption: { key: "does", values: ["stat"] } },
    ],
  },
  {
    type: "spell_spares", label: "Leaves damage over time", summary: "One spell that ends damage over time leaves it.", repeatable: "spell",
    fields: [
      ofSpell, { key: "during", kind: "spell", label: "Only under", hint: "Another spell of the character's that has to be on them. Without one: always.", initial: "", optional: true },
      share("Its damage changes by %", "While it leaves it. Less than 0 reduces it.", 1000, -30, -100),
    ],
  },
  {
    type: "spell_charges", label: "More casts before the cooldown", summary: "One spell can be cast more often before its cooldown starts.", repeatable: "spell",
    fields: [ofSpell, { key: "value", label: "More casts", hint: "For each rank.", min: 1, max: 10, decimals: 0, initial: 1 }],
  },
  {
    type: "minion_trait", label: "Minions do something more", summary: "The minions of one spell, or all of them, do more than attack.", repeatable: "spell", repeatableBy: "does",
    fields: [
      { ...ofSpell, label: "Minions of", hint: "The spell that calls them. Without one: all minions.", optional: true },
      { key: "does", kind: "choice", label: "What they do", hint: "Beside their attacks.", initial: "splash", options: [
        { value: "splash", label: "Their hits also hit enemies near the target (%)" }, { value: "near_speed", label: "Other minions near them attack faster (%)" },
        { value: "rises", label: "Who they kill rises as a minion, if there is room" }, { value: "bursts", label: "A spell lands around them when they die or their time ends (%)" },
      ] },
      { ...share("How much", "For each rank.", 1000, 100), whenOption: { key: "does", values: ["splash", "near_speed", "bursts"] } },
      { key: "chance", label: "Chance %", hint: "100: always.", min: 1, max: 100, decimals: 0, initial: 100, whenOption: { key: "does", values: ["rises"] } },
      { key: "cast", kind: "spell", label: "Which spell", hint: "The one that calls the new minion, or the one that lands.", initial: "", whenOption: { key: "does", values: ["rises", "bursts"] } },
      { ...radius("How near.", 160), whenOption: { key: "does", values: ["splash", "near_speed", "bursts"] } },
    ],
  },
  {
    type: "spell_reach", label: "Also for the party", summary: "One helpful spell that is for its caster alone can be cast on party members.", repeatable: "spell",
    fields: [ofSpell, { key: "value", label: "Range (px)", hint: "How far away they can be.", min: 1, max: 5000, decimals: 0, initial: 400 }],
  },
  {
    type: "spell_again", label: "Cast again to end it", summary: "One spell that gathers strikes can be cast again to let them go early.", repeatable: "spell",
    fields: [ofSpell],
  },
  {
    type: "spell_moves", label: "Cast again to move it", summary: "While the area of one spell stays, casting it again moves the area.", repeatable: "spell",
    fields: [ofSpell],
  },
  {
    type: "spell_at_area", label: "Also at an area", summary: "One spell also lands on everyone in the caster's area of another, or around the minions another called.", repeatable: "spell",
    fields: [
      ofSpell, { key: "at", kind: "spell", label: "The area or the minions of", hint: "Its first rank.", initial: "" },
      { key: "cast", kind: "spell", label: "They get", hint: "Another spell of the caster's. Without one: the spell itself.", initial: "", optional: true },
      share("Share of it %", "For each rank.", 1000, 100),
    ],
  },
  ...ADDED_TYPES,
  ...PASSIVE_TYPES,
];

// ------------------------------------------------------------- normalizing

/** A number a client sent, or NaN for anything that is not one. Blank counts as 0, the column default. */
export function toNumber(value: unknown): number {
  if (value === null || value === undefined || value === "") return 0;
  if (typeof value === "number") return value;
  if (typeof value === "string" && value.trim() !== "") return Number(value);
  return NaN;
}

export function numberError(value: unknown, rule: { label: string; min?: number; max?: number; decimals?: number }): string | null {
  const n = toNumber(value);
  const decimals = rule.decimals ?? 0;
  if (!Number.isFinite(n)) return `${rule.label} must be a number.`;
  if (decimals === 0 && !Number.isInteger(n)) return `${rule.label} must be a whole number.`;
  const scaled = n * 10 ** decimals;
  if (Math.abs(scaled - Math.round(scaled)) > 1e-9) return `${rule.label} can have at most ${decimals} decimal places.`;
  const min = rule.min ?? 0;
  const max = rule.max ?? Number.MAX_SAFE_INTEGER;
  if (n < min || n > max) return `${rule.label} must be between ${min} and ${max}.`;
  return null;
}

export const FLAG_VALUES: unknown[] = [true, false, 0, 1, "0", "1", null, undefined];
export const isOn = (value: unknown): boolean => value === true || value === 1 || value === "1";

/** Whether a field of `effect` counts, by the fields it depends on. */
const counts = (field: EffectFieldRule, effect: any): boolean =>
  (!field.whenStackable || isOn(effect?.stackable)) && (!field.whenOption || field.whenOption.values.includes(String(effect?.[field.whenOption.key])));

/** One effect with only the fields its type uses, in the order its rule lists them. `particles` shapes a particle list. */
export function shapeEffect<T extends { type: string; [key: string]: any }>(rules: readonly EffectTypeRule[], input: any, particles: (value: unknown) => string | null = () => null): T {
  const rule = rules.find((r) => r.type === input?.type);
  const effect: any = { type: String(input?.type ?? ""), value: 0 };
  for (const field of rule?.fields ?? []) {
    if (!counts(field, input)) continue;
    if (field.key === "stackable" || field.kind === "flag") {
      if (isOn(input?.[field.key])) effect[field.key] = true;
    } else if (field.key === "target_particles") {
      const names = particles(input?.target_particles);
      if (names) effect.target_particles = names;
    } else if (field.kind === "color") {
      if (isColor(input?.[field.key])) effect[field.key] = String(input[field.key]).toLowerCase();
    } else if (field.kind === "choice" || field.kind === "spell" || field.kind === "creature") {
      const chosen = String(input?.[field.key] ?? "").trim();
      // (the empty choice is what a field left out means)
      if (chosen || !field.optional && !field.options?.some((o) => o.value === "")) effect[field.key] = chosen;
    } else {
      const amount = toNumber(input?.[field.key]);
      if (amount || !field.optional) effect[field.key] = amount;
    }
  }
  return effect;
}

export interface RuleError { field: string; message: string }

export interface RuleChecks {
  /** What a message calls the whole: "spell". */
  of: string;
  particles?(value: unknown, field: string): RuleError[];
  spellExists?(name: string): boolean;
  creatureExists?(name: string): boolean;
}

/** What is wrong with a list of effects, by field ("<at>.0.value"). */
export function effectErrors(rules: readonly EffectTypeRule[], input: readonly any[], at: string, checks: RuleChecks): RuleError[] {
  const errors: RuleError[] = [];
  const seen = new Set<string>();
  input.forEach((effect: any, index: number) => {
    const here = `${at}.${index}`;
    const rule = rules.find((r) => r.type === effect?.type);
    if (!rule) {
      errors.push({ field: `${here}.type`, message: "Effect type is not valid." });
      return;
    }
    const mark = rule.repeatable ? `${rule.type}:${String(effect?.[rule.repeatable])}${rule.repeatableBy ? `:${String(effect?.[rule.repeatableBy] ?? "")}` : ""}` : rule.type;
    if (seen.has(mark)) {
      errors.push(rule.repeatable
        ? { field: `${here}.${rule.repeatable}`, message: `The ${checks.of} already has this one: pick another.` }
        : { field: `${here}.type`, message: `Only one ${rule.label} effect per ${checks.of}: a second one replaces the first.` });
    }
    seen.add(mark);

    for (const field of rule.fields) {
      if (!counts(field, effect)) continue;
      const value = effect?.[field.key];
      const add = (message: string) => errors.push({ field: `${here}.${field.key}`, message });
      if (field.key === "stackable" || field.kind === "flag") {
        if (!FLAG_VALUES.includes(value)) add(`${field.label} must be on or off.`);
      } else if (field.key === "target_particles") {
        errors.push(...(checks.particles?.(value, `${here}.target_particles`) ?? []));
      } else if (field.kind === "color") {
        if (value !== undefined && value !== null && value !== "" && !isColor(value)) add("Pick a color. One looks like #3b82f6.");
      } else if (field.kind === "choice") {
        if (!(field.optional && (value ?? "") === "") && !field.options?.some((o) => o.value === String(value ?? ""))) add(`${field.label} is not valid.`);
      } else if (field.kind === "spell") {
        const name = String(value ?? "").trim();
        if (!(field.optional && !name) && !checks.spellExists?.(name)) add("Pick a spell.");
      } else if (field.kind === "creature") {
        if (!checks.creatureExists?.(String(value ?? "").trim())) add("Pick a creature.");
      } else if (!field.optional || (value !== undefined && value !== null && value !== "")) {
        const message = numberError(value, field);
        if (message) add(message);
      }
    }
  });
  return errors;
}
