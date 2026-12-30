import { afterEach, expect, test } from "bun:test";
import skeletons from "../systems/skeletons";

const MAP = "battle-skeletons";
const names = (): string[] => skeletons.getInRadius(MAP, 0, 0, 1000).map((one) => one.username).sort();
afterEach(() => skeletons.clearMap(MAP));

test("clear takes away one player's skeletons on one map, whatever the case of the name", () => {
  skeletons.spawn(MAP, 1, 1, "Alice");
  skeletons.spawn(MAP, 2, 2, "Alice");
  skeletons.spawn(MAP, 3, 3, "Bob");
  skeletons.spawn("elsewhere-skeletons", 3, 3, "Alice");
  skeletons.clear(MAP, "alice");
  expect(names()).toEqual(["Bob"]);
  expect(skeletons.getInRadius("elsewhere-skeletons", 0, 0, 100).length).toBe(1);
  skeletons.clearMap("elsewhere-skeletons");
});

test("clear after a time: it lies until then, and never longer than it would have", async () => {
  const bones = skeletons.spawn(MAP, 1, 1, "Alice")!, before = bones.expiresAt;
  skeletons.clear(MAP, "Alice", skeletons.SKELETON_TTL_MS * 2);
  expect(bones.expiresAt).toBe(before);
  skeletons.clear(MAP, "Alice", 30);
  expect(names()).toEqual(["Alice"]);
  await Bun.sleep(60);
  expect(skeletons.get(bones.id)).toBeUndefined();
});
