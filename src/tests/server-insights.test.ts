import { beforeEach, describe, expect, test } from "bun:test";
import { forgetProblems, loopLoad, noteProblem, PROBLEMS_KEPT, problemsNow, readLoop, watchLoop, watchServer } from "../modules/serverinsights";

beforeEach(forgetProblems);

describe("the server's problems", () => {
  test("are told the latest first, the same one again counted, whatever number is in it", () => {
    noteProblem("error", "Row 12 could not be saved", 1000);
    noteProblem("warn", "Slow query: 80 ms", 2000);
    noteProblem("error", "Row 13 could not be saved", 3000);
    expect(problemsNow()).toEqual({
      errors: 2, warnings: 1,
      problems: [
        { level: "error", message: "Row 13 could not be saved", count: 2, first: 1000, last: 3000 },
        { level: "warn", message: "Slow query: 80 ms", count: 1, first: 2000, last: 2000 },
      ],
    });
  });

  test("are kept to a number, the one not seen for longest going first, and still counted in all", () => {
    const name = (i: number) => `problem ${String.fromCharCode(97 + Math.floor(i / 26), 97 + (i % 26))}`;
    for (let i = 0; i <= PROBLEMS_KEPT; i++) noteProblem("warn", name(i), i);
    const { problems, warnings } = problemsNow();
    expect([problems.length, warnings]).toEqual([PROBLEMS_KEPT, PROBLEMS_KEPT + 1]);
    expect(problems.some((problem) => problem.message === name(0))).toBe(false);
  });

  test("show no address, password or key, and are cut short", () => {
    noteProblem("error", `Login of ada@example.com from 10.1.2.3 failed: password=hunter2, token: "abc", key ${"a1".repeat(30)}`);
    const [{ message }] = problemsNow().problems;
    expect(message).toBe("Login of [email] from [address] failed: password=[hidden], token: [hidden], key [hidden]");
    forgetProblems();
    noteProblem("error", "x ".repeat(5000));
    expect(problemsNow().problems[0].message).toMatch(/^x x .+\.\.\.$/);
    expect(problemsNow().problems[0].message.length).toBe(1000);
  });
});

describe("the event loop", () => {
  test("is not measured while the server is still starting", async () => {
    watchServer();
    const until = performance.now() + 1100;
    while (performance.now() < until);
    await Bun.sleep(20);
    expect(readLoop()).toEqual({ delayMs: null, stallMs: null });
    // nor does what held it up before it was watched count afterwards
    watchLoop();
    await Bun.sleep(1050);
    expect(readLoop().stallMs!).toBeLessThan(1000);
  });

  test("is as late as its work makes it on average, and held up as long as its longest piece of work", async () => {
    watchLoop();
    await Bun.sleep(1050);
    readLoop();
    const until = performance.now() + 1500;
    while (performance.now() < until) {
      const work = performance.now() + 60;
      while (performance.now() < work);
      await Bun.sleep(60);
    }
    const load = loopLoad();
    // one look in several is late by a whole piece of work, the rest by next to nothing
    expect(load.delayMs!).toBeGreaterThan(3);
    expect(load.delayMs!).toBeLessThan(load.stallMs!);
    expect(load.stallMs!).toBeGreaterThan(35);
    expect(readLoop().delayMs).toBeGreaterThan(3);
    // too soon after a reading to say more than it did
    expect(loopLoad()).toEqual(readLoop());
  });
});
