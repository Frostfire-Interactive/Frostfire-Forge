import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { join } from "path";
import { coalesced } from "../cluster/strip";

describe("link partners worked out once per burst of block changes", () => {
  test("any number of calls within the wait run it once, after the wait", () => {
    const timers: Array<() => void> = [];
    let runs = 0;
    const follow = coalesced(() => runs++, 50, (fn) => timers.push(fn));
    for (let i = 0; i < 500; i++) follow();
    expect(runs).toBe(0);
    expect(timers).toHaveLength(1);
    timers.shift()!();
    expect(runs).toBe(1);
    follow();
    expect(timers).toHaveLength(1);
    timers.shift()!();
    expect(runs).toBe(2);
  });

  test("the cluster follows block changes through it, and works them out at once on start", () => {
    const index = readFileSync(join(import.meta.dir, "..", "cluster", "index.ts"), "utf8");
    expect(index).toContain("const follow = coalesced(followNow, LINK_FOLLOW_MS);");
    expect(index).toContain("stopFollowing = blocks.onChange(follow);");
    expect(index.indexOf("followNow();")).toBeGreaterThan(index.indexOf("const follow = coalesced("));
  });
});
