import { describe, expect, test } from "bun:test";
import { BLANK, BODY, LIMITS, ORIGINALS, SPOTS, TEXT_KEYS, TIMING, canFail, fill, readActivity, textsOf, type TextKey } from "../systems/activities/model";

const ITEMS = ["Pickaxe", "Torch", "Copper Ore"];
const ANIMATIONS = ["cast_*", "mine"];
const mining = (over: Record<string, unknown> = {}) => ({
  name: "Mine ore", where: "world", verb: "mine", reach: 120, tool: "hand", uses: [{ item: "torch", quantity: 1 }], level: 5, peace: true,
  steps: [{ kind: "cast", text: "Mining", ms: 3000, still: true, animation: "mine", face: true }],
  success: { message: "Clink.", tool_chance: 2, wait: 0 }, failure: { message: "The rock holds.", tool_chance: 5, wait: 0 }, texts: { ...BLANK.texts }, body: BODY, spots: SPOTS, usual: null, ...over,
});
const step = (over: Record<string, unknown>) => ({ steps: [{ ...mining().steps[0], ...over }] });
const read = (over?: Record<string, unknown>) => readActivity(mining(over), ITEMS, ANIMATIONS);
const fieldsOf = (over: Record<string, unknown>) => {
  const answer = read(over);
  return answer.ok ? [] : Object.keys(answer.fields);
};

describe("the built-in gathering", () => {
  test("says what gathering has always said", () => {
    const said = (key: TextKey, words = {}) => fill(ORIGINALS.gathering.texts[key], { verb: ORIGINALS.gathering.verb, ...words });
    expect(said("gone")).toBe("There is nothing there to gather.");
    expect(said("far")).toBe("You are too far away to gather that.");
    expect(said("dead")).toBe("You can't gather while dead.");
    expect(said("stunned")).toBe("You can't gather while stunned.");
    expect(said("moving")).toBe("You must stand still to gather.");
    expect(said("combat")).toBe("You can't gather while in combat.");
    expect(said("full")).toBe("Your bags are full.");
    expect(said("lost")).toBe("Someone else gathered it.");
    expect(said("failed")).toBe("You could not gather that. Try again.");
    expect(said("profession", { profession: "Mining" })).toBe("You need Mining to gather that.");
    expect(said("skill", { profession: "Mining", skill: 50 })).toBe("Your Mining must be 50 to gather that.");
  });

  test("plays as gathering always has", () => {
    const { reach, tool, uses, level, peace, steps, success } = ORIGINALS.gathering;
    expect({ reach, tool, uses, level, peace }).toEqual({ reach: 100, tool: "none", uses: [], level: 0, peace: true });
    expect(steps).toEqual([{ kind: "cast", text: "Gathering", ms: 1000, still: true, animation: "cast_*", face: false }]);
    expect(success).toEqual({ message: "", tool_chance: 0, wait: 0 });
  });
});

test("words are put into a text, and what is no word of it stays", () => {
  expect(fill("You need {tool} to {verb} {that}.", { tool: "a Pickaxe", verb: "mine" })).toBe("You need a Pickaxe to mine {that}.");
});

describe("reading an activity", () => {
  test("a good one is kept, items by their own spelling", () => {
    const answer = read();
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer.name).toBe("Mine ore");
    expect(answer.definition).toEqual({ ...mining(), name: undefined, uses: [{ item: "Torch", quantity: 1 }] } as any);
  });

  test("what is wrong is said under its field", () => {
    expect(fieldsOf({ name: " " })).toEqual(["name"]);
    expect(fieldsOf({ verb: "" })).toEqual(["verb"]);
    expect(fieldsOf({ where: "moon" })).toEqual(["where"]);
    expect(fieldsOf({ reach: 0 })).toEqual(["reach"]);
    expect(fieldsOf({ reach: LIMITS.reach + 1 })).toEqual(["reach"]);
    expect(fieldsOf({ tool: "pocket" })).toEqual(["tool"]);
    expect(fieldsOf({ level: -1 })).toEqual(["level"]);
    expect(fieldsOf({ steps: [] })).toEqual(["steps"]);
    expect(fieldsOf({ steps: Array(9).fill(mining().steps[0]) })).toEqual(["steps"]);
    expect(fieldsOf(step({ ms: 0 }))).toEqual(["steps.0.ms"]);
    expect(fieldsOf(step({ ms: 600_001 }))).toEqual(["steps.0.ms"]);
    expect(fieldsOf(step({ text: "" }))).toEqual(["steps.0.text"]);
    expect(fieldsOf(step({ kind: "dance" }))).toEqual(["steps.0.kind"]);
    expect(fieldsOf(step({ animation: "juggle" }))).toEqual(["steps.0.animation"]);
    expect(fieldsOf({ uses: [{ item: "Gold", quantity: 1 }] })).toEqual(["uses.0.item"]);
    expect(fieldsOf({ uses: [{ item: "Torch", quantity: 0 }] })).toEqual(["uses.0.quantity"]);
    expect(fieldsOf({ uses: [{ item: "Torch", quantity: 1 }, { item: "TORCH", quantity: 1 }] })).toEqual(["uses.1.item"]);
    expect(fieldsOf({ success: { message: "", tool_chance: 101 } })).toEqual(["success.tool_chance"]);
    expect(fieldsOf({ texts: { ...BLANK.texts, far: "x".repeat(201) } })).toEqual(["texts.far"]);
  });

  test("no animation is allowed, and a text left out or empty is its default again", () => {
    const answer = read({ ...step({ animation: null }), texts: { far: "Closer!", gone: " " } });
    if (!answer.ok) throw new Error(JSON.stringify(answer));
    expect(answer.definition.steps[0]!.animation).toBeNull();
    expect(answer.definition.texts).toEqual({ ...BLANK.texts, far: "Closer!" });
  });
});

describe("the built-in fishing and crafting", () => {
  const said = (which: "fishing" | "crafting", key: TextKey, words = {}) => fill(ORIGINALS[which].texts[key], { verb: ORIGINALS[which].verb, ...words });

  test("fishing plays as it always has", () => {
    const { where, reach, tool, uses, level, peace, steps } = ORIGINALS.fishing;
    expect({ where, reach, tool, uses, level, peace }).toEqual({ where: "tiles", reach: 256, tool: "hand", uses: [], level: 0, peace: true });
    expect(steps).toEqual([{ kind: "line", animation: "cast_*", face: true, bite_from: 3000, bite_to: 10000, react: 5000, reel_from: 1000, reel_to: 60000, walk: 64 }]);
    expect(said("fishing", "gone")).toBe("You can't fish there.");
    expect(said("fishing", "far")).toBe("That is too far away to cast.");
    expect(said("fishing", "unready")).toBe("You can't fish there yet.");
    expect(said("fishing", "tool", { tool: "a Rod" })).toBe("Equip a Rod to fish here.");
    expect(said("fishing", "profession", { profession: "Fishing" })).toBe("You need Fishing to fish here.");
    expect(said("fishing", "skill", { profession: "Fishing", skill: 75 })).toBe("Your Fishing must be 75 to fish here.");
    expect(said("fishing", "stunned")).toBe("You can't fish while stunned.");
    expect(said("fishing", "combat")).toBe("You can't fish while in combat.");
    expect([said("fishing", "failed"), said("fishing", "missed")]).toEqual(["The fish got away.", "The fish got away."]);
    expect(said("fishing", "strayed")).toBe("You walked too far from your line.");
    expect(said("fishing", "stowed", { tool: "Steel Rod" })).toBe("You put away your Steel Rod.");
  });

  test("crafting does, with one bar of the recipe's own name and time, and in combat too", () => {
    const { where, tool, uses, level, peace, steps, success } = ORIGINALS.crafting;
    expect({ where, tool, uses, level, peace }).toEqual({ where: "station", tool: "none", uses: [], level: 0, peace: false });
    expect(steps).toEqual([{ kind: "cast", text: "{recipe}", ms: 1000, recipe_time: true, still: true, animation: "cast_*", face: false }]);
    expect(success.message).toBe(""); // what is made is shown in the loot list
    expect(said("crafting", "gone")).toBe("That recipe does not exist.");
    expect(said("crafting", "unknown")).toBe("You do not know that recipe.");
    expect(said("crafting", "place", { station: "an Anvil" })).toBe("That is made at an Anvil.");
    expect(said("crafting", "far", { station: "a Forge" })).toBe("You are too far from a Forge.");
    expect(said("crafting", "dead")).toBe("You cannot craft while dead.");
    expect(said("crafting", "trading")).toBe("You cannot craft while trading.");
    expect(said("crafting", "profession", { profession: "Smithing" })).toBe("You need Smithing for that.");
    expect(said("crafting", "skill", { profession: "Smithing", skill: 40 })).toBe("You need 40 Smithing for that.");
    expect(said("crafting", "tool", { tool: "Hammer" })).toBe("You need Hammer to make that.");
    expect(said("crafting", "uses", { item: "Iron" })).toBe("You do not have enough Iron.");
    expect(said("crafting", "full")).toBe("Your bags are full.");
    expect(said("crafting", "failed")).toBe("That could not be made. Nothing changed.");
  });

  test("the three can be saved as they are", () => {
    for (const { name, ...definition } of Object.values(ORIGINALS)) expect(readActivity({ name, ...definition }, [], ["cast_*"])).toEqual({ ok: true, name, definition });
  });
});

describe("a line and reel step", () => {
  const line = ORIGINALS.fishing.steps[0]!;
  const fishing = (over: Record<string, unknown> = {}) => fieldsAndWords({ where: "tiles", steps: [{ ...line, ...over }] });
  const fieldsAndWords = (over: Record<string, unknown>) => {
    const answer = read(over);
    return answer.ok ? {} : answer.fields;
  };

  test("needs tiles, and there is one at most", () => {
    expect(fieldsAndWords({ steps: [line] })).toEqual({ "steps.0.kind": "A line needs tiles to be cast on." });
    expect(fieldsAndWords({ where: "station", steps: [line] })).toEqual({ "steps.0.kind": "A line needs tiles to be cast on." });
    expect(fieldsAndWords({ where: "tiles", steps: [line, line] })).toEqual({ "steps.1.kind": "An activity has one line at most." });
    expect(fieldsAndWords({ where: "tiles", steps: [mining().steps[0], line] })).toEqual({});
  });

  test("its times and distance are in range, and end after they begin", () => {
    expect(fishing()).toEqual({});
    expect(Object.keys(fishing({ bite_to: 2999 }))).toEqual(["steps.0.bite_to"]);
    expect(Object.keys(fishing({ reel_to: 999 }))).toEqual(["steps.0.reel_to"]);
    expect(Object.keys(fishing({ bite_from: -1 }))).toEqual(["steps.0.bite_from"]);
    expect(Object.keys(fishing({ react: 0 }))).toEqual(["steps.0.react"]);
    expect(Object.keys(fishing({ reel_to: 600_001 }))).toEqual(["steps.0.reel_to"]);
    expect(Object.keys(fishing({ walk: 4097 }))).toEqual(["steps.0.walk"]);
    expect(Object.keys(fishing({ animation: "juggle" }))).toEqual(["steps.0.animation"]);
  });
});

test("only at a station does a bar take the recipe's time, and it needs none of its own", () => {
  const timed = { ...mining().steps[0], recipe_time: true, ms: undefined };
  expect(fieldsOf({ where: "station", tool: "none", steps: [timed] })).toEqual([]);
  expect(fieldsOf({ steps: [timed] })).toEqual(["steps.0.recipe_time"]);
});

test("the texts of an activity are those it can say", () => {
  const { tiles, station } = { tiles: textsOf("tiles", ORIGINALS.fishing.steps), station: textsOf("station", ORIGINALS.crafting.steps) };
  const news = ["unready", "missed", "strayed", "stowed", "unknown", "place", "trading", "unlooted", "notyours", "bare"];
  expect(textsOf("world", ORIGINALS.gathering.steps)).toEqual(TEXT_KEYS.filter((key) => !news.includes(key)));
  expect(tiles.filter((key) => news.includes(key))).toEqual(["unready", "bare", "missed", "strayed", "stowed"]);
  expect(tiles).not.toContain("lost");
  expect(textsOf("tiles", ORIGINALS.gathering.steps).filter((key) => news.includes(key))).toEqual(["unready", "bare"]);
  expect(station.filter((key) => news.includes(key))).toEqual(["unknown", "place", "trading"]);
});

test("only what is done on tiles uses its spots up", () => {
  const spots = (where: string, given: unknown) => {
    const answer = read({ where, spots: given });
    return answer.ok ? answer.definition.spots : Object.keys(answer.fields);
  };
  expect(spots("tiles", { rests: 300_000, around: 48 })).toEqual({ rests: 300_000, around: 48 });
  expect(spots("tiles", undefined)).toEqual(SPOTS);
  expect(spots("world", { rests: 300_000, around: 48 })).toEqual(SPOTS);
  expect(spots("tiles", { rests: LIMITS.rests + 1, around: -1 })).toEqual(["spots.rests", "spots.around"]);
});

describe("a timing bar", () => {
  const bar = (over = {}) => ({ steps: [{ ...TIMING, ...over }] });

  test("can be a step wherever an activity is done", () => {
    for (const where of ["world", "tiles", "creatures", "anywhere", "station"]) {
      const answer = read({ where, ...bar({ animation: "mine" }) });
      if (!answer.ok) throw new Error(JSON.stringify(answer));
      expect(answer.definition.steps).toEqual([{ ...TIMING, animation: "mine" }]);
    }
  });

  test("its numbers are in range", () => {
    expect(fieldsOf(bar({ zone: 0 }))).toEqual(["steps.0.zone"]);
    expect(fieldsOf(bar({ zone: 101 }))).toEqual(["steps.0.zone"]);
    expect(fieldsOf(bar({ hits: 0 }))).toEqual(["steps.0.hits"]);
    expect(fieldsOf(bar({ misses: -1 }))).toEqual(["steps.0.misses"]);
    expect(fieldsOf(bar({ cross: 0 }))).toEqual(["steps.0.cross"]);
    expect(fieldsOf(bar({ round: 0 }))).toEqual(["steps.0.round"]);
    expect(fieldsOf(bar({ text: "" }))).toEqual(["steps.0.text"]);
  });

  test("it and a line can go wrong, a cast bar can't", () => {
    expect(canFail([TIMING])).toBe(true);
    expect(canFail(ORIGINALS.fishing.steps)).toBe(true);
    expect(canFail(ORIGINALS.gathering.steps)).toBe(false);
  });
});

describe("a dead creature, or anywhere", () => {
  test("what is done on bodies has its own settings, and nothing else has", () => {
    const body = { looted: false, who: "group", stays: 90_000, goes: false };
    const on = (where: string, given: unknown) => {
      const answer = read({ where, body: given });
      return answer.ok ? answer.definition.body : answer.fields;
    };
    expect(on("creatures", body) as unknown).toEqual(body);
    expect(on("world", body)).toEqual(BODY);
    expect(on("creatures", { ...body, who: "me" })).toHaveProperty(["body.who"]);
    expect(on("creatures", { ...body, stays: -1 })).toHaveProperty(["body.stays"]);
  });

  test("only what is done anywhere has a usual rule set", () => {
    const usual = (where: string, given: unknown) => {
      const answer = read({ where, usual: given });
      return answer.ok ? answer.definition.usual : Object.keys(answer.fields);
    };
    expect(usual("anywhere", 7)).toBe(7);
    expect(usual("anywhere", null)).toBeNull();
    expect(usual("tiles", 7)).toBeNull();
    expect(usual("anywhere", "x")).toEqual(["usual"]);
  });

  test("each says its own texts", () => {
    const creatures = textsOf("creatures", []), anywhere = textsOf("anywhere", []);
    for (const key of ["unlooted", "notyours", "lost", "unready", "waiting", "far"] as const) expect(creatures).toContain(key);
    expect(anywhere).toContain("waiting");
    for (const key of ["gone", "far", "lost", "unlooted"] as const) expect(anywhere).not.toContain(key);
    expect(textsOf("station", [])).toContain("waiting");
    expect(textsOf("world", [])).not.toContain("unlooted");
  });
});

test("the wait before the next try is in range, for either ending", () => {
  expect(fieldsOf({ success: { message: "", tool_chance: 0, wait: -1 } })).toEqual(["success.wait"]);
  expect(fieldsOf({ failure: { message: "", tool_chance: 0, wait: LIMITS.wait + 1 } })).toEqual(["failure.wait"]);
  const answer = read({ success: { message: "", tool_chance: 0, wait: 60_000 } });
  expect(answer.ok && answer.definition.success.wait).toBe(60_000);
});
