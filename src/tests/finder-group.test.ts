import { beforeEach, describe, expect, mock, test } from "bun:test";
import { characterDatabaseModule as databaseModule } from "./setup";
import type { Entry } from "../systems/finder/queue";

/** The parties table, held in memory: the statements systems/parties.ts sends. */
let table: Array<{ id: number; leader: string; members: string; raid: number }> = [];
let next = 1;
async function database(sql: string, params: any[] = []): Promise<any> {
  if (sql.startsWith("SELECT id, leader, members, raid, dungeon_choice FROM parties")) return table.map((row) => ({ ...row }));
  if (sql.startsWith("INSERT INTO parties")) {
    table.push({ id: next, leader: params[0], members: params[1], raid: 0 });
    return { lastInsertRowid: next++, affectedRows: 1 };
  }
  if (sql.startsWith("UPDATE parties SET members = ? WHERE id = ? AND members = ?")) {
    const row = table.find((one) => one.id === params[1] && one.members === params[2]);
    if (row) row.members = params[0];
    return { affectedRows: row ? 1 : 0 };
  }
  if (sql.startsWith("UPDATE parties SET raid = 1")) table.find((one) => one.id === params[0])!.raid = 1;
  if (sql.startsWith("DELETE FROM parties")) table = table.filter((row) => row.id !== params[0]);
  return { affectedRows: 1 };
}
mock.module("../controllers/sqldatabase", () => databaseModule({ default: database }));

const { clearCaches } = await import("../services/datacache");
const { default: parties } = await import("../systems/parties");
const { copyBook } = await import("../systems/dungeons/copybook");
const { freePlaces, makeParty } = await import("../systems/finder/group");

let since = 0;
const entry = (names: string[], more: Partial<Entry> = {}): Entry => ({
  id: names[0]!, partyId: null, seats: names.map((name) => ({ name, role: "damage" as const })), dungeonId: 1, since: ++since, refill: false, ...more,
});
let joined: string[] = [];
const making = (away: string[] = []) => ({
  online: async (name: string) => !away.includes(name),
  joined: async (name: string, _party: number, members: string[]) => { joined.push(`${name}:${members.length}`); },
});

describe("making the party", () => {
  beforeEach(async () => {
    table = [];
    joined = [];
    await clearCaches();
  });

  test("five players on their own become one party, led by who waited longest, and all are shown it whole", async () => {
    const id = await makeParty([entry(["ann"]), entry(["bob"]), entry(["cat"]), entry(["dov"]), entry(["eve"])], making());
    expect(await parties.getPartyMembers(id!)).toEqual(["ann", "bob", "cat", "dov", "eve"]);
    expect(await parties.getPartyLeader(id!)).toBe("ann");
    expect(joined).toEqual(["bob:5", "cat:5", "dov:5", "eve:5"]);
  });

  test("the larger party takes the smaller one in", async () => {
    await parties.create("ann", "bob");
    await parties.create("cat", "dov");
    const small = (await parties.getPartyId("ann"))!, large = (await parties.getPartyId("cat"))!;
    await parties.add("eve", large);
    expect(await makeParty([entry(["ann", "bob"], { partyId: small }), entry(["cat", "dov", "eve"], { partyId: large })], making())).toBe(large);
    expect(await parties.getPartyMembers(large)).toEqual(["cat", "dov", "eve", "ann", "bob"]);
    expect(await parties.getPartyId("ann")).toBe(large);
    expect(await parties.getAllParties()).toHaveLength(1);
  });

  test("more than a party holds is made a raid group", async () => {
    const names = Array.from({ length: 20 }, (_, i) => `p${i}`), id = (await makeParty(names.map((name) => entry([name])), making()))!;
    expect(await parties.getPartyMembers(id)).toEqual(names);
    expect(await parties.isRaid(id)).toBe(true);
  });

  test("nothing is made when someone is gone or in another party by now", async () => {
    expect(await makeParty([entry(["ann"]), entry(["bob"])], making(["bob"]))).toBeNull();
    await parties.create("bob", "cat");
    expect(await makeParty([entry(["ann"]), entry(["bob"])], making())).toBeNull();
    expect(await parties.getPartyId("ann")).toBeNull();
  });
});

describe("the group's place in the copies", () => {
  const copy = (key: string, entered: string[], openedAt: number) => ({ key, dungeonId: 7, size: 5 as const, entered, nodeId: null, openedAt, bossTotal: 1, cleared: false, emptySince: null });
  const lists = async () => Object.fromEntries((await copyBook().list(7)).map((one) => [one.key, one.entered]));

  test("a new group brings no older copy along; one who comes later takes the place of who left", async () => {
    await copyBook().put(copy("a", ["ann", "zoe"], 1));
    await freePlaces(7, ["ann", "bob"], []);
    expect(await lists()).toEqual({ a: ["zoe"] });
    await copyBook().put(copy("b", ["ann", "bob", "gone"], 2));
    await copyBook().put(copy("c", ["new"], 3));
    await freePlaces(7, ["ann", "bob", "new"], ["ann", "bob"]);
    expect(await lists()).toEqual({ a: ["zoe"], b: ["ann", "bob"], c: [] });
  });
});
