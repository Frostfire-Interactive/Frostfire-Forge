import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isCopyKey } from "../systems/dungeons/copykey";
import { releasePlan } from "../systems/dungeons/rules";
import { revivePlayer } from "../socket/revive";

// The RELEASE_SPIRIT case of socket/handlers/death.ts, run as a function of the names it uses (the handler imports receiver.ts).
const death = readFileSync(join(import.meta.dir, "..", "socket", "handlers", "death.ts"), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });
const names = [
  "type", "currentPlayer", "isCopyKey", "copyRespawn", "log", "releasePlan", "forceStopPlayerMovement", "player", "playerCache",
  "bumpStateRevision", "packetManager", "filterPlayersByMap", "sendPacket", "relayToMirrorViewers", "spellEffects",
  "sendStatsToPartyMembers", "listener", "Events", "placePlayer", "sendToPortal", "findGraveyardSpawn", "resyncNpcChunks",
  "stateRevision", "battleGraveyard", "reviveWhole", "GHOST_TELEPORT_DELAY_MS", "setTimeout",
];

function releaseCase(): (given: Record<string, unknown>) => Promise<void> {
  const from = '\n      case "RELEASE_SPIRIT": {';
  const start = death.indexOf(from);
  if (start < 0) throw new Error("RELEASE_SPIRIT not found");
  const rest = death.slice(start);
  const body = rest.slice(0, rest.search(/\r?\n {6}}\r?\n/));
  const code = `return (async () => { switch (type) {${body}\n}\n} })();`;
  return new Function(`"use strict";\n${transpiler.transformSync(`function make({ ${names.join(", ")} }: any) { ${code} }`)}\nreturn make;`)();
}

function setup(over: Record<string, unknown> = {}) {
  const calls: string[] = [];
  const corpse = { map: "crypt~a", x: 3, y: 4 };
  const currentPlayer: any = {
    id: "s1", username: "ann", isDead: true, isGhost: false, corpse, wt: {},
    location: { map: "crypt~a", position: { x: 3, y: 4, direction: "down" } },
    stats: { health: 0, mana: 0, total_max_health: 100, total_max_mana: 50 },
  };
  /** What waits for the client's release to have played, and how long. */
  const waiting: Array<{ run: () => Promise<void>; ms: number }> = [];
  const given: Record<string, unknown> = {
    type: "RELEASE_SPIRIT", currentPlayer, isCopyKey, releasePlan,
    copyRespawn: async () => ({ x: 10, y: 20 }),
    log: { error: (m: string) => calls.push(`error ${m}`), warn: (m: string) => calls.push(`warn ${m}`) },
    forceStopPlayerMovement: async () => { calls.push("stop"); },
    player: { synchronizeStats: async () => null, setDeadState: async (_u: string, state: number) => { calls.push(`dead state ${state}`); } },
    playerCache: { get: () => currentPlayer, set: () => {} },
    setTimeout: (run: () => Promise<void>, ms: number) => { waiting.push({ run, ms }); },
    bumpStateRevision: () => {},
    packetManager: { playerGhost: () => [], revive: () => [] },
    filterPlayersByMap: () => [],
    sendPacket: () => {},
    relayToMirrorViewers: () => {},
    spellEffects: { broadcastEffectsUpdate: () => {} },
    sendStatsToPartyMembers: () => {},
    listener: { emit: (event: string) => calls.push(`emit ${event}`) },
    Events: { PLAYER_REVIVED: "revived", PLAYER_GHOST_RELEASED: "released" },
    placePlayer: async (_p: any, map: string, x: number, y: number) => { calls.push(`place ${map} ${x} ${y}`); },
    sendToPortal: async () => { calls.push("portal"); },
    findGraveyardSpawn: () => ({ x: 0, y: 0 }),
    resyncNpcChunks: async () => {},
    // socket/wholerevive.ts, over what the test gives
    battleGraveyard: () => null,
    reviveWhole: (p: any) => {
      const on = given as any;
      return revivePlayer(p, {
        clearSickness: () => {}, keep: (one) => on.playerCache.set(one.id, one), bumpStateRevision: on.bumpStateRevision, viewersOn: on.filterPlayersByMap, send: on.sendPacket,
        synchronizeStats: (username) => on.player.synchronizeStats(username).catch((e: any) => { on.log.warn(`Stats of ${username} could not be read on release: ${e?.message || e}`); return null; }),
        setDeadState: (username) => on.player.setDeadState(username, 0, null), ghostPacket: on.packetManager.playerGhost, revivePacket: on.packetManager.revive,
        relay: on.relayToMirrorViewers, broadcastEffects: on.spellEffects.broadcastEffectsUpdate, sendPartyStats: on.sendStatsToPartyMembers,
        revived: (one) => on.listener.emit(on.Events.PLAYER_REVIVED, { player: one }),
      });
    },
    stateRevision: () => 1,
    GHOST_TELEPORT_DELAY_MS: 3000,
    ...over,
  };
  return { given, calls, currentPlayer, waiting };
}

describe("RELEASE_SPIRIT in a dungeon copy", () => {
  const start = releaseCase();
  const release = async ({ given, waiting }: ReturnType<typeof setup>) => {
    await start(given);
    for (const { run } of waiting) await run();
  };

  test("revives at the entrance", async () => {
    const made = setup();
    const { calls, currentPlayer } = made;
    await release(made);
    expect(currentPlayer.isDead).toBe(false);
    expect(currentPlayer.corpse).toBeNull();
    expect(currentPlayer.stats.health).toBe(100);
    expect(calls).toContain("place crypt~a 10 20");
  });

  test("stays a corpse where it fell while the client plays the release, then is moved", async () => {
    const { given, calls, currentPlayer, waiting } = setup();
    await start(given);
    expect(waiting.map(({ ms }) => ms)).toEqual([3000]);
    expect([currentPlayer.isDead, currentPlayer.ghostTeleportPending]).toEqual([true, true]);
    expect(calls).toEqual(["stop"]);
    // pressed again: one release is under way
    await start(given);
    expect(waiting).toHaveLength(1);
    await waiting[0]!.run();
    expect([currentPlayer.isDead, currentPlayer.ghostTeleportPending]).toEqual([false, false]);
    expect(calls.at(-1)).toBe("place crypt~a 10 20");
  });

  test("revived by someone in the meantime, or gone, they are not moved", async () => {
    const revived = setup();
    await start(revived.given);
    Object.assign(revived.currentPlayer, { isDead: false, ghostTeleportPending: false });
    await revived.waiting[0]!.run();
    expect(revived.calls).toEqual(["stop"]);
    const gone = setup({ playerCache: { get: () => undefined, set: () => {} } });
    await release(gone);
    expect(gone.calls).toEqual(["stop"]);
  });

  test("taken out of the copy in the meantime, they are alive where they were put", async () => {
    const made = setup();
    await start(made.given);
    made.currentPlayer.location.map = "main";
    await made.waiting[0]!.run();
    expect(made.currentPlayer.isDead).toBe(false);
    expect(made.calls.some((call) => call.startsWith("place") || call === "portal")).toBe(false);
  });

  test("a stats read that fails still revives: no corpse is left for a later release", async () => {
    const made = setup({
      player: { synchronizeStats: async () => { throw new Error("db down"); }, setDeadState: async () => {} },
    });
    const { calls, currentPlayer } = made;
    await release(made);
    expect(currentPlayer.isDead).toBe(false);
    expect(currentPlayer.corpse).toBeNull();
    expect(currentPlayer.ghostTeleportPending).toBe(false);
    expect(currentPlayer.stats.health).toBe(100);
    expect(calls).toContain("place crypt~a 10 20");
    expect(calls.some((c) => c.startsWith("warn ") && c.includes("db down"))).toBe(true);
  });

  test("a stop that fails still revives", async () => {
    const made = setup({ forceStopPlayerMovement: async () => { throw new Error("gone"); } });
    const { calls, currentPlayer } = made;
    await release(made);
    expect(currentPlayer.isDead).toBe(false);
    expect(currentPlayer.corpse).toBeNull();
    expect(calls).toContain("place crypt~a 10 20");
  });
});
