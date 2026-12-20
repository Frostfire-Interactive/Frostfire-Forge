import { describe, expect, mock, test } from "bun:test";
import { databaseModule, standInFor } from "./setup";

const quest: Quest = {
  id: 1, name: "Rats", zone: null, offer_text: "", description: "", progress_text: "", completion_text: "",
  required_level: 1, quest_level: 1, xp_reward: 50, copper_reward: 100,
  repeatable: "none", next_quest_id: null, sort_order: 0,
  objectives: [],
  rewards: [
    { id: 1, quest_id: 1, item_name: "Bread", quantity: 2, is_choice: false, sort_order: 0 },
    { id: 2, quest_id: 1, item_name: "Sword", quantity: 1, is_choice: true, sort_order: 0 },
    { id: 3, quest_id: 1, item_name: "Shield", quantity: 1, is_choice: true, sort_order: 1 },
  ],
  prerequisites: [],
};

let inventoryCalls: Array<{ name: string; quantity: number }>;
let xpCalls: Array<{ username: string; xp: number }>;
let currencyCalls: Array<{ username: string; amount: any }>;
let inventoryState: Array<{ item: string; quantity: number }>;

function resetAll() {
  inventoryCalls = [];
  xpCalls = [];
  currencyCalls = [];
  // 25 slots, all occupied: bag-full scenario can be built by filling these.
  inventoryState = [];
}

resetAll();

mock.module("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string, _params: any[] = []) => {
    if (sql.includes("SELECT * FROM bags")) return [];
    if (sql.includes("SELECT item FROM inventory")) {
      return inventoryState.map((r) => ({ item: r.item }));
    }
    if (sql.includes("SELECT level FROM stats")) return [{ level: 5 }];
    if (sql.includes("SELECT max_health")) {
      return [{ max_health: 100, health: 100, max_stamina: 100, stamina: 100, xp: 0, max_xp: 100, level: 1 }];
    }
    if (sql.includes("SELECT copper, silver, gold FROM currency")) {
      return [{ copper: 0, silver: 0, gold: 0 }];
    }
    return { affectedRows: 1 };
  },
}));

mock.module("../services/assetCache", () => ({
  default: {
    // The quest definitions call onChange as they load: a file loaded later is handed this stand-in (mock.module outlives its file).
    onChange: () => () => {},
    get: async (key: string) => {
      if (key === "items") return [{ name: "Bread" }, { name: "Sword", type: "equipment", equipment_slot: "weapon" }, { name: "Shield" }];
      return null;
    },
    set: async (_key: string, _value: any) => {},
    add: async (_key: string, _value: any) => {},
  },
}));

const players = new Map<string, any>();
await standInFor("../services/playermanager", () => ({
  default: {
    list: () => Object.fromEntries(players),
    get: (id: string) => players.get(id),
    set: (id: string, value: any) => players.set(id, value),
    add: (id: string, value: any) => players.set(id, value),
    remove: (id: string) => players.delete(id),
    clear: () => players.clear(),
    addNested: (id: string, nestedKey: string, value: any) => players.set(id, { ...(players.get(id) || {}), [nestedKey]: value }),
    setNested: (id: string, nestedKey: string, value: any) => players.set(id, { ...(players.get(id) || {}), [nestedKey]: value }),
  },
}));

await standInFor("../systems/inventory", () => ({
  default: {
    find: async () => [],
    // What the player holds, as the inventory system answers it: a row for each item, under `item`.
    get: async () => inventoryState.map((r) => ({ ...r })),
    add: async (name: string, item: any) => {
      inventoryCalls.push({ name, quantity: item.quantity });
      return { affectedRows: 1 };
    },
    remove: async () => {},
  },
}));

await standInFor("../systems/currency", () => ({
  default: {
    get: async () => ({ copper: 0, silver: 0, gold: 0 }),
    add: async (username: string, amount: any) => {
      currencyCalls.push({ username, amount });
      return { copper: 0, silver: 0, gold: 0 };
    },
  },
}));

await standInFor("../systems/player", () => ({
  default: {
    increaseXp: async (username: string, xp: number) => {
      xpCalls.push({ username, xp });
      return { xp, level: 1, max_xp: 100 };
    },
    synchronizeStats: async () => null,
  },
}));

const rewards = await import("../systems/quests/rewards");

await (await import("../services/datacache")).clearCaches();

describe("quest rewards", () => {
  test("choice validation requires an index only when choices exist", () => {
    expect(rewards.validateChoice(quest, 0)).toBe(true);
    expect(rewards.validateChoice(quest, 1)).toBe(true);
    expect(rewards.validateChoice(quest, 2)).toBe(false);
    expect(rewards.validateChoice(quest, undefined)).toBe(false);
    const noChoice = { ...quest, rewards: quest.rewards.filter((r) => !r.is_choice) };
    expect(rewards.validateChoice(noChoice, undefined)).toBe(true);
  });

  test("grant gives guaranteed plus the chosen item, xp and copper", async () => {
    resetAll();
    const result = await rewards.grant("hero", quest, 1);
    expect(result.ok).toBe(true);
    expect(result.items).toEqual([
      { name: "Bread", quantity: 2 },
      { name: "Shield", quantity: 1 },
    ]);
    expect(inventoryCalls).toHaveLength(2);
    expect(xpCalls).toEqual([{ username: "hero", xp: 50 }]);
    expect(currencyCalls).toHaveLength(1);
    expect(currencyCalls[0]!.amount.copper).toBe(100);
  });

  test("bag-full refusal grants nothing", async () => {
    resetAll();
    // Fill every one of the 25 base slots with unrelated items.
    inventoryState = Array.from({ length: 25 }, (_, i) => ({ item: `Junk${i}`, quantity: 1 }));
    const result = await rewards.grant("hero", quest, 0);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("bag_full");
    expect(inventoryCalls).toHaveLength(0);
    expect(xpCalls).toHaveLength(0);
    expect(currencyCalls).toHaveLength(0);
  });

  test("stacking onto an owned item needs no free slot", async () => {
    resetAll();
    inventoryState = [
      ...Array.from({ length: 24 }, (_, i) => ({ item: `Junk${i}`, quantity: 1 })),
      { item: "Bread", quantity: 1 },
    ];
    const fitting: Quest = { ...quest, rewards: [{ id: 9, quest_id: 1, item_name: "Bread", quantity: 1, is_choice: false, sort_order: 0 }] };
    const result = await rewards.grant("hero", fitting, undefined);
    expect(result.ok).toBe(true);
    expect(inventoryCalls).toHaveLength(1);
  });

  test("worn equipment, which does not stack, needs a free slot a copy even when one is held", async () => {
    resetAll();
    inventoryState = [
      ...Array.from({ length: 23 }, (_, i) => ({ item: `Junk${i}`, quantity: 1 })),
      { item: "Sword", quantity: 1 },
    ];
    const two: Quest = { ...quest, rewards: [{ id: 9, quest_id: 1, item_name: "Sword", quantity: 2, is_choice: false, sort_order: 0 }] };
    const refused = await rewards.grant("hero", two, undefined);
    expect(refused.ok).toBe(false);
    expect(refused.code).toBe("bag_full");
    expect(inventoryCalls).toHaveLength(0);

    const one: Quest = { ...quest, rewards: [{ id: 9, quest_id: 1, item_name: "Sword", quantity: 1, is_choice: false, sort_order: 0 }] };
    const granted = await rewards.grant("hero", one, undefined);
    expect(granted.ok).toBe(true);
    expect(inventoryCalls).toHaveLength(1);
  });
});

describe("quests as a client is sent them", () => {
  test("each reward carries its item's details and icon, any case of its name; one not found is sent as it is", async () => {
    const withMissing: Quest = {
      ...quest,
      rewards: [
        { id: 4, quest_id: 1, item_name: "sword", quantity: 1, is_choice: false, sort_order: 0 },
        { id: 5, quest_id: 1, item_name: "Gold Ring", quantity: 1, is_choice: false, sort_order: 1 },
      ],
    };
    const [sent] = await rewards.withRewardItems([withMissing]);
    expect(sent!.rewards[0]!.item).toMatchObject({ name: "Sword", type: "equipment", equipment_slot: "weapon", iconUrl: null });
    expect(sent!.rewards[1]).toEqual(withMissing.rewards[1]!);
    expect(withMissing.rewards[0]!.item).toBeUndefined();
  });

  test("a quest with no rewards is sent as it is", async () => {
    const none: Quest = { ...quest, rewards: [] };
    expect(await rewards.withRewardItemsOf(none)).toBe(none);
  });
});
