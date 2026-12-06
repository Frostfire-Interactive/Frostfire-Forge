import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { applyPartyMembers, cacheIfHeld, clearParty, inParty, partyMembersOutOfView } from "../socket/partystate";
import { clusterEnabled } from "../cluster/config";
import playerCache from "../services/playermanager";

test("members set the party and its id", async () => {
  const p: any = { username: "alice", party: [], party_id: null };
  await applyPartyMembers(p, ["alice", "bob"], async (name) => (name === "alice" ? 12 : null));
  expect(p.party).toEqual(["alice", "bob"]);
  expect(p.party_id).toBe(12);
});

test("no members clear the id without asking", async () => {
  const p: any = { username: "alice", party: ["alice", "bob"], party_id: 12 };
  let asked = false;
  await applyPartyMembers(p, [], async () => { asked = true; return 12; });
  expect(p.party).toEqual([]);
  expect(p.party_id).toBeNull();
  expect(asked).toBe(false);
});

test("a failed look-up leaves no stale id", async () => {
  const p: any = { username: "alice", party: [], party_id: 3 };
  await applyPartyMembers(p, ["alice", "bob"], async () => { throw new Error("db"); });
  expect(p.party).toEqual(["alice", "bob"]);
  expect(p.party_id).toBeNull();
});

test("clearParty clears both", () => {
  const p: any = { party: ["alice"], party_id: 4 };
  clearParty(p);
  expect(p).toEqual({ party: [], party_id: null });
});

// The look-up is slow here: the party changes while it runs.
const slowId = (id: number) => () => new Promise<number>((resolve) => setTimeout(() => resolve(id), 20));

test("a clear during the look-up leaves the id null", async () => {
  const p: any = { username: "alice", party: [], party_id: null };
  const update = applyPartyMembers(p, ["alice", "bob"], slowId(5));
  clearParty(p);
  await update;
  expect(p.party).toEqual([]);
  expect(p.party_id).toBeNull();
});

test("a newer update during the look-up sets its own id", async () => {
  const p: any = { username: "alice", party: [], party_id: null };
  const older = applyPartyMembers(p, ["alice", "bob"], slowId(5));
  const newer = applyPartyMembers(p, ["alice"], async () => 7);
  await newer;
  await older;
  expect(p.party).toEqual(["alice"]);
  expect(p.party_id).toBe(7);
});

test("a player who left the cache during the look-up is not put back", async () => {
  const p: any = { id: "9101", username: "gone", party: [], party_id: null };
  playerCache.add(p.id, p);
  const update = applyPartyMembers(p, ["gone", "bob"], slowId(5));
  playerCache.remove(p.id);
  await update;
  cacheIfHeld(playerCache, p);
  expect(playerCache.get(p.id)).toBeUndefined();
});

test("a player still in the cache is written back", async () => {
  const p: any = { id: "9102", username: "here", party: [], party_id: null };
  playerCache.add(p.id, p);
  await applyPartyMembers(p, ["here", "bob"], slowId(5));
  cacheIfHeld(playerCache, p);
  expect(playerCache.get(p.id)).toBe(p);
  playerCache.remove(p.id);
});

const socket = join(import.meta.dir, "..", "socket");
const flat = (text: string) => text.replace(/\s+/g, " ");
const receiver = flat(readFileSync(join(socket, "receiver.ts"), "utf8"));
const social = flat(readFileSync(join(socket, "handlers", "social.ts"), "utf8"));

test("CLUSTER unset means not cluster mode", () => {
  const saved = process.env.CLUSTER;
  delete process.env.CLUSTER;
  try {
    expect(clusterEnabled()).toBe(false);
  } finally {
    if (saved === undefined) delete process.env.CLUSTER;
    else process.env.CLUSTER = saved;
  }
});

test("party-cleared clears the party and its id on every node", () => {
  expect(receiver).toContain("await partyViewChanged(p, () => { clearParty(p); playerCache.set(p.id, p); });");
});

test("party-update sets the party id on every node, and in cluster mode writes the player back only if still cached", () => {
  expect(receiver).toContain(
    "if (clusterEnabled()) { await trackPacket(String(p.id), () => applyPartyMembers(p, Array.isArray(members) ? members : [], (username) => parties.getPartyId(username))); cacheIfHeld(playerCache, p); } else {",
  );
  expect(receiver).toContain(
    "await applyPartyMembers(p, Array.isArray(members) ? members : [], (username) => parties.getPartyId(username)); playerCache.set(p.id, p); }",
  );
});

test("LEAVE_PARTY clears the party and its id on every node", () => {
  expect(social).toContain("clearParty(currentPlayer); playerCache.set(currentPlayer.id, currentPlayer);");
});

test("party members out of view: not the player, not anyone who already sees the player, names matched in any case", () => {
  const p = { username: "ann", party: ["Ann", "bob", "Cy", "dee"] };
  expect(partyMembersOutOfView(p, [{ username: "cy" }, { username: "zed" }])).toEqual(["bob", "dee"]);
  expect(partyMembersOutOfView(p, [])).toEqual(["bob", "Cy", "dee"]);
  expect(partyMembersOutOfView({ username: "ann" }, [])).toEqual([]);
});

test("a party list holds names lowercased: a mixed-case username is still on it", () => {
  // as parties.add/create write it
  const p = { username: "guest", party: ["developer", "guest"] };
  expect(inParty(p, "Developer")).toBe(true);
  expect(inParty(p, "developer")).toBe(true);
  expect(inParty(p, "Stranger")).toBe(false);
  expect(inParty(p, "")).toBe(false);
  expect(inParty({}, "Developer")).toBe(false);
  expect(inParty(null, "Developer")).toBe(false);
});

test("party checks across the server go through inParty, never a case-sensitive includes", () => {
  const files = ["socket/aoi.ts", "socket/handlers/combat.ts", "socket/receiver.ts", "socket/packet_manager.ts", "cluster/aoievent.ts", "systems/groundaoe.ts", "systems/spelleffects.ts"];
  for (const file of files) {
    const source = readFileSync(join(import.meta.dir, "..", file), "utf8");
    expect(source).not.toMatch(/\.party\??\.includes\(/);
  }
});
