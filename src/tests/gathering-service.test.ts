import { describe, expect, spyOn, test } from "bun:test";
import { GatherService, REASONS, type Gatherer, type Play, type ReasonKey } from "../systems/gathering/service";
import { GatherSpawner } from "../systems/gathering/spawner";
import type { CastStep } from "../systems/activities/model";
import type { GatherArea } from "../systems/gathering/types";
import { openGrid, playing, seeded } from "./gathering-helpers";
const { default: log } = await import("../modules/logger");

const area: GatherArea = {
  id: 1, map: "main", x: 500, y: 500, radius: 64, size: 32, item: "Copper Ore",
  rule_id: 1, max_nodes: 1, respawn_min_s: 10, respawn_max_s: 20, enabled: true, stays: false,
};

const ore = [{ item: "Copper Ore", quantity: 3 }];

function setup(options: { give?: () => Promise<boolean>; room?: boolean; roll?: () => number; play?: Play | null; stays?: boolean } = {}) {
  const spawner = new GatherSpawner(() => openGrid(), {}, seeded(2));
  spawner.setAreas([{ ...area, stays: options.stays ?? false }], 0);
  spawner.setLayers(new Map([["main", ["L1"]]]), 0);
  spawner.tick(0);
  const node = spawner.nodesOn("main", "L1")[0]!;
  const players = new Map<string, Gatherer>();
  const add = (id: string, overrides: Partial<Gatherer> = {}) =>
    players.set(id, { id, username: id, map: "main", layerId: "L1", x: node.x + 10, y: node.y, dead: false, stunned: false, casting: false, moving: false, inCombat: false, ...overrides });
  const waiting: Array<() => void> = [];
  const given: Array<[string, string, number]> = [];
  const service = new GatherService({
    spawner,
    gatherer: (id) => players.get(id) ?? null,
    playOf: () => (options.play === undefined ? playing() : options.play),
    hasRoomFor: async () => options.room ?? true,
    later: (run) => void waiting.push(run),
    r: options.roll ?? seeded(3),
    now: () => 1000,
  });
  /** Lets every awaited check settle, then closes the open windows. */
  const closeWindows = async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
    for (const run of waiting.splice(0)) run();
  };
  const start = (id: string, nodeId: unknown = node.id) => service.start(id, nodeId, ore);
  const finish = (id: string, gives = ore) =>
    service.finish(id, node.id, gives, options.give ?? (async (winner) => (given.push(...gives.map(({ item, quantity }): [string, string, number] => [winner.username, item, quantity])), true)));
  return { spawner, node, add, start, finish, given, closeWindows, players };
}

describe("GatherService.start", () => {
  const refusals: Array<[string, Partial<Gatherer>, ReasonKey]> = [
    ["too far", { x: 5000 }, REASONS.far],
    ["another layer", { layerId: "L2" }, REASONS.gone],
    ["dead", { dead: true }, REASONS.dead],
    ["stunned", { stunned: true }, REASONS.stunned],
    ["casting", { casting: true }, REASONS.casting],
    ["moving", { moving: true }, REASONS.moving],
    ["in combat", { inCombat: true }, REASONS.combat],
  ];
  for (const [what, overrides, reason] of refusals) {
    test(`refuses a player who is ${what}`, async () => {
      const { add, start } = setup();
      add("alice", overrides);
      expect(await start("alice")).toEqual({ ok: false, reason });
    });
  }

  test("refuses when the bags are full", async () => {
    const { add, start } = setup({ room: false });
    add("alice");
    expect(await start("alice")).toEqual({ ok: false, reason: REASONS.full });
  });

  test("refuses a node that does not exist", async () => {
    const { add, start } = setup();
    add("alice");
    expect(await start("alice", 999)).toEqual({ ok: false, reason: REASONS.gone });
  });

  test("lets a player in range start", async () => {
    const { node, add, start } = setup();
    add("alice");
    expect(await start("alice")).toEqual({ ok: true, node });
  });
});

describe("GatherService.finish", () => {
  test("gives what was asked for once, and the node is gone", async () => {
    const { spawner, node, add, finish, given, closeWindows } = setup();
    add("alice");
    const done = finish("alice");
    await closeWindows();
    const outcome = await done;
    expect(outcome.ok).toBe(true);
    expect(given).toEqual([["alice", "Copper Ore", 3]]);
    expect(spawner.get(node.id)).toBeUndefined();
  });

  test("two players finishing together: one gets it, the other is told someone else did", async () => {
    for (const [roll, winner, loser] of [[0, "alice", "bob"], [0.99, "bob", "alice"]] as const) {
      const { add, finish, given, closeWindows } = setup({ roll: () => roll });
      add("alice");
      add("bob");
      const alice = finish("alice");
      const bob = finish("bob");
      await closeWindows();
      const outcomes = { alice: await alice, bob: await bob };
      expect(outcomes[winner].ok).toBe(true);
      expect(outcomes[loser]).toEqual({ ok: false, reason: REASONS.lost });
      expect(given.map(([u]) => u)).toEqual([winner]);
    }
  });

  test("a claimant who walked away during the window does not void the other", async () => {
    for (const roll of [0, 0.99]) {
      const { add, finish, given, closeWindows, players } = setup({ roll: () => roll });
      add("alice");
      add("bob");
      const alice = finish("alice");
      const bob = finish("bob");
      await new Promise((resolve) => setTimeout(resolve, 0));
      players.get("bob")!.x = 5000;
      await closeWindows();
      const [a, b] = [await alice, await bob];
      expect(a.ok).toBe(true);
      expect(b.ok).toBe(false);
      expect(given.map(([u]) => u)).toEqual(["alice"]);
    }
  });

  test("a claim after the node was taken loses at once", async () => {
    const { add, finish, given, closeWindows } = setup();
    add("alice");
    add("bob");
    const alice = finish("alice");
    await closeWindows();
    await alice;
    expect(given.length).toBe(1);
    expect(await finish("bob")).toEqual({ ok: false, reason: REASONS.lost });
  });

  test("a node whose item could not be given is put back", async () => {
    const { spawner, node, add, finish, closeWindows } = setup({ give: async () => false });
    add("alice");
    const done = finish("alice");
    await closeWindows();
    expect(await done).toEqual({ ok: false, reason: REASONS.failed });
    expect(spawner.get(node.id)).toBeDefined();
  });

  test("a give that throws puts the node back and is logged", async () => {
    const { spawner, node, add, finish, closeWindows } = setup({ give: async () => { throw new Error("boom"); } });
    add("alice");
    const errors = spyOn(log, "error").mockImplementation(() => {});
    try {
      const done = finish("alice");
      await closeWindows();
      expect(await done).toEqual({ ok: false, reason: REASONS.failed });
      expect(spawner.get(node.id)).toBeDefined();
      expect(errors).toHaveBeenCalledTimes(1);
      expect(errors.mock.calls[0]![0]).toContain("boom");
    } finally {
      errors.mockRestore();
    }
  });

  test("a winner who died before the window closed gets nothing and the node stays", async () => {
    const { spawner, node, add, finish, given, closeWindows, players } = setup();
    add("alice");
    const done = finish("alice");
    await new Promise((resolve) => setTimeout(resolve, 0));
    players.get("alice")!.dead = true;
    await closeWindows();
    expect(await done).toEqual({ ok: false, reason: REASONS.dead });
    expect(given).toEqual([]);
    expect(spawner.get(node.id)).toBeDefined();
  });

  test("a player who walked away during the cast gets nothing", async () => {
    const { spawner, node, add, finish } = setup();
    add("alice", { x: 5000 });
    expect(await finish("alice")).toEqual({ ok: false, reason: REASONS.far });
    expect(spawner.get(node.id)).toBeDefined();
  });

  test("what the rule set cannot give is refused, with a warning, and the node stays", async () => {
    const warned: string[] = [];
    const warn = spyOn(log, "warn").mockImplementation((message: string) => { warned.push(message); });
    try {
      for (const gives of [[{ item: "Gold Bar", quantity: 3 }], [{ item: "Copper Ore", quantity: 5 }], [...ore, ...ore], []]) {
        const { spawner, node, add, finish, given } = setup();
        add("alice");
        expect(await finish("alice", gives)).toEqual({ ok: false, reason: REASONS.failed });
        expect(given).toEqual([]);
        expect(spawner.get(node.id)).toBeDefined();
      }
      expect(warned[0]).toContain("Gold Bar");
      expect(warned).toHaveLength(4);
    } finally {
      warn.mockRestore();
    }
  });
});

describe("the activity's own rules", () => {
  test("its reach is how far a player may stand", async () => {
    const { node, add, start } = setup({ play: playing({}, { reach: 200 }) });
    add("near", { x: node.x + 150 });
    add("far", { x: node.x + 201 });
    expect((await start("near")).ok).toBe(true);
    expect(await start("far")).toEqual({ ok: false, reason: REASONS.far });
  });

  test("one that needs no peace is done in combat, and one whose first step lets them walk begins walking", async () => {
    const step = playing().activity.steps[0] as CastStep;
    const { add, start } = setup({ play: playing({}, { peace: false, steps: [{ ...step, still: false }, step] }) });
    add("alice", { inCombat: true, moving: true });
    expect((await start("alice")).ok).toBe(true);
  });

  test("a node whose rule set is gone cannot be gathered", async () => {
    const { add, start, finish } = setup({ play: null });
    add("alice");
    expect(await start("alice")).toEqual({ ok: false, reason: REASONS.failed });
    expect(await finish("alice")).toEqual({ ok: false, reason: REASONS.failed });
  });
});

describe("a thing that stays once it is used", () => {
  test("is there for everyone, with no draw and no wait for one", async () => {
    const { spawner, node, add, finish, given } = setup({ stays: true });
    add("alice");
    add("bob");
    expect(await Promise.all([finish("alice"), finish("bob")])).toEqual([{ ok: true, node }, { ok: true, node }]);
    expect(given.map(([who]) => who).sort()).toEqual(["alice", "bob"]);
    expect(spawner.get(node.id)).toBeDefined();
  });

  test("asks for the same as any other, and what cannot be given is said", async () => {
    const { add, finish } = setup({ stays: true });
    add("alice", { x: 5000 });
    expect(await finish("alice")).toEqual({ ok: false, reason: REASONS.far });
    add("bob");
    expect(await finish("bob", [{ item: "Gold Bar", quantity: 1 }])).toEqual({ ok: false, reason: REASONS.failed });
    const broken = setup({ stays: true, give: async () => false });
    broken.add("alice");
    expect(await broken.finish("alice")).toEqual({ ok: false, reason: REASONS.failed });
  });
});
