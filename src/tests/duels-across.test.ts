import { afterEach, beforeEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { databaseModule } from "./setup";

// Duels whose two players are held by different server nodes (systems/duels.ts "More than one server node",
// cluster/duelbook.ts). One process is one node here: the other node is what this one is told of it, and what it tells.

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { listener } = await import("../modules/event_bus");
const playerCache = (await import("../services/playermanager")).default;
const {
  DUEL_GRACE_MS, DUEL_KEEP_MS, DUEL_LOOK_MS, onDuelOver, onPlayerDisconnect, adoptDuel, areDueling, cancelDuel, duelCastRefusal, duelOverElsewhere, duelRecordOf, duelShields, duelTick, forfeitDuel, isInDuel, setDuelCluster, showDuelTo, startDuel,
} = await import("../systems/duels");
const { Events } = await import("../systems/events");
const { setting } = await import("../systems/gamesettings/store");
const { takeHit } = await import("../systems/hits");
const { default: dots } = await import("../systems/dots");
const { DuelBook } = await import("../cluster/duelbook");
const { MemoryStore } = await import("../cluster/memorystore");
type DuelRecord = import("../systems/duels").DuelRecord;
type DuelVerdict = import("../systems/duels").DuelVerdict;

let made = 0;
const players: any[] = [];
/** A player this node holds, with what was sent to them kept by packet type. */
function here(x: number, y: number): any {
  const id = `across-${++made}`;
  const sent: any[] = [];
  const p = {
    id, username: `across${made}`, location: { map: "duelmap", position: { x, y, direction: "down" } }, stats: { level: 1, health: 100, total_max_health: 100 },
    wt: { send: (frame: unknown) => { sent.push(frame); } }, sent,
  };
  playerCache.add(id, p);
  players.push(p);
  return p;
}
/** A player another node holds, as this node sees them: not in its cache. */
function elsewhere(x: number, y: number): any {
  const id = `across-${++made}`;
  return { id, username: `across${made}`, remote: true, layerId: null, location: { map: "duelmap", position: { x, y, direction: "down" } }, stats: { level: 1, health: 100, total_max_health: 100 } };
}
/** How many frames a player was sent since `mark`. */
const sentSince = (p: any, mark: number): number => p.sent.length - mark;

const ended: any[] = [];
const started: any[] = [];
listener.on(Events.DUEL_ENDED, (event: any) => ended.push(event));
listener.on(Events.DUEL_STARTED, (event: any) => started.push(event));

/** What this node asked of the cluster, and what the cluster answers. */
let asked: { kept: DuelRecord[]; settled: DuelVerdict[]; told: { username: string; duelId: string; verdict: DuelVerdict }[]; looked: (string | null)[]; idle: string[] };
let answers: { first: DuelVerdict | null; found: DuelVerdict | null; gone: boolean; idle: number | null | Error };
beforeEach(() => {
  asked = { kept: [], settled: [], told: [], looked: [], idle: [] };
  answers = { first: null, found: null, gone: false, idle: null };
  setDuelCluster({
    keep: (record) => { asked.kept.push(record); },
    // (`first`: another node said how it ended before this one did)
    settle: async (_record, verdict) => {
      asked.settled.push(verdict);
      return answers.first ? { verdict: answers.first, mine: false } : { verdict, mine: true };
    },
    tell: (username, duelId, verdict) => { asked.told.push({ username, duelId, verdict }); },
    look: async (_record, away) => {
      asked.looked.push(away);
      return { verdict: answers.found, gone: answers.gone };
    },
    idleOf: async (_record, away) => {
      asked.idle.push(away);
      if (answers.idle instanceof Error) throw answers.idle;
      return answers.idle;
    },
  });
});
const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
afterEach(async () => {
  for (const p of players.splice(0)) {
    forfeitDuel(p.id);
    await settle();
    playerCache.remove(p.id);
  }
  duelTick();
  setSystemTime(new Date(Date.now() + DUEL_GRACE_MS + 1));
  await settle();
  setSystemTime();
  setDuelCluster(null);
  ended.length = 0;
  started.length = 0;
});

const afterCountdown = (): number => Date.now() + setting("duelCountdownSeconds") * 1000 + 1;
function hit(from: any, target: any, amount: number) {
  const taken = takeHit(target, amount, { id: String(from.id) });
  target.stats.health = Math.round(target.stats.health - taken.toHealth);
  return taken;
}
/** A duel that has begun between a player here and one elsewhere, made on this node (the challenger's). */
function fightingAcross(): [any, any] {
  const a = here(100, 100), b = elsewhere(140, 100);
  expect(startDuel(a, b, "duel-given")).toBe(true);
  duelTick(afterCountdown());
  return [a, b];
}

describe("the duel book, where every node reads a duel", () => {
  const record = { id: "duel-1", challengerUsername: "Ann", acceptorUsername: "bob", map: "duelmap" };

  test("a duel written by one node is read by another, under either of its players", async () => {
    const store = new MemoryStore();
    const one = new DuelBook(store), two = new DuelBook(store);
    await one.keep(record);
    expect(await two.duelOf("ann")).toEqual({ duel: record, verdict: null });
    expect(await two.duelOf("BOB")).toEqual({ duel: record, verdict: null });
    expect(await two.duelOf("carl")).toBeNull();
  });

  test("the first node to say how it ended decides, and the other is given what stands", async () => {
    const store = new MemoryStore();
    const one = new DuelBook(store), two = new DuelBook(store);
    await one.keep(record);
    const first = await one.settle(record, { winnerId: "a", reason: "defeat" });
    const second = await two.settle(record, { winnerId: "b", reason: "forfeit" });
    expect(first).toEqual({ verdict: { winnerId: "a", reason: "defeat" }, mine: true });
    expect(second).toEqual({ verdict: { winnerId: "a", reason: "defeat" }, mine: false });
    expect(await two.verdictOf("duel-1")).toEqual({ winnerId: "a", reason: "defeat" });
  });

  test("a duel that is over is still read, with how it ended: a player between two nodes is told on arrival", async () => {
    const store = new MemoryStore();
    const book = new DuelBook(store);
    await book.keep(record);
    await book.settle(record, { winnerId: null, reason: "cancelled" });
    expect(await book.duelOf("ann")).toEqual({ duel: record, verdict: { winnerId: null, reason: "cancelled" } });
  });

  test("without a store it is kept in the process, and forgotten when its time is over", async () => {
    let now = 1_000;
    const book = new DuelBook(null, () => now);
    await book.keep(record);
    expect((await book.duelOf("ann"))?.duel).toEqual(record);
    expect((await book.settle(record, { winnerId: "a", reason: "defeat" })).mine).toBe(true);
    expect((await book.settle(record, { winnerId: "b", reason: "defeat" })).mine).toBe(false);
    now += 3_600_000;
    expect(await book.duelOf("ann")).toBeNull();
    expect(await book.verdictOf("duel-1")).toBeNull();
  });
});

describe("a duel with a player of another node", () => {
  test("is made on the challenger's node with the id the other node named, and written for all nodes", () => {
    const a = here(100, 100), b = elsewhere(140, 100);
    expect(startDuel(a, b, "duel-given")).toBe(true);
    const record = duelRecordOf(a.id)!;
    expect(record).toMatchObject({ id: "duel-given", challengerId: a.id, acceptorId: b.id, acceptorUsername: b.username, map: "duelmap", center: { x: 120, y: 100 } });
    expect(isInDuel(a.id)).toBe(true);
    expect(isInDuel(b.id)).toBe(true);
    expect(asked.kept.map((r) => r.id)).toEqual(["duel-given"]);
    // The player here is told; the one elsewhere is told by their own node.
    expect(a.sent.length).toBe(1);
    // (and it is written again from time to time while it runs, so that it is kept)
    duelTick(Date.now() + DUEL_KEEP_MS + 1);
    expect(asked.kept.map((r) => r.id)).toEqual(["duel-given", "duel-given"]);
  });

  test("is not made between two on different layers", () => {
    const a = here(100, 100), b = elsewhere(140, 100);
    b.layerId = "duelmap:layer_2";
    expect(startDuel(a, b)).toBe(false);
  });

  test("the other node makes its copy from the record, and its player is told of the countdown", () => {
    const record = duelRecordOf(fightingAcross()[0].id)!;
    forfeitDuel(record.challengerId);
    // The acceptor's node: it holds the acceptor, and sees the challenger as a player of another node.
    const b = here(140, 100), a = elsewhere(100, 100);
    const copy: DuelRecord = { ...record, id: "duel-copy", challengerId: a.id, challengerUsername: a.username, acceptorId: b.id, acceptorUsername: b.username, countdownEndsAt: Date.now() + 3000 };
    expect(adoptDuel(copy)).toBe(true);
    expect(adoptDuel(copy)).toBe(true);
    expect(isInDuel(b.id)).toBe(true);
    showDuelTo(b);
    expect(b.sent.length).toBe(1);
    // It begins by the clock on every node. Plugins hear of it once, from the node of who challenged: not here.
    started.length = 0;
    duelTick(copy.countdownEndsAt + 1);
    expect(areDueling(a.id, b.id)).toBe(true);
    expect(b.sent.length).toBe(2);
    expect(started).toHaveLength(0);
  });

  test("a copy is not made for a player who is in another duel here", () => {
    const [a] = fightingAcross();
    const other = elsewhere(120, 100);
    expect(adoptDuel({ ...duelRecordOf(a.id)!, id: "duel-other", acceptorId: other.id, acceptorUsername: other.username })).toBe(false);
  });

  test("a copy made of a duel that has begun is one that has begun", () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const record: DuelRecord = {
      id: "duel-late", challengerId: a.id, challengerUsername: a.username, acceptorId: b.id, acceptorUsername: b.username, map: "duelmap", layerId: null,
      center: { x: 120, y: 100 }, radiusPx: 240, countdownEndsAt: Date.now() - 5000, avoidance: true, forfeitTimeoutMs: 30_000,
    };
    expect(adoptDuel(record)).toBe(true);
    expect(areDueling(a.id, b.id)).toBe(true);
    // They are told again of a duel they were in before they came here: its ground, and that it runs.
    showDuelTo(b, true);
    expect(b.sent.length).toBe(2);
  });
});

describe("what lands between two who duel across nodes", () => {
  test("a hit from the opponent on the other node is held to 1 health, and one from anyone else is kept out", () => {
    const [a, b] = fightingAcross();
    expect(duelShields(b.id, a.id)).toBe(false);
    expect(hit(b, a, 500).toHealth).toBe(99);
    expect(a.stats.health).toBe(1);
    const other = elsewhere(120, 100);
    expect(duelShields(other.id, a.id)).toBe(true);
    expect(duelCastRefusal(String(a.id), String(other.id), true)).toBe("You can only fight your opponent during a duel.");
  });

  test("nothing harmful passes while the nodes settle how it ended", async () => {
    const [a, b] = fightingAcross();
    hit(b, a, 500);
    expect(duelShields(b.id, a.id)).toBe(true);
    expect(duelShields(a.id, b.id)).toBe(true);
    await settle();
    expect(isInDuel(a.id)).toBe(false);
  });
});

describe("who judges a duelist", () => {
  test("a node judges the duelist it holds, and leaves the other to their node", () => {
    const [a, b] = fightingAcross();
    // The one elsewhere is not in this node's cache: on one server that is a player who left the game.
    duelTick(afterCountdown() + 500);
    expect(isInDuel(a.id)).toBe(true);
    expect(ended).toHaveLength(0);
    // The one here walks off the duel's ground.
    a.location.position.x = 5000;
    duelTick(afterCountdown() + 1000);
    expect(asked.settled).toEqual([{ winnerId: b.id, reason: "left_radius" }]);
  });

  test("a duelist this node is handing to another is not judged, and does not lose for the walk", () => {
    const a = here(100, 100), b = here(140, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    a.handoff = true;
    a.location.position.x = 5000;
    duelTick(afterCountdown() + 500);
    expect(asked.settled).toHaveLength(0);
    expect(isInDuel(a.id)).toBe(true);
    // They are gone to the other node: this one still holds their opponent, and the duel.
    playerCache.remove(a.id);
    duelTick(afterCountdown() + 1000);
    expect(isInDuel(b.id)).toBe(true);
    expect(areDueling(a.id, b.id)).toBe(true);
  });

  test("a node that holds neither of the two any more lets its copy go, and says nothing", async () => {
    const a = here(100, 100), b = here(140, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    const marks = [a.sent.length, b.sent.length];
    playerCache.remove(a.id);
    playerCache.remove(b.id);
    duelTick(afterCountdown() + 500);
    await settle();
    expect(isInDuel(a.id)).toBe(false);
    expect(isInDuel(b.id)).toBe(false);
    expect(asked.settled).toHaveLength(0);
    expect(ended).toHaveLength(0);
    expect([sentSince(a, marks[0]!), sentSince(b, marks[1]!)]).toEqual([0, 0]);
  });
});

describe("how a duel across nodes ends", () => {
  test("the node that ends it says so where all read it, tells the other node, and plugins hear of it once", async () => {
    const [a, b] = fightingAcross();
    const mark = a.sent.length;
    forfeitDuel(a.id);
    // (it is not over before the nodes have settled it)
    expect(isInDuel(a.id)).toBe(true);
    await settle();
    expect(isInDuel(a.id)).toBe(false);
    expect(asked.settled).toEqual([{ winnerId: b.id, reason: "forfeit" }]);
    expect(asked.told).toEqual([{ username: b.username, duelId: "duel-given", verdict: { winnerId: b.id, reason: "forfeit" } }]);
    expect(sentSince(a, mark)).toBe(1);
    expect(ended).toHaveLength(1);
    expect(ended[0]).toMatchObject({ reason: "forfeit" });
    expect(ended[0].winner).toEqual({ id: b.id, username: b.username });
    expect(ended[0].loser.id).toBe(a.id);
  });

  test("when another node said first how it ended, that stands here too", async () => {
    const [a, b] = fightingAcross();
    const mark = a.sent.length;
    // This node finds its player gave up; the other had already found its player brought to 1 health.
    answers.first = { winnerId: a.id, reason: "defeat" };
    forfeitDuel(a.id);
    await settle();
    expect(isInDuel(a.id)).toBe(false);
    expect(sentSince(a, mark)).toBe(1);
    // The node that said it first tells the other node and the plugins: this one does neither.
    expect(asked.told).toHaveLength(0);
    expect(ended).toHaveLength(0);
    expect(b.id).not.toBe(a.id);
  });

  test("the other node's word ends this node's copy, and its player is told", () => {
    const [a, b] = fightingAcross();
    const mark = a.sent.length;
    duelOverElsewhere("duel-given", { winnerId: a.id, reason: "left_radius" });
    expect(isInDuel(a.id)).toBe(false);
    expect(isInDuel(b.id)).toBe(false);
    expect(sentSince(a, mark)).toBe(1);
    expect(asked.settled).toHaveLength(0);
    expect(asked.told).toHaveLength(0);
    expect(ended).toHaveLength(0);
    // For a moment afterwards the two cannot harm each other, on this node as on the other.
    expect(duelShields(b.id, a.id)).toBe(true);
  });

  test("an end that never reached this node is found where all nodes read it", async () => {
    const [a] = fightingAcross();
    const begun = afterCountdown();
    answers.found = { winnerId: a.id, reason: "disconnect" };
    duelTick(begun + DUEL_LOOK_MS + 1);
    await settle();
    expect(isInDuel(a.id)).toBe(false);
    expect(asked.settled).toHaveLength(0);
    expect(ended).toHaveLength(0);
  });

  test("an opponent who left the game with no node to say so is found gone, and the one here wins", async () => {
    const [a, b] = fightingAcross();
    const begun = afterCountdown();
    answers.gone = true;
    duelTick(begun + DUEL_LOOK_MS + 1);
    await settle();
    // Once is not enough: they may be on their way to another node, which has them but not yet their duel.
    expect(asked.settled).toEqual([]);
    duelTick(begun + 2 * DUEL_LOOK_MS + 2);
    await settle();
    await settle();
    expect(asked.looked).toContain(b.username);
    expect(asked.settled).toEqual([{ winnerId: a.id, reason: "disconnect" }]);
    expect(isInDuel(a.id)).toBe(false);
  });

  test("an opponent found gone once and there again at the next look is not gone", async () => {
    const [a] = fightingAcross();
    const begun = afterCountdown();
    answers.gone = true;
    duelTick(begun + DUEL_LOOK_MS + 1);
    await settle();
    answers.gone = false;
    duelTick(begun + 2 * DUEL_LOOK_MS + 2);
    await settle();
    answers.gone = true;
    duelTick(begun + 3 * DUEL_LOOK_MS + 3);
    await settle();
    expect(asked.settled).toEqual([]);
    expect(isInDuel(a.id)).toBe(true);
  });

  describe("for not attacking", () => {
    const idle = () => setting("duelInactivitySeconds") * 1000 + 1;
    /** The duelist here has not attacked in time; the node of the other answers how long theirs has not. */
    async function ownIdle(theirs: number | null | Error): Promise<[any, any]> {
      const [a, b] = fightingAcross();
      answers.idle = theirs;
      duelTick(afterCountdown() + idle());
      await settle();
      await settle();
      expect(asked.idle).toEqual([b.username]);
      return [a, b];
    }

    test("nobody wins when the duelist on the other node did not attack either, as on one server", async () => {
      await ownIdle(idle() + 500);
      expect(asked.settled).toEqual([{ winnerId: null, reason: "no_action" }]);
    });

    test("nobody wins either when the other node began to count a moment later", async () => {
      // Each node begins to count at its own tick: the one that is asked can be short of the full time by one.
      await ownIdle(idle() - 600);
      expect(asked.settled).toEqual([{ winnerId: null, reason: "no_action" }]);
    });

    test("the other wins when they did attack", async () => {
      const [, b] = await ownIdle(2000);
      expect(asked.settled).toEqual([{ winnerId: b.id, reason: "no_action" }]);
    });

    test("one who is gone from the duel does not win it: the one here does, as when they left", async () => {
      answers.gone = true;
      const [a] = await ownIdle(null);
      expect(asked.settled).toEqual([{ winnerId: a.id, reason: "disconnect" }]);
    });

    test("the other wins when their node does not say", async () => {
      const [, b] = await ownIdle(null);
      expect(asked.settled).toEqual([{ winnerId: b.id, reason: "no_action" }]);
      const [, d] = await (async () => { asked.idle.length = 0; return ownIdle(new Error("no answer")); })();
      expect(asked.settled[1]).toEqual({ winnerId: d.id, reason: "no_action" });
    });

    test("nothing harmful passes while the other node is asked, and nothing else ends the duel", () => {
      const [a, b] = fightingAcross();
      duelTick(afterCountdown() + idle());
      expect(duelShields(b.id, a.id)).toBe(true);
      forfeitDuel(a.id);
      expect(asked.settled).toEqual([]);
    });

    test("a node says how long its own duelist has not attacked, and nothing of a duel or a player it does not hold", () => {
      const [a, b] = fightingAcross();
      const begun = afterCountdown();
      expect(duelIdleMs(a.id, "duel-given", begun + 4000)).toBeGreaterThanOrEqual(3999);
      setSystemTime(new Date(begun + 5000));
      noteDuelAttack(a.id, b.id);
      expect(duelIdleMs(a.id, "duel-given", begun + 6000)).toBe(1000);
      setSystemTime();
      expect(duelIdleMs(a.id, "another-duel")).toBeNull();
      expect(duelIdleMs("somebody", "duel-given")).toBeNull();
    });

    test("two duelists on one node are judged together, without a question", async () => {
      const a = here(100, 100), b = here(140, 100);
      startDuel(a, b);
      duelTick(afterCountdown());
      duelTick(afterCountdown() + idle());
      await settle();
      expect(asked.idle).toEqual([]);
      expect(asked.settled).toEqual([{ winnerId: null, reason: "no_action" }]);
    });
  });

  test("staff calling it off, and a duel that had not begun, end with nobody winning on both nodes", async () => {
    const [a] = fightingAcross();
    cancelDuel(a.id);
    await settle();
    expect(asked.settled).toEqual([{ winnerId: null, reason: "cancelled" }]);
    const c = here(100, 100), d = elsewhere(140, 100);
    startDuel(c, d, "duel-second");
    forfeitDuel(c.id);
    await settle();
    expect(asked.settled[1]).toEqual({ winnerId: null, reason: "cancelled" });
    expect(asked.told[1]).toMatchObject({ username: d.username, duelId: "duel-second" });
  });
});

// ---------------------------------------------------------------- what carries a duel between nodes (socket/receiver.ts)

const { readFileSync } = await import("node:fs");
const { DUEL_END_REASONS, duelIdleMs, duelRecordFrom, getDuelId, noteDuelAttack } = await import("../systems/duels");
const { arrivalLimits, handoffStateOf } = await import("../socket/arrival");
const { sameName } = await import("../modules/names");

/** The receiver's part for duels across nodes, as written, with what it reaches for given by the test. */
function carrier(given: { cellsOn?: boolean; refusal?: string | null; answer?: any; online?: boolean; limited?: boolean } = {}) {
  const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  const from = receiver.indexOf("const DUEL_ANSWER_WAIT_MS"), last = receiver.indexOf("export async function dropDuelLeftovers(");
  const code = receiver.slice(from, receiver.indexOf("\n}\n", last) + 2).replace(/^export /gm, "");
  const names = [
    "CELLS_ON", "duelBook", "runOnPlayer", "askPlayer", "log", "mirrorPlayers", "sendPacket", "packetManager", "duelRefusal", "duelPlaceRefusal", "nodeId", "randomBytes",
    "adoptDuel", "showDuelTo", "registerPlayerAction", "playerCache", "shownName", "startDuel", "duelRecordOf", "getDuelId", "DUEL_END_REASONS", "duelOverElsewhere", "isInDuel", "sameName", "endDuelLeftovers", "duelRecordFrom", "duelIdleMs", "onlineInCluster", "isQuestRateLimited",
  ];
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(`function make({ ${names.join(", ")} }: any) { ${code}\nreturn { answerDuelAcross, resumeDuelOf, dropDuelLeftovers, duelistGone }; }`);
  const seen = { asked: [] as any[], ran: [] as any[], notes: [] as string[], packets: [] as any[], shown: [] as any[], dropped: [] as string[][] };
  const actions = new Map<string, (target: any, args: any) => any>();
  const mirrors = new Map<string, any>();
  const book = new DuelBook(null);
  const made = new Function(`"use strict";\n${body}\nreturn make;`)()({
    CELLS_ON: given.cellsOn ?? true,
    duelBook: book,
    runOnPlayer: async (username: string, action: string, args: any) => { seen.ran.push({ username, action, args }); return true; },
    askPlayer: async (username: string, action: string, args: any) => {
      seen.asked.push({ username, action, args });
      return typeof given.answer === "function" ? given.answer(args) : given.answer ?? { status: "unreached" };
    },
    log: { debug: () => {}, error: () => {} },
    mirrorPlayers: mirrors,
    sendPacket: (_wt: any, packet: any) => { seen.packets.push(packet); if (packet?.message) seen.notes.push(packet.message); },
    packetManager: { notify: (data: any) => data, duelEnded: (data: any) => ({ type: "DUEL_ENDED", ...data }) },
    duelRefusal: () => given.refusal ?? null,
    duelPlaceRefusal: async () => null,
    nodeId: () => "node-b",
    randomBytes: () => "f00d",
    adoptDuel,
    showDuelTo: (p: any, resumed = false) => { seen.shown.push({ id: p.id, resumed }); },
    registerPlayerAction: (name: string, action: any) => { actions.set(name, action); },
    playerCache,
    shownName: (name: string) => name,
    startDuel, duelRecordOf, getDuelId, DUEL_END_REASONS, duelOverElsewhere, isInDuel, sameName,
    endDuelLeftovers: (a: string, b: string) => { seen.dropped.push([a, b]); },
    duelRecordFrom, duelIdleMs,
    onlineInCluster: async () => given.online ?? false,
    isQuestRateLimited: () => given.limited ?? false,
  });
  return { ...made, seen, actions, mirrors, book } as {
    answerDuelAcross(wt: any, acceptor: any, originator: string, authorization: string, response: string): Promise<boolean>;
    resumeDuelOf(p: any, carried?: DuelRecord | null): Promise<void>;
    dropDuelLeftovers(p: any, carried: DuelRecord | null): Promise<void>;
    duelistGone(username: string, duelId: string): Promise<boolean>;
    seen: typeof seen; actions: typeof actions; mirrors: typeof mirrors; book: InstanceType<typeof DuelBook>;
  };
}
const recordFor = (challenger: any, acceptor: any, id = "duel_node-b_f00d"): DuelRecord => ({
  id, challengerId: String(challenger.id), challengerUsername: challenger.username, acceptorId: String(acceptor.id), acceptorUsername: acceptor.username, map: "duelmap", layerId: null,
  center: { x: 120, y: 100 }, radiusPx: 240, countdownEndsAt: Date.now() + 3000, avoidance: true, forfeitTimeoutMs: 30_000,
});

describe("the answer to a challenge from a player of another node", () => {
  test("a challenger this node does not see as a player of another node is not asked: they are gone", async () => {
    const c = carrier(), b = here(140, 100);
    expect(await c.answerDuelAcross(b.wt, b, "nobody", "auth", "ACCEPT")).toBe(false);
    expect(await carrier({ cellsOn: false }).answerDuelAcross(b.wt, b, "nobody", "auth", "ACCEPT")).toBe(false);
    expect(c.seen.asked).toHaveLength(0);
  });

  test("answers cannot be sent without limit: over it the other node is not asked", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const c = carrier({ limited: true });
    c.mirrors.set(a.id, a);
    expect(await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "ACCEPT")).toBe(true);
    expect(c.seen.asked).toHaveLength(0);
    expect(c.seen.notes).toHaveLength(1);
  });

  test("accepting asks the challenger's node, and this node makes its copy from the record it answers with", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const c = carrier({ answer: () => ({ status: "answered", value: { duel: recordFor(a, b) } }) });
    c.mirrors.set(a.id, a);
    expect(await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "accept")).toBe(true);
    expect(c.seen.asked).toEqual([{ username: a.username, action: "duel-answer", args: { authorization: "auth-1", by: b.id, name: b.username, accept: true, duelId: "duel_node-b_f00d", quiet: false } }]);
    expect(getDuelId(b.id)).toBe("duel_node-b_f00d");
    expect(c.seen.shown).toEqual([{ id: b.id, resumed: false }]);
    expect(c.seen.notes).toEqual([]);
  });

  test("what the challenger's node has against it is said to who accepted, and no duel is made", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const c = carrier({ answer: { status: "answered", value: { problem: "Ann is in combat." } } });
    c.mirrors.set(a.id, a);
    await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "ACCEPT");
    expect(c.seen.notes).toEqual(["Ann is in combat."]);
    expect(isInDuel(b.id)).toBe(false);
    expect(c.seen.ran).toHaveLength(0);
  });

  test("with no answer, or one no copy can be made from, the duel is called off on the other node too", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    for (const answer of [{ status: "unsure" }, { status: "answered", value: { duel: { id: "duel_node-b_f00d" } } }, { status: "answered", value: { duel: recordFor(a, b, "another-duel") } }]) {
      const c = carrier({ answer });
      c.mirrors.set(a.id, a);
      await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "ACCEPT");
      expect(c.seen.notes).toEqual(["The duel could not be started."]);
      expect(isInDuel(b.id)).toBe(false);
      expect(c.seen.ran).toEqual([{ username: a.username, action: "duel-over", args: { duelId: "duel_node-b_f00d", winnerId: null, reason: "cancelled" } }]);
      expect(await c.book.verdictOf("duel_node-b_f00d")).toEqual({ winnerId: null, reason: "cancelled" });
    }
  });

  test("what this node has against it is said here, and the challenge is taken back without a word to the challenger", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const c = carrier({ refusal: "You cannot duel while in combat.", answer: { status: "answered", value: { ok: true } } });
    c.mirrors.set(a.id, a);
    await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "ACCEPT");
    expect(c.seen.notes).toEqual(["You cannot duel while in combat."]);
    expect(c.seen.asked[0].args).toMatchObject({ accept: false, quiet: true });
    expect(c.seen.ran).toHaveLength(0);
  });

  test("declining is passed on, so that the challenger is told", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const c = carrier({ answer: { status: "answered", value: { ok: true } } });
    c.mirrors.set(a.id, a);
    await c.answerDuelAcross(b.wt, b, a.id, "auth-1", "DECLINE");
    expect(c.seen.asked[0].args).toMatchObject({ accept: false, quiet: false });
    expect(c.seen.notes).toEqual([]);
  });
});

describe("the challenger's node, asked for the answer", () => {
  const challenge = (a: any, b: any) => { a.invitations = [{ action: "DUEL_REQUEST", originator: String(a.id), authorization: "auth-1", target: String(b.id) }]; };

  test("an answer to no challenge, or from somebody it was not sent to, is refused and the challenge stays", async () => {
    const c = carrier(), a = here(100, 100), b = elsewhere(140, 100);
    challenge(a, b);
    const answer = c.actions.get("duel-answer")!;
    expect(await answer(a, { authorization: "other", by: b.id, accept: true, duelId: "d" })).toEqual({ problem: "Invitation not found" });
    expect(await answer(a, { authorization: "auth-1", by: "someone-else", accept: true, duelId: "d" })).toEqual({ problem: "Invitation not found" });
    expect(a.invitations).toHaveLength(1);
  });

  test("an accepted one makes the duel here with the id that was named, and answers with its record", async () => {
    const c = carrier(), a = here(100, 100), b = elsewhere(140, 100);
    challenge(a, b);
    c.mirrors.set(b.id, b);
    const answered = await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, name: b.username, accept: true, duelId: "duel_node-b_f00d" });
    expect(answered.duel).toMatchObject({ id: "duel_node-b_f00d", challengerId: a.id, acceptorId: b.id });
    expect(isInDuel(a.id)).toBe(true);
    expect(a.invitations).toHaveLength(0);
  });

  test("a duel is not made under an id that is no id", async () => {
    const c = carrier(), a = here(100, 100), b = elsewhere(140, 100);
    c.mirrors.set(b.id, b);
    for (const duelId of ["", "a b", undefined, 7]) {
      challenge(a, b);
      expect(await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, accept: true, duelId })).toEqual({ problem: "The duel could not be started." });
    }
    expect(isInDuel(a.id)).toBe(false);
  });

  test("it says what it has against the duel, in words for who accepted", async () => {
    const a = here(100, 100), b = elsewhere(140, 100);
    const c = carrier({ refusal: "Ann is in combat." });
    challenge(a, b);
    c.mirrors.set(b.id, b);
    expect(await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, accept: true, duelId: "d" })).toEqual({ problem: "Ann is in combat." });
    expect(isInDuel(a.id)).toBe(false);
  });

  test("one who accepted but is no longer seen here is too far away", async () => {
    const c = carrier(), a = here(100, 100), b = elsewhere(140, 100);
    challenge(a, b);
    expect(await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, accept: true, duelId: "d" })).toEqual({ problem: `${a.username} is too far away to duel.` });
  });

  test("a decline is told to the challenger, unless it was taken back quietly", async () => {
    const c = carrier(), a = here(100, 100), b = elsewhere(140, 100);
    challenge(a, b);
    await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, name: b.username, accept: false });
    expect(c.seen.notes).toEqual([`${b.username} declined your duel challenge`]);
    challenge(a, b);
    await c.actions.get("duel-answer")!(a, { authorization: "auth-1", by: b.id, name: b.username, accept: false, quiet: true });
    expect(c.seen.notes).toHaveLength(1);
  });
});

describe("whether a duelist another node holds is gone from the duel", () => {
  test("their node says whether the player of that name is in this duel", () => {
    const c = carrier(), [a] = fightingAcross();
    const held = c.actions.get("duel-held")!;
    expect(held(a, { duelId: "duel-given" })).toBe(true);
    expect(held(a, { duelId: "another-duel" })).toBe(false);
    // One who logged in again under the same name: another id, in no duel.
    expect(held(here(100, 100), { duelId: "duel-given" })).toBe(false);
  });

  test("gone: nobody of that name is online, or who is online is not in this duel", async () => {
    expect(await carrier({ answer: { status: "gone" } }).duelistGone("bob", "duel-1")).toBe(true);
    expect(await carrier({ answer: { status: "answered", value: false } }).duelistGone("bob", "duel-1")).toBe(true);
  });

  test("not gone: no node has them in the world, but the cluster still counts them as playing (they are between two nodes)", async () => {
    expect(await carrier({ answer: { status: "gone" }, online: true }).duelistGone("bob", "duel-1")).toBe(false);
    // One who logged in anew is online as well, and is gone from the duel all the same.
    expect(await carrier({ answer: { status: "answered", value: false }, online: true }).duelistGone("bob", "duel-1")).toBe(true);
  });

  test("not gone: they are in it, or it is not known", async () => {
    expect(await carrier({ answer: { status: "answered", value: true } }).duelistGone("bob", "duel-1")).toBe(false);
    expect(await carrier({ answer: { status: "unsure" } }).duelistGone("bob", "duel-1")).toBe(false);
    expect(await carrier({ answer: { status: "unreached" } }).duelistGone("bob", "duel-1")).toBe(false);
    expect(await carrier({ answer: () => { throw new Error("the bus is down"); } }).duelistGone("bob", "duel-1")).toBe(false);
    const c = carrier({ answer: { status: "answered", value: true } });
    await c.duelistGone("bob", "duel-1");
    expect(c.seen.asked[0]).toMatchObject({ username: "bob", action: "duel-held", args: { duelId: "duel-1" } });
  });

  test("a duel is looked up at every login in a cluster, not only for a player who arrives by handoff", () => {
    const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
    expect(receiver).toContain("if (CELLS_ON) _pcache.duelResumed = resumeDuelOf(_pcache, ");
    expect(receiver).not.toContain("if (arrival) _pcache.duelResumed");
  });
});

describe("the end of a duel, as another node says it", () => {
  test("ends this node's copy of that duel, and of no other", () => {
    const c = carrier(), [a] = fightingAcross();
    const over = c.actions.get("duel-over")!;
    over(a, { duelId: "some-other-duel", winnerId: a.id, reason: "forfeit" });
    over(a, { duelId: "duel-given", winnerId: a.id, reason: "made up" });
    expect(isInDuel(a.id)).toBe(true);
    over(a, { duelId: "duel-given", winnerId: a.id, reason: "forfeit" });
    expect(isInDuel(a.id)).toBe(false);
  });
});

describe("a duelist who walks onto this node", () => {
  test("goes on with their duel: this node makes its copy from what is kept of it, and tells them again", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    await c.book.keep(recordFor(a, b, "duel-walked"));
    await c.resumeDuelOf(b);
    expect(getDuelId(b.id)).toBe("duel-walked");
    expect(c.seen.shown).toEqual([{ id: b.id, resumed: true }]);
  });

  test("has a full time to attack again, also when this node had the duel already", () => {
    const [a, b] = fightingAcross();
    const now = afterCountdown() + 20_000, record = duelRecordOf(a.id)!;
    expect(adoptDuel(record, now, b.id)).toBe(true);
    expect(duelIdleMs(b.id, record.id, now + 1000)).toBe(1000);
    // (not the one who was here all along)
    expect(duelIdleMs(a.id, record.id, now + 1000)).toBeGreaterThan(20_000);
  });

  test("whose duel cannot go on here has it called off, and taken off their screen", async () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    // The opponent is in another duel here.
    expect(adoptDuel(recordFor(a, here(120, 100), "duel-other"))).toBe(true);
    const record = recordFor(a, b, "duel-walked");
    const over = { type: "DUEL_ENDED", duelId: "duel-walked", winnerId: null, loserId: null, winnerUsername: null, loserUsername: null, reason: "cancelled", resumed: true };
    const c = carrier();
    await c.book.keep(record);
    await c.resumeDuelOf(b, record);
    expect(c.seen.packets).toEqual([over]);
    expect(await c.book.verdictOf("duel-walked")).toEqual({ winnerId: null, reason: "cancelled" });
    // The same when the store cannot be read: what they brought along says which duel it was.
    const down = carrier();
    down.book.duelOf = async () => { throw new Error("the store is down"); };
    down.book.settle = async () => { throw new Error("the store is down"); };
    await down.resumeDuelOf(b, record);
    expect(down.seen.packets).toEqual([over]);
  });

  test("is told of it again when this node holds it already: their opponent is here", async () => {
    const c = carrier(), b = here(140, 100), a = here(100, 100);
    startDuel(a, b);
    await c.resumeDuelOf(b);
    expect(c.seen.shown).toEqual([{ id: b.id, resumed: true }]);
  });

  test("brings their duel along, and only one a copy can be made from", () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const limits = arrivalLimits([], Date.now());
    const record = recordFor(a, b, "duel-walked");
    expect(handoffStateOf({ duel: record }, limits).duel).toEqual(record);
    expect(handoffStateOf({}, limits).duel).toBeNull();
    for (const bad of ["duel", { id: "x" }, { ...record, radiusPx: -1 }, { ...record, acceptorId: record.challengerId }, { ...record, center: null }]) {
      expect(handoffStateOf({ duel: bad }, limits).duel).toBeNull();
    }
    // The node that hands them over sends it with what else they bring.
    const server = readFileSync(new URL("../socket/server.ts", import.meta.url), "utf8");
    expect(server).toContain("duel: duelRecordOf(p.id),");
  });

  test("is in their duel on this node from the moment they are in its cache: before anything is waited for", () => {
    const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const cached = receiver.indexOf("const _pcache = playerCache.get(wt.data.id);"), taken = receiver.indexOf("adoptDuel(arrivalState.duel, ");
    expect(cached).toBeGreaterThan(-1);
    expect(taken).toBeGreaterThan(cached);
    // Nothing between the two waits, but the way out for a player the cache did not take.
    const between = receiver.slice(cached, taken).replace(/if \(!_pcache\) \{[^}]*\}/, "");
    expect(between).not.toContain("await ");
  });

  test("is not judged for their layer before this node has given them one", () => {
    const b = here(140, 100), a = elsewhere(100, 100);
    const record = { ...recordFor(a, b, "duel-walked"), layerId: "duelmap:layer_2", countdownEndsAt: Date.now() - 1000 };
    expect(adoptDuel(record)).toBe(true);
    duelTick(Date.now() + 100);
    expect(asked.settled).toEqual([]);
    expect(isInDuel(b.id)).toBe(true);
  });

  test("whose duel came along but ended on the way is told how, and this node's copy ends", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = recordFor(a, b, "duel-walked");
    expect(adoptDuel(record)).toBe(true);
    await c.book.keep(record);
    await c.book.settle(record, { winnerId: b.id, reason: "left_radius" });
    const mark = b.sent.length;
    await c.resumeDuelOf(b);
    expect(isInDuel(b.id)).toBe(false);
    expect(sentSince(b, mark)).toBe(1);
    expect(c.seen.shown).toEqual([]);
    expect(asked.settled).toEqual([]);
  });

  test("is told how it ended, when it ended while they were between two nodes", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = recordFor(a, b, "duel-walked");
    await c.book.keep(record);
    await c.book.settle(record, { winnerId: a.id, reason: "forfeit" });
    await c.resumeDuelOf(b);
    expect(isInDuel(b.id)).toBe(false);
    expect(c.seen.packets).toEqual([{ type: "DUEL_ENDED", duelId: "duel-walked", winnerId: a.id, loserId: b.id, winnerUsername: a.username, loserUsername: b.username, reason: "forfeit", resumed: true }]);
  });

  test("who comes with another id than the duel knows them by has left it, and their opponent's node is told", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = { ...recordFor(a, b, "duel-walked"), acceptorId: "the-id-they-had" };
    await c.book.keep(record);
    await c.resumeDuelOf(b);
    expect(isInDuel(b.id)).toBe(false);
    expect(await c.book.verdictOf("duel-walked")).toEqual({ winnerId: a.id, reason: "disconnect" });
    expect(c.seen.ran).toEqual([{ username: a.username, action: "duel-over", args: { duelId: "duel-walked", winnerId: a.id, reason: "disconnect" } }]);
  });

  test("is taken up only once they have their layer here: before that the duel would find them off its ground", () => {
    const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
    const layered = receiver.indexOf("await initializePlayerAOI(_pcache);"), resumed = receiver.indexOf("= resumeDuelOf(_pcache, ");
    expect(layered).toBeGreaterThan(-1);
    expect(resumed).toBeGreaterThan(layered);
    expect(receiver.indexOf("resumeDuelOf(_pcache", resumed + 3)).toBe(-1);
  });

  test("who logs in anew after their duel is over is told nothing of it", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = { ...recordFor(a, b, "duel-walked"), acceptorId: "the-id-they-had" };
    await c.book.keep(record);
    await c.book.settle(record, { winnerId: a.id, reason: "forfeit" });
    await c.resumeDuelOf(b);
    expect(c.seen.packets).toEqual([]);
    expect(c.seen.ran).toEqual([]);
  });

  test("nothing happens for a player who is in no duel, or on a single server", async () => {
    const c = carrier(), b = here(140, 100);
    await c.resumeDuelOf(b);
    const single = carrier({ cellsOn: false });
    await single.book.keep(recordFor(elsewhere(100, 100), b, "duel-walked"));
    await single.resumeDuelOf(b);
    expect(isInDuel(b.id)).toBe(false);
    expect([...c.seen.shown, ...single.seen.shown]).toEqual([]);
  });
});

describe("what a duel's opponent left on a player who leaves or comes back", () => {
  test("goes the moment the duel is ending, before the nodes have settled how: a leaving player is saved without it", () => {
    const seenBy: string[][] = [];
    onDuelOver((a, b) => { if (a.startsWith("across-")) seenBy.push([a, b]); });
    const [a, b] = fightingAcross();
    onPlayerDisconnect(a.id);
    // (not settled yet: the duel still stands, and what the two left on each other is gone all the same)
    expect(isInDuel(a.id)).toBe(true);
    expect(seenBy).toEqual([[a.id, b.id]]);
  });

  test("the server ends a leaving player's duel before it saves what is on them, at a disconnect and at a kick", () => {
    const server = readFileSync(new URL("../socket/server.ts", import.meta.url), "utf8");
    for (const [ends, saves] of [["leaveDuel(playerData.id);", "saveLeavingEffects(playerData);"], ["leaveDuel(p.id);", "saveLeavingEffects(p);"]] as const) {
      expect(server.indexOf(ends)).toBeGreaterThan(-1);
      expect(server.indexOf(saves)).toBeGreaterThan(server.indexOf(ends));
      expect(server.indexOf(saves) - server.indexOf(ends)).toBeLessThan(80);
    }
  });

  test("what came with a player whose duel ended on the way is cleared of the opponent's", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = recordFor(a, b, "duel-walked");
    await c.book.keep(record);
    await c.book.settle(record, { winnerId: a.id, reason: "disconnect" });
    await c.dropDuelLeftovers(b, record);
    expect(c.seen.dropped).toEqual([[b.id, a.id]]);
  });

  test("damage over time from the opponent keeps its caster through a handoff, also where the new node does not see them", () => {
    const b = here(140, 100), a = elsewhere(4000, 100);
    const limits = arrivalLimits([], Date.now()), nobody = { caster: () => false };
    const rot = (casterId: string, casterUsername: string) => ({
      id: "rot", spell: "Rot", icon: null, casterId, casterUsername, damagePerTick: 500, interval: 1, duration: 60, stackable: false, maxStacks: 1, stacks: 1, expiresAt: limits.now + 30_000, nextTickAt: limits.now + 1000, particles: null,
    });
    const casters = (raw: any) => handoffStateOf(raw, limits, b.username, nobody).dots.map((d: any) => d.casterId);
    const duel = recordFor(a, b, "duel-walked");
    // Without it the duel would not know the damage for the opponent's: it would neither stop at 1 health nor end with the duel.
    expect(casters({ duel, dots: [rot(a.id, a.username)] })).toEqual([a.id]);
    // Nobody else is believed for it, nor the opponent's id under another name, nor anyone without a duel.
    expect(casters({ duel, dots: [rot("somebody", "else"), rot(a.id, "else")] })).toEqual(["", ""]);
    expect(casters({ dots: [rot(a.id, a.username)] })).toEqual([""]);
  });

  test("nothing is taken off a player whose duel runs here", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = recordFor(a, b, "duel-walked");
    await c.book.keep(record);
    b.duelResumed = c.resumeDuelOf(b);
    await c.dropDuelLeftovers(b, record);
    expect(getDuelId(b.id)).toBe("duel-walked");
    expect(c.seen.dropped).toEqual([]);
  });

  test("nor off one who came with no duel, though their last one is still kept: what is on them is from a later fight", async () => {
    const c = carrier(), b = here(140, 100), a = elsewhere(100, 100);
    const record = recordFor(a, b, "duel-long-over");
    await c.book.keep(record);
    await c.book.settle(record, { winnerId: a.id, reason: "defeat" });
    await c.dropDuelLeftovers(b, null);
    expect(c.seen.dropped).toEqual([]);
  });

  test("a held character's duel ends before what they carry is taken for their reconnect, and is not taken up again", () => {
    const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
    const ends = receiver.indexOf("duelDisconnect(heldHere!.id);"), carries = receiver.indexOf("handoffState(heldHere)");
    expect(ends).toBeGreaterThan(-1);
    expect(carries).toBeGreaterThan(ends);
    expect(receiver).toContain("if (arrival && arrivalState?.duel && ");
  });

  test("what a held character carries after that holds neither the duel nor what the opponent left on them", async () => {
    setDuelCluster(null);
    const a = here(100, 100), b = here(140, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    dots.setPlayerDots(a.id, [{ id: "rot", spell: "Rot", icon: null, casterId: b.id, casterUsername: b.username, damagePerTick: 5, interval: 1, duration: 60, stackable: false, maxStacks: 1, stacks: 1, expiresAt: Date.now() + 60_000, nextTickAt: Date.now() + 60_000, particles: null }]);
    onPlayerDisconnect(a.id);
    expect(duelRecordOf(a.id)).toBeNull();
    expect(dots.getPlayerDots(a.id) ?? []).toEqual([]);
    expect(isInDuel(b.id)).toBe(false);
  });

  test("it is put back on them before it is cleared", () => {
    const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
    const back = receiver.indexOf("effectManager.loadModifiers(effectUsername)");
    expect(back).toBeGreaterThan(-1);
    expect(receiver.indexOf("await dropDuelLeftovers(currentPlayer, ")).toBeGreaterThan(back);
    expect(receiver.indexOf("effectManager.clearAll(effectUsername)")).toBeGreaterThan(receiver.indexOf("await dropDuelLeftovers(currentPlayer, "));
  });
});
