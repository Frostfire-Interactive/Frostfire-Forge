import { afterEach, expect, test } from "bun:test";
import { layerKey, tableOf, tablesSeeing, useLayerTables } from "../cluster/layerkey";
import { snapshotTable } from "../cluster/handoff";
import { splitBlocks } from "../cluster/split";
import { LayerManager } from "../services/layermanager";

afterEach(() => useLayerTables(null));

test("each layer's split is turned by its number: the same part of the map goes to another node on each layer", () => {
  const nodes = ["node-1", "node-2", "node-3", "node-4"];
  const layer1 = splitBlocks(2, 1, nodes);
  const layer2 = splitBlocks(2, 1, nodes, undefined, 1);
  const layer3 = splitBlocks(2, 1, nodes, undefined, 2);
  for (const block of ["0,0", "1,0"]) {
    const owners = new Set([layer1.get(block), layer2.get(block), layer3.get(block)]);
    expect(owners.size).toBe(3);
  }
  // Turned all the way round, it is the first layer's split again.
  expect(splitBlocks(2, 1, nodes, undefined, 4)).toEqual(layer1);
});

test("without a table per layer, everything is owned through the map's table, as before", () => {
  expect(tableOf("main.json", "main:layer_3")).toBe("main");
  expect(tablesSeeing("main", null)).toEqual(["main"]);
  expect(tablesSeeing("main", "main:layer_2")).toEqual(["main"]);
  expect(snapshotTable({ map: "main", layer: 3 })).toBe("main");
});

test("with a table per layer, a player goes by their layer's table and something shared is seen from every layer", () => {
  useLayerTables(() => [1, 2, 3]);
  expect(tableOf("main.json", "main:layer_1")).toBe("main");
  expect(tableOf("main", "main:layer_3")).toBe(layerKey("main", 3));
  // A shared creature or world object is owned through layer 1 ...
  expect(tableOf("main", null)).toBe("main");
  // ... and mirrored to the owners of its spot on every layer.
  expect(tablesSeeing("main", null)).toEqual(["main", layerKey("main", 2), layerKey("main", 3)]);
  expect(tablesSeeing("main", "main:layer_2")).toEqual([layerKey("main", 2)]);
  expect(snapshotTable({ map: "main", layer: 2 })).toBe(layerKey("main", 2));
  expect(snapshotTable({ map: "main" })).toBe("main");
});

test("with layer ownership, a party member is not moved onto the leader's layer where another node owns it", () => {
  const manager = new LayerManager({ maxPlayersPerBlock: 10 });
  // This node owns layer 1 everywhere and layer 2 only in block 0,0.
  manager.useLayerOwnership({
    layersOf: () => [1, 2],
    ownsHere: (_map, layer, x) => layer === 1 || x < 4096,
  });
  expect(manager.assignPlayerToLayer("leader", "main", 100, 100, "main:layer_2")).toBe("main:layer_2");
  expect(manager.assignPlayerToLayer("member", "main", 5000, 100)).toBe("main:layer_1");
  manager.syncPartyToLeaderLayer("leader", ["member"], "main");
  expect(manager.getPlayerLayer("member")).toBe("main:layer_1");
});

test("with layer ownership and every owned layer full, the least crowded owned layer takes the player", () => {
  const manager = new LayerManager({ maxPlayersPerBlock: 1 });
  manager.useLayerOwnership({ layersOf: () => [1, 2, 3], ownsHere: (_map, layer) => layer !== 2 });
  expect(manager.assignPlayerToLayer("1", "main", 10, 10)).toBe("main:layer_1");
  expect(manager.assignPlayerToLayer("2", "main", 10, 10)).toBe("main:layer_3");
  // Layers 1 and 3 are full and layer 2 is another node's: over the cap on an owned one, never on layer 2.
  expect(["main:layer_1", "main:layer_3"]).toContain(manager.assignPlayerToLayer("3", "main", 10, 10));
});
