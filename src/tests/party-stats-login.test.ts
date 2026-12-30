// Whoever comes back into their party sees where the bars of its members are, and they see the player's (socket/receiver.ts).
import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasName, sameName } from "../modules/names";

const receiver = readFileSync(join(import.meta.dir, "..", "socket", "receiver.ts"), "utf8").replace(/\r\n/g, "\n");
const transpiler = new Bun.Transpiler({ loader: "ts" });
const cut = (from: string, end: string): string => {
  const start = receiver.indexOf(from);
  if (start < 0) throw new Error(`Not found: ${from}`);
  return receiver.slice(start + from.length, receiver.indexOf(end, start));
};
const made = (code: string, names: string) => new Function(`${transpiler.transformSync(`function make({ ${names} }: any) { return ${code}; }`)}\nreturn make;`)();
const action = made(`${cut('registerPlayerAction("party-stats", ', "\n});")}\n}`, "hasName, deliverToPlayer, packetManager");
const share = made(`async function sharePartyStats(${cut("export async function sharePartyStats(", "\n}")}\n}`, "sameName, runOnPlayer, sendStatsToPartyMembers");

/** A party of three, of which Cy is not online. */
function party() {
  const sent: Array<[string, string, number]> = [];
  const names = ["Ann", "bo", "Cy"];
  const online: Record<string, any> = {
    ann: { id: "a", username: "ann", party: names, stats: { health: 40 } },
    bo: { id: "b", username: "bo", party: names, stats: { health: 70 } },
  };
  const deliverToPlayer = async (to: string, packet: any) => { sent.push([to, packet.username, packet.stats.health]); return true; };
  const packetManager = { updateStats: (data: any) => data };
  const run = action({ hasName, deliverToPlayer, packetManager });
  return {
    sent, online, run,
    share: share({
      sameName,
      runOnPlayer: async (name: string, what: string, args: any) => { expect(what).toBe("party-stats"); const live = online[name.toLowerCase()]; if (!live) return false; await run(live, args); return true; },
      sendStatsToPartyMembers: async (name: string, _id: string, stats: any) => { for (const other of Object.keys(online)) if (other !== name) sent.push([other, name, stats.health]); },
    }),
  };
}

test("one who logs in is told of every member that is online, and those are told of them", async () => {
  const { sent, online, share } = party();
  await share(online.ann);
  expect(sent).toEqual([["ann", "bo", 70], ["bo", "ann", 40]]);
});

test("a member tells nobody who is not of their party", async () => {
  const { sent, online, run } = party();
  await run(online.bo, { to: "stranger" });
  await run(online.bo, {});
  expect(sent).toEqual([]);
});

test("a login shares them once the frames have been sent", () => {
  const frames = receiver.indexOf("packetManager.updateParty({ members: playerData.party, leader:"), shared = receiver.indexOf("void sharePartyStats(playerCache.get(wt.data.id))");
  expect(frames).toBeGreaterThan(0);
  expect(shared).toBeGreaterThan(frames);
  expect(shared - frames).toBeLessThan(300);
});
