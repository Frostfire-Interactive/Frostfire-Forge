import { expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));
mock.module("../services/assetCache", () => ({ default: { get: async () => [{ name: "Iron Helm", type: "equipment", equipment_slot: "helmet", stat_armor: 3 }] } }));

const { withLootDetails } = await import("../systems/lootview");

test("loot carries its item's stats for the tooltip, whatever the case of its name; an unknown one is left as it is", async () => {
  const [helm, other] = await withLootDetails([{ index: 0, itemName: "iron helm", quantity: 1 }, { index: 1, itemName: "Nothing", quantity: 2 }]);
  expect(helm).toMatchObject({ index: 0, itemName: "iron helm", quantity: 1, item: { equipment_slot: "helmet", stat_armor: 3 } });
  expect(other).toEqual({ index: 1, itemName: "Nothing", quantity: 2 });
});
