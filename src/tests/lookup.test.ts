import { describe, expect, test } from "bun:test";
import { byAnyCase, byId, byMap, byName, finder } from "../modules/lookup";

describe("one of a held list by its key", () => {
  const items = () => [{ id: 1, name: "Iron Sword" }, { id: 2, name: "Bread" }, { id: 3, name: "bread" }];

  test("is found by name, in any case, by id and by map name; the first of several, as find() has it", () => {
    const list = items();
    expect(byName(list, "bread")).toBe(list[2]);
    expect(byAnyCase(list, "BREAD")).toBe(list[1]);
    expect(byAnyCase(list, "iron sword")).toBe(list[0]);
    expect(byId(list, "2")).toBe(list[1]);
    const maps = [{ name: "cave.json" }, { name: "inn" }];
    expect([byMap(maps, "cave"), byMap(maps, "cave.json"), byMap(maps, "inn.json")]).toEqual([maps[0], maps[0], maps[1]]);
  });

  test("is undefined where there is none, no list, or empty places in it", () => {
    expect(byName(items(), "Cheese")).toBeUndefined();
    expect(byName(null, "Bread")).toBeUndefined();
    expect(byName(undefined, "Bread")).toBeUndefined();
    expect(byAnyCase([null, { name: null }, { name: "Bread" }] as any[], "bread")).toEqual({ name: "Bread" });
    expect(byAnyCase(items(), undefined)).toBeUndefined();
  });

  test("is never out of date in a list changed where it stands", () => {
    const list = items();
    expect(byName(list, "Bread")).toBe(list[1]);
    // renamed, added, taken out, moved
    list[1].name = "Rye Bread";
    expect(byName(list, "Bread")).toBeUndefined();
    expect(byName(list, "Rye Bread")).toBe(list[1]);
    list.push({ id: 4, name: "Bread" });
    expect(byName(list, "Bread")?.id).toBe(4);
    list.splice(0, 1);
    expect(byName(list, "Iron Sword")).toBeUndefined();
    expect(byName(list, "Bread")?.id).toBe(4);
    list.reverse();
    expect(byName(list, "Bread")?.id).toBe(4);
    list[0] = { id: 9, name: "Bread" };
    expect(byName(list, "Bread")?.id).toBe(9);
  });

  test("goes through the list once, however often it is asked", () => {
    let read = 0;
    const find = finder<{ name: string }, string>((one) => { read++; return one.name; });
    const list = Array.from({ length: 500 }, (_, i) => ({ name: `n${i}` }));
    for (let i = 0; i < 100; i++) expect(find(list, "n400")).toBe(list[400]);
    expect(read).toBe(500 + 100);
  });
});
