import { describe, expect, test } from "bun:test";
import { allAsShown, asShown, castable, firstRank, highestRanks, hotbarAsShown, learnedBook, ranksDown } from "../systems/spellranks";

const spell = (id: number, name: string, replaces: string | null = null, over: Partial<SpellData> = {}) => ({ id, name, replaces, damage: id * 10, cooldown: 5, ...over }) as SpellData;
const LIST = [spell(3, "bolt_iii", "bolt_ii"), spell(1, "bolt"), spell(2, "bolt_ii", "Bolt"), spell(4, "ward"), spell(5, "bolt_slow")];

describe("ranks of a spell", () => {
  test("are followed down to the first, whatever the order and the case", () => {
    expect(ranksDown(LIST, "bolt_iii").map((s) => s.name)).toEqual(["bolt_iii", "bolt_ii", "bolt"]);
    expect(firstRank(LIST, "bolt_iii")?.name).toBe("bolt");
    expect(firstRank(LIST, "ward")?.name).toBe("ward");
    expect(firstRank(LIST, "gone")).toBeUndefined();
  });

  test("come from what a spell replaces, not from its name", () => {
    expect(firstRank(LIST, "bolt_slow")?.name).toBe("bolt_slow");
  });

  test("that go in a circle, or replace a spell that is gone, end the walk", () => {
    expect(ranksDown([spell(1, "a", "b"), spell(2, "b", "a")], "a").map((s) => s.name)).toEqual(["a", "b"]);
    expect(firstRank([spell(1, "a", "gone")], "a")?.name).toBe("a");
  });

  test("show under the first rank's name and stay what they are", () => {
    expect(asShown(LIST, LIST[0]!)).toMatchObject({ id: 3, name: "bolt", damage: 30 });
    expect(asShown(LIST, LIST[3]!)).toBe(LIST[3]!);
    expect(LIST[0]!.name).toBe("bolt_iii");
    const odd = [...LIST, spell(6, "x", "y"), spell(7, "y", "x"), spell(8, "lost", "gone")];
    expect(allAsShown(odd)).toEqual(odd.map((one) => asShown(odd, one)));
  });
});

describe("the spell book", () => {
  test("holds the highest rank known of each spell, whatever order they were learned in", () => {
    expect([...highestRanks(LIST, ["bolt", "ward", "bolt_iii", "bolt_ii"])].map(([name, s]) => [name, s.id])).toEqual([["bolt", 3], ["ward", 4]]);
    expect(learnedBook(LIST, ["bolt_ii", "bolt", "gone"])).toEqual({ bolt: expect.objectContaining({ id: 2, damage: 20 }) });
  });

  test("a higher rank alone is enough to have the spell", () => {
    expect(Object.keys(learnedBook(LIST, ["bolt_iii"]))).toEqual(["bolt"]);
  });
});

describe("casting", () => {
  const book = learnedBook(LIST, ["bolt", "bolt_ii"]);

  test("casts the highest rank known, whichever rank was asked for", () => {
    for (const asked of [LIST[1]!, LIST[2]!, LIST[0]!]) expect(castable(LIST, asked, book)?.spell).toMatchObject({ id: 2, name: "bolt", damage: 20 });
  });

  test("keeps one cooldown for all ranks", () => {
    const higher = learnedBook(LIST, ["bolt", "bolt_ii", "bolt_iii"]);
    expect(castable(LIST, LIST[1]!, book)?.cooldownId).toBe(1);
    expect(castable(LIST, LIST[0]!, higher)?.cooldownId).toBe(1);
  });

  test("a spell that is not known is not cast", () => {
    expect(castable(LIST, LIST[3]!, book)).toBeNull();
    expect(castable(LIST, LIST[3]!, undefined)).toBeNull();
  });
});

describe("a saved hotbar", () => {
  test("holds each spell once, by the name players see", () => {
    expect(hotbarAsShown(LIST, { 0: "bolt_ii", 1: "ward", 2: "bolt_iii", 3: null })).toEqual({ 0: "bolt", 1: "ward", 2: null, 3: null });
    expect(hotbarAsShown(LIST, { 0: "bolt_ii", 1: "bolt" })).toEqual({ 0: null, 1: "bolt" });
  });

  test("keeps its kind, and stays as it was when there is nothing to change", () => {
    expect(hotbarAsShown(LIST, '{"0":"bolt_iii"}')).toBe('{"0":"bolt"}');
    const bar = { 0: "bolt", 1: "not_a_spell", 2: { item: "bread" } };
    expect(hotbarAsShown(LIST, bar)).toBe(bar);
    expect(hotbarAsShown(LIST, null)).toBeNull();
    expect(hotbarAsShown(LIST, "not json")).toBe("not json");
  });
});
