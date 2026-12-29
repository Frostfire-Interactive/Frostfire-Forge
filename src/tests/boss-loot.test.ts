import { describe, expect, test } from "bun:test";
import { bossShares } from "../systems/creatures/bossloot";
import type { CorpseItem } from "../systems/creatures/loot";

const item = (itemName: string): CorpseItem => ({ index: 0, itemName, quantity: 1, quality: "common", iconUrl: "" });
const group = Array.from({ length: 20 }, (_, i) => `p${i}`);
const sword = item("Sword"), bread = item("Bread"), relic = item("Relic");
const pieces = (n: number) => Array.from({ length: n }, () => sword);
const deps = (own: CorpseItem[] = [bread], allowed: (name: string) => boolean = () => true) => ({
  own: async () => own,
  sort: (i: CorpseItem) => (i.itemName === "Sword" ? "gear" as const : i.itemName === "Relic" ? "quest" as const : "other" as const),
  mayHaveGear: async (name: string) => allowed(name),
});
const holders = (shares: Map<string, CorpseItem[]>, name: string) => [...shares].filter(([, items]) => items.some((i) => i.itemName === name)).map(([who]) => who);

describe("the loot of a boss in a dungeon copy", () => {
  test("its pieces go to as many players, and everyone else has no item", async () => {
    const shares = await bossShares(group, pieces(5), deps());
    expect(shares.size).toBe(20);
    expect(holders(shares, "Sword")).toHaveLength(5);
    expect([...shares.values()].filter((items) => items.length === 0)).toHaveLength(15);
  });

  test("who gets them is random", async () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) for (const name of holders(await bossShares(group, pieces(5), deps()), "Sword")) seen.add(name);
    expect(seen.size).toBe(20);
  });

  test("a player's own roll never adds gear", async () => {
    const shares = await bossShares(group, pieces(5), deps([sword, sword, bread]));
    for (const items of shares.values()) expect(items.filter((i) => i.itemName === "Sword").length).toBeLessThanOrEqual(1);
    expect(holders(shares, "Sword")).toHaveLength(5);
  });

  test("a piece a player may not have goes to the next one", async () => {
    const shares = await bossShares(group, pieces(5), deps([], (name) => ["p1", "p2", "p3", "p4", "p5"].includes(name)));
    expect(holders(shares, "Sword").sort()).toEqual(["p1", "p2", "p3", "p4", "p5"]);
  });

  test("a small group gets one piece each at most", async () => {
    const shares = await bossShares(["a", "b"], pieces(5), deps([]));
    expect([...shares.values()].map((items) => items.length)).toEqual([1, 1]);
  });

  test("an item a quest still needs is everyone's", async () => {
    expect(holders(await bossShares(group, pieces(5), deps([relic, bread])), "Relic")).toHaveLength(20);
  });

  test("every item of a player has its own index", async () => {
    for (const items of (await bossShares(group, pieces(20), deps([relic, bread]))).values()) expect(items.map((i) => i.index)).toEqual([0, 1, 2]);
  });
});
