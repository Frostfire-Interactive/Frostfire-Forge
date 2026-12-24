// What an activity is: where it is done, what it needs, the steps a player goes through, what comes of it, and what the
// player is told. A profession is practiced by one or more. The three there were before they could be built (gathering,
// fishing, crafting) are put in once, filled in with ORIGINALS, and are the developer's to change from then on. No imports.

export type Builtin = "gathering" | "fishing" | "crafting";
/** In the world: nodes that stand in areas, and objects. Tiles: marked in the map editor. Creatures: dead ones. Station:
 *  recipes. Anywhere: from the professions window. */
export const PLACES = ["world", "tiles", "creatures", "station", "anywhere"] as const;
export type Where = (typeof PLACES)[number];

export interface CastStep {
  kind: "cast";
  /** What the cast bar says. {recipe} is the recipe's name. */
  text: string;
  ms: number;
  /** At a station: it takes the time of the recipe, and not `ms`. */
  recipe_time?: boolean;
  /** A step breaks it off. */
  still: boolean;
  /** The animation it plays, as the list names them (animations.ts): "cast_*" is cast_idle and cast_walk. Null: none. */
  animation: string | null;
  /** The player turns to what they work on. */
  face: boolean;
}

/** A line cast on tiles: wait for a bite, be quick enough, reel in. A missed bite starts the wait again. Times in ms. */
export interface LineStep {
  kind: "line";
  animation: string | null;
  face: boolean;
  bite_from: number;
  bite_to: number;
  /** How long a bite holds before it is missed. */
  react: number;
  /** The shortest a reel takes, and the longest before what bit gets away. */
  reel_from: number;
  reel_to: number;
  /** px the player may walk from where they cast. */
  walk: number;
}

/** A marker that runs back and forth over a bar: the player presses while it is in a zone, which is somewhere else every round. Times in ms. */
export interface TimingStep {
  kind: "timing";
  text: string;
  animation: string | null;
  face: boolean;
  /** How much of the bar the zone takes (%). */
  zone: number;
  /** How long the marker takes from one end to the other. */
  cross: number;
  /** Hits needed, and misses allowed: one more fails the try. */
  hits: number;
  misses: number;
  /** How long there is for each press. Not pressing is a miss. */
  round: number;
}
export type Step = CastStep | LineStep | TimingStep;

/** Whether a try can go wrong by how the player does. */
export const canFail = (steps: readonly Pick<Step, "kind">[]): boolean => steps.some((step) => step.kind !== "cast");

export interface Ending {
  /** What the player is told, or nothing. */
  message: string;
  /** How often (%) the tool is used up. */
  tool_chance: number;
  /** ms before the player may try again. */
  wait: number;
}

/** What only an activity on dead creatures asks. */
export interface BodyRules {
  /** Only once all its loot is taken. */
  looted: boolean;
  /** Anyone, or only those who killed it. */
  who: "anyone" | "group";
  /** ms it stays for it, where it would be gone sooner. */
  stays: number;
  /** It goes away once it was used. */
  goes: boolean;
}

/** What only an activity on tiles asks: a spot that was used gives that player nothing for a while. */
export interface SpotRules {
  /** ms a spot stays bare for whoever used it. 0: it never does. */
  rests: number;
  /** px around where it was used that are bare with it. */
  around: number;
}

export const TEXT_KEYS = [
  "gone", "far", "dead", "stunned", "moving", "combat", "full", "lost", "failed",
  "profession", "skill", "tool", "uses", "level", "nothing", "broke",
  "unready", "missed", "strayed", "stowed", "unknown", "place", "trading",
  "waiting", "unlooted", "notyours", "bare",
] as const;
export type TextKey = (typeof TEXT_KEYS)[number];

const LINE_TEXTS: readonly TextKey[] = ["missed", "strayed", "stowed"];
const STATION_TEXTS: readonly TextKey[] = ["gone", "unknown", "place", "far", "dead", "combat", "trading", "full", "failed", "profession", "skill", "tool", "uses", "level", "waiting"];
const BODY_TEXTS: readonly TextKey[] = ["unlooted", "notyours"];
/** Only what is done on tiles leaves a bare spot. */
const TILE_TEXTS: readonly TextKey[] = ["bare"];

/** The texts an activity done there, with these steps, can say. */
export function textsOf(where: Where, steps: readonly Step[]): TextKey[] {
  if (where === "station") return [...STATION_TEXTS];
  const common = TEXT_KEYS.filter((key) => STATION_TEXTS.includes(key) ? key !== "unknown" && key !== "place" && key !== "trading" : !LINE_TEXTS.includes(key) && !BODY_TEXTS.includes(key) && !TILE_TEXTS.includes(key) && key !== "unready");
  if (where === "world") return common;
  if (where === "creatures") return [...common, "unready", ...BODY_TEXTS];
  if (where === "anywhere") return [...common.filter((key) => key !== "gone" && key !== "far" && key !== "lost"), "unready"];
  return [...common.filter((key) => key !== "lost"), "unready", ...TILE_TEXTS, ...(steps.some((step) => step.kind === "line") ? LINE_TEXTS : [])];
}

export interface UsedItem { item: string; quantity: number }

export interface Definition {
  where: Where;
  /** "gather", "mine": put into the texts. */
  verb: string;
  /** px between the player and what they work on. */
  reach: number;
  /** A tool of the rule set's list, in the hand or anywhere in the bags. */
  tool: "none" | "hand" | "bags";
  /** What every try takes, whatever comes of it. */
  uses: UsedItem[];
  /** The least character level. */
  level: number;
  /** Not while in combat. */
  peace: boolean;
  steps: Step[];
  success: Ending;
  failure: Ending;
  texts: Record<TextKey, string>;
  body: BodyRules;
  spots: SpotRules;
  /** Done anywhere: the rule set it goes by where no zone has one for it. */
  usual: number | null;
}

export interface Activity extends Definition {
  id: number;
  name: string;
  /** Which original it is, to put it back to. */
  builtin: Builtin | null;
}

/** Only guards against nonsense. */
export const LIMITS = { name: 64, verb: 32, text: 200, steps: 8, ms: 600_000, reach: 4096, walk: 4096, uses: 8, quantity: 999, level: 10_000, wait: 604_800_000, stays: 3_600_000, rests: 86_400_000, around: 4096, hits: 20, misses: 20 };

const TEXTS: Record<TextKey, string> = {
  gone: "There is nothing there to {verb}.",
  far: "You are too far away to {verb} that.",
  dead: "You can't {verb} while dead.",
  stunned: "You can't {verb} while stunned.",
  moving: "You must stand still to {verb}.",
  combat: "You can't {verb} while in combat.",
  full: "Your bags are full.",
  lost: "Someone else was faster.",
  failed: "You could not {verb} that. Try again.",
  profession: "You need {profession} to {verb} that.",
  skill: "Your {profession} must be {skill} to {verb} that.",
  tool: "You need {tool} to {verb} that.",
  uses: "You need {item} to {verb} that.",
  level: "You must be level {level} to {verb} that.",
  nothing: "You found nothing.",
  broke: "Your {tool} broke.",
  unready: "You can't {verb} there yet.",
  missed: "It got away.",
  strayed: "You walked too far from your line.",
  stowed: "You put away your {tool}.",
  unknown: "You do not know that recipe.",
  place: "That is made at {station}.",
  trading: "You can't {verb} while trading.",
  waiting: "You can {verb} again in {time}.",
  unlooted: "Its loot must be taken first.",
  notyours: "You had no part in killing that.",
  bare: "There is nothing left to {verb} there for now.",
};

const ending = (): Ending => ({ message: "", tool_chance: 0, wait: 0 });
/** What the settings for bodies, and a timing bar, are filled in with. */
export const BODY: BodyRules = { looted: true, who: "anyone", stays: 60_000, goes: true };
export const SPOTS: SpotRules = { rests: 0, around: 0 };
export const TIMING: TimingStep = { kind: "timing", text: "Steady", animation: "cast_*", face: true, zone: 20, cross: 1200, hits: 3, misses: 1, round: 10_000 };

const gathering = (): Definition => ({
  where: "world", verb: "gather", reach: 100, tool: "none", uses: [], level: 0, peace: true,
  steps: [{ kind: "cast", text: "Gathering", ms: 1000, still: true, animation: "cast_*", face: false }],
  success: ending(), failure: ending(), texts: { ...TEXTS, lost: "Someone else gathered it." }, body: { ...BODY }, spots: { ...SPOTS }, usual: null,
});

/** What a new activity is filled in with. */
export const BLANK: Definition = { ...gathering(), verb: "use", steps: [{ kind: "cast", text: "Working", ms: 1000, still: true, animation: "cast_*", face: true }], texts: { ...TEXTS } };

/** The activities there are to begin with, playing as each did before it could be changed. */
export const ORIGINALS: Record<Builtin, { name: string } & Definition> = {
  gathering: { name: "Gathering", ...gathering() },
  fishing: {
    name: "Fishing", ...gathering(), where: "tiles", verb: "fish", reach: 256, tool: "hand",
    steps: [{ kind: "line", animation: "cast_*", face: true, bite_from: 3000, bite_to: 10_000, react: 5000, reel_from: 1000, reel_to: 60_000, walk: 64 }],
    texts: {
      ...TEXTS, gone: "You can't {verb} there.", far: "That is too far away to cast.", tool: "Equip {tool} to {verb} here.",
      profession: "You need {profession} to {verb} here.", skill: "Your {profession} must be {skill} to {verb} here.", failed: "The fish got away.", missed: "The fish got away.",
    },
  },
  crafting: {
    name: "Crafting", ...gathering(), where: "station", verb: "make", peace: false,
    steps: [{ kind: "cast", text: "{recipe}", ms: 1000, recipe_time: true, still: true, animation: "cast_*", face: false }],
    texts: {
      ...TEXTS, gone: "That recipe does not exist.", far: "You are too far from {station}.", dead: "You cannot craft while dead.", trading: "You cannot craft while trading.",
      profession: "You need {profession} for that.", skill: "You need {skill} {profession} for that.", tool: "You need {tool} to {verb} that.", uses: "You do not have enough {item}.",
      failed: "That could not be made. Nothing changed.",
    },
  },
};

export type Words = Partial<Record<"profession" | "skill" | "tool" | "verb" | "item" | "level" | "recipe" | "station" | "time", string | number>>;

/** A text with its words put in. Braces around anything else stay. */
export function fill(text: string, words: Words): string {
  return text.replace(/\{(\w+)\}/g, (whole, word) => String((words as Record<string, string | number | undefined>)[word] ?? whole));
}

export type Wrong = { ok: false; errors: string[]; fields: Record<string, string> };
export const wrong = (fields: Record<string, string>): Wrong => {
  const n = Object.keys(fields).length;
  return { ok: false, errors: [n === 1 ? "1 field needs fixing." : `${n} fields need fixing.`], fields };
};

const same = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();
export const named = (names: readonly string[], wanted: unknown): string | undefined => names.find((name) => same(name, String(wanted ?? "").trim()));

/** A whole number from `min` to `max`, or `min` with the field said to be wrong. */
export function whole(fields: Record<string, string>, path: string, given: unknown, min: number, max: number, label: string): number {
  const value = Number(given);
  if (given !== null && given !== undefined && given !== "" && Number.isInteger(value) && value >= min && value <= max) return value;
  fields[path] = `${label} must be a whole number from ${min} to ${max}.`;
  return min;
}

/** A chance in percent, kept to hundredths. */
export function percent(fields: Record<string, string>, path: string, given: unknown, min: number, label: string): number {
  const value = Number(given ?? 0);
  if (value >= min && value <= 100) return Math.round(value * 100) / 100;
  fields[path] = `${label} must be ${min} to 100 %.`;
  return min;
}

function words(fields: Record<string, string>, path: string, given: unknown, max: number, label: string, needed = true): string {
  const text = String(given ?? "").trim();
  if (!text && needed) fields[path] = `${label} is missing.`;
  else if (text.length > max) fields[path] = `${label} is ${max} characters at most.`;
  return text;
}

/** Whether one has to stand still to begin. */
export const startsStill = ({ steps: [first] }: Pick<Definition, "steps">): boolean => first?.kind === "timing" || (first?.kind === "cast" && first.still);

interface Reading { fields: Record<string, string>; where: Where; animations: readonly string[] }

function animationIn(entry: any, path: string, { fields, animations }: Reading): string | null {
  const animation = entry.animation ? String(entry.animation) : null;
  if (animation && !animations.includes(animation)) fields[`${path}.animation`] = "The character has no such animation.";
  return animation;
}

function readCast(entry: any, path: string, reading: Reading): CastStep {
  const { fields, where } = reading, animation = animationIn(entry, path, reading);
  const text = words(fields, `${path}.text`, entry.text, LIMITS.text, "The cast bar's text");
  const timed = entry.recipe_time === true;
  if (timed && where !== "station") fields[`${path}.recipe_time`] = "Only at a station is there a recipe to take the time of.";
  let ms = Number(entry.ms);
  const good = Number.isInteger(ms) && ms >= 1 && ms <= LIMITS.ms;
  if (!good && timed) ms = 1000;
  else if (!good) fields[`${path}.ms`] = `The time must be above 0 and at most ${LIMITS.ms / 1000} seconds.`;
  return { kind: "cast", text, ms, ...(timed && { recipe_time: true }), still: entry.still !== false, animation, face: entry.face === true };
}

function readLine(entry: any, path: string, reading: Reading): LineStep {
  const { fields } = reading;
  const time = (key: string, least: number): number => {
    const ms = Number(entry[key] ?? NaN);
    if (!Number.isInteger(ms) || ms < least || ms > LIMITS.ms) fields[`${path}.${key}`] = `The time must be ${least / 1000} to ${LIMITS.ms / 1000} seconds.`;
    return ms;
  };
  const span = (what: "bite" | "reel"): [number, number] => {
    const from = time(`${what}_from`, 0), to = time(`${what}_to`, 1);
    if (!fields[`${path}.${what}_from`] && !fields[`${path}.${what}_to`] && to < from) fields[`${path}.${what}_to`] = "The longest can't be less than the shortest.";
    return [from, to];
  };
  const [bite_from, bite_to] = span("bite"), [reel_from, reel_to] = span("reel");
  return {
    kind: "line", animation: animationIn(entry, path, reading), face: entry.face === true, bite_from, bite_to, react: time("react", 1), reel_from, reel_to,
    walk: whole(fields, `${path}.walk`, entry.walk, 0, LIMITS.walk, "The distance"),
  };
}

function readTiming(entry: any, path: string, reading: Reading): TimingStep {
  const { fields } = reading;
  const at = (key: string, min: number, max: number, label: string) => whole(fields, `${path}.${key}`, entry[key], min, max, label);
  const time = (key: string) => {
    const ms = Number(entry[key] ?? NaN);
    if (!Number.isInteger(ms) || ms < 1 || ms > LIMITS.ms) fields[`${path}.${key}`] = `The time must be above 0 and at most ${LIMITS.ms / 1000} seconds.`;
    return ms;
  };
  return {
    kind: "timing", text: words(fields, `${path}.text`, entry.text, LIMITS.text, "The bar's text"), animation: animationIn(entry, path, reading), face: entry.face === true,
    zone: at("zone", 1, 100, "The zone"), cross: time("cross"), hits: at("hits", 1, LIMITS.hits, "Hits"), misses: at("misses", 0, LIMITS.misses, "Misses"), round: time("round"),
  };
}

/** The kinds of step there are: how each is read, where it can be used (null: anywhere), and how many an activity has. */
const STEP_KINDS: Record<Step["kind"], { read: (entry: any, path: string, reading: Reading) => Step; needs: { where: Where; why: string } | null; most: { count: number; why: string } | null }> = {
  cast: { read: readCast, needs: null, most: null },
  line: { read: readLine, needs: { where: "tiles", why: "A line needs tiles to be cast on." }, most: { count: 1, why: "An activity has one line at most." } },
  timing: { read: readTiming, needs: null, most: null },
};

/** An activity as the editor sends it, checked: what to save, or which fields are wrong. */
export function readActivity(raw: any, items: readonly string[], animations: readonly string[]): { ok: true; name: string; definition: Definition } | Wrong {
  const fields: Record<string, string> = {};
  const name = words(fields, "name", raw?.name, LIMITS.name, "The name"), verb = words(fields, "verb", raw?.verb, LIMITS.verb, "The verb");
  const where: Where = PLACES.includes(raw?.where) ? raw.where : "world", station = where === "station";
  if (where !== raw?.where) fields["where"] = "Pick where it is done.";
  const reach = whole(fields, "reach", raw?.reach, 1, LIMITS.reach, "Reach"), level = whole(fields, "level", raw?.level ?? 0, 0, LIMITS.level, "The level");
  // at a station the recipe names the tools, and none of them breaks
  const tool: Definition["tool"] = !station && ["none", "hand", "bags"].includes(raw?.tool) ? raw.tool : "none";
  if (!station && tool !== raw?.tool) fields["tool"] = "Pick where the tool is.";

  const uses: UsedItem[] = [];
  const asked: any[] = Array.isArray(raw?.uses) ? raw.uses : [];
  if (asked.length > LIMITS.uses) fields["uses"] = `A try uses up at most ${LIMITS.uses} items.`;
  else asked.forEach((entry, at) => {
    const item = named(items, entry?.item);
    if (!item) fields[`uses.${at}.item`] = entry?.item ? `There is no item called ${entry.item}.` : "Pick an item.";
    else if (uses.some((other) => other.item === item)) fields[`uses.${at}.item`] = `${item} is in the list twice.`;
    uses.push({ item: item ?? "", quantity: whole(fields, `uses.${at}.quantity`, entry?.quantity, 1, LIMITS.quantity, "The amount") });
  });

  const steps: Step[] = [];
  const given: any[] = Array.isArray(raw?.steps) ? raw.steps : [];
  if (given.length < 1 || given.length > LIMITS.steps) fields["steps"] = `Add 1 to ${LIMITS.steps} steps.`;
  else given.forEach((entry, at) => {
    const path = `steps.${at}`;
    const kind = Object.hasOwn(STEP_KINDS, entry?.kind ?? "") ? STEP_KINDS[entry.kind as Step["kind"]] : null;
    const why = !kind ? "There is no such step."
      : kind.needs && kind.needs.where !== where ? kind.needs.why
      : kind.most && steps.filter((step) => step.kind === entry.kind).length >= kind.most.count ? kind.most.why : null;
    if (!kind || why) return void (fields[`${path}.kind`] = why!);
    steps.push(kind.read(entry, path, { fields, where, animations }));
  });

  const endingOf = (key: "success" | "failure"): Ending => ({
    message: words(fields, `${key}.message`, raw?.[key]?.message, LIMITS.text, "The message", false),
    tool_chance: percent(fields, `${key}.tool_chance`, station ? 0 : raw?.[key]?.tool_chance, 0, "The chance"),
    wait: whole(fields, `${key}.wait`, raw?.[key]?.wait ?? 0, 0, LIMITS.wait, "The wait in ms"),
  });
  const success = endingOf("success"), failure = endingOf("failure");
  const texts = { ...BLANK.texts };
  for (const key of TEXT_KEYS) texts[key] = words(fields, `texts.${key}`, raw?.texts?.[key], LIMITS.text, "The text", false) || texts[key];

  const body = { ...BODY };
  if (where === "creatures" && raw?.body) {
    if (raw.body.who !== "anyone" && raw.body.who !== "group") fields["body.who"] = "Pick who may.";
    Object.assign(body, { looted: raw.body.looted !== false, who: raw.body.who, stays: whole(fields, "body.stays", raw.body.stays, 0, LIMITS.stays, "How long it stays, in ms,"), goes: raw.body.goes !== false });
  }
  const spots = { ...SPOTS };
  if (where === "tiles" && raw?.spots) {
    spots.rests = whole(fields, "spots.rests", raw.spots.rests, 0, LIMITS.rests, "How long it stays bare, in ms,");
    spots.around = whole(fields, "spots.around", raw.spots.around, 0, LIMITS.around, "The distance around it");
  }
  const named_usual = where === "anywhere" ? raw?.usual ?? null : null, usual = named_usual === null ? null : whole(fields, "usual", named_usual, 1, Number.MAX_SAFE_INTEGER, "The rule set");

  if (Object.keys(fields).length) return wrong(fields);
  return { ok: true, name, definition: { where, verb, reach, tool, uses, level, peace: raw?.peace !== false, steps, success, failure, texts, body, spots, usual } };
}
