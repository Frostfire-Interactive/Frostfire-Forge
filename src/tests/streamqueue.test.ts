import { describe, expect, test } from "bun:test";
import { backedUpQueues, STREAM_QUEUE_LINE } from "../socket/streamqueue";

const KB = 1024;

describe("backed-up stream queues", () => {
  test("one big send over the line is not reported, only noted for the next look", () => {
    const { backedUp, over } = backedUpQueues(new Map(), [{ id: "a", bytes: 266 * KB }, { id: "b", bytes: 10 * KB }]);
    expect(backedUp).toEqual([]);
    expect([...over]).toEqual([["a", 266 * KB]]);
  });

  test("a queue still over the line and not draining is reported, largest first", () => {
    const last = new Map([["a", 300 * KB], ["b", 400 * KB]]);
    const { backedUp } = backedUpQueues(last, [{ id: "a", bytes: 310 * KB }, { id: "b", bytes: 500 * KB }]);
    expect(backedUp.map((q) => q.id)).toEqual(["b", "a"]);
  });

  test("a queue draining by more than a tenth, or back under the line, is not reported", () => {
    const last = new Map([["a", 600 * KB], ["b", 300 * KB]]);
    const { backedUp, over } = backedUpQueues(last, [{ id: "a", bytes: 400 * KB }, { id: "b", bytes: STREAM_QUEUE_LINE }]);
    expect(backedUp).toEqual([]);
    expect([...over.keys()]).toEqual(["a"]);
  });
});
