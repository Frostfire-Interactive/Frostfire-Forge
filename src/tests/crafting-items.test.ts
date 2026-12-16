import { describe, expect, test } from "bun:test";
import { bindingOf, isSellable, isSoulbound } from "../systems/consumables";

// The item options crafting brings: whether vendors buy an item, and how it binds to its owner.
describe("how an item binds", () => {
  test("the binding column names it: none, soulbound, or bound when equipped", () => {
    expect(bindingOf({ binding: "soulbound" } as any)).toBe("soulbound");
    expect(bindingOf({ binding: "equip" } as any)).toBe("equip");
    expect(bindingOf({ binding: "none" } as any)).toBe("none");
  });

  test("an item made before the binding column, marked soulbound, is soulbound", () => {
    expect(bindingOf({ soulbound: 1 } as any)).toBe("soulbound");
    expect(bindingOf({ soulbound: true, binding: "none" } as any)).toBe("soulbound");
  });

  test("anything else binds never", () => {
    expect(bindingOf({ binding: "always" } as any)).toBe("none");
    expect(bindingOf({} as any)).toBe("none");
    expect(bindingOf(null)).toBe("none");
  });

  test("only a soulbound item counts as soulbound: one bound when equipped is not, until it is", () => {
    expect(isSoulbound({ binding: "soulbound" } as any)).toBe(true);
    expect(isSoulbound({ binding: "equip" } as any)).toBe(false);
  });
});

describe("whether vendors buy an item", () => {
  test("they do unless it says not", () => {
    expect(isSellable({ sellable: 0 } as any)).toBe(false);
    expect(isSellable({ sellable: false } as any)).toBe(false);
    expect(isSellable({ sellable: 1 } as any)).toBe(true);
    expect(isSellable({} as any)).toBe(true);
  });
});
