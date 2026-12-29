import { expect, test } from "bun:test";
import { poolsMoved, poolsToConfirm } from "../socket/settledstats";

const hero = (health = 100) => ({ wt: { readyState: 1 }, stats: { health, total_max_health: 100, mana: 50, total_max_mana: 50 } });

test("pools at rest are confirmed once", () => {
  const p = hero();
  expect([poolsToConfirm(p), poolsToConfirm(p), poolsToConfirm(p)]).toEqual([true, false, false]);
});

test("a change of the pools is confirmed again", () => {
  const p = hero();
  poolsToConfirm(p);
  p.stats.health = 60;
  expect([poolsToConfirm(p), poolsToConfirm(p)]).toEqual([true, false]);
});

test("hit and healed back between two ticks: what was told by datagram is confirmed though the pools are the same", () => {
  const p = hero();
  poolsToConfirm(p);
  poolsMoved(p);
  expect([poolsToConfirm(p), poolsToConfirm(p)]).toEqual([true, false]);
});

test("stats worked out anew with the same pools are not told again, and a closed connection is told nothing", () => {
  const p = hero();
  poolsToConfirm(p);
  p.stats = { ...p.stats };
  expect(poolsToConfirm(p)).toBe(false);
  expect(poolsToConfirm({ ...hero(), wt: { readyState: 3 } })).toBe(false);
});
