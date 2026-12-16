import { linkCalls, neverRan } from "../../cluster/linkcalls";
import { grants, handOverOf } from "../../cluster/grants";
import { bareMap } from "../../cluster/mirrors";
import log from "../../modules/logger";
import { RULE_LIMITS, type Given } from "../activities/rulesets";
import { REASONS, said, type GatherService, type Gatherer, type ReasonKey, type ServiceDeps } from "./service";
import type { GatherNode } from "./types";

/** A gatherer of a neighbouring node: as their node sees them, with whether their bags have room for what they would get. */
export interface RemoteGatherer extends Gatherer {
  hasRoom: boolean;
}

export interface GatherRequest {
  phase: "start" | "finish";
  nodeId: number;
  gatherer: RemoteGatherer;
  /** What their node settled they get (activities/attempt.ts). The owner asks its own rule set whether that can be. */
  gives: Given[];
}

export interface GatherAnswer {
  ok: boolean;
  reason?: ReasonKey;
  node?: GatherNode;
  gives?: Given[];
  /** A finish's hand-over, parked on the owner (cluster/grants.ts). */
  grantId?: string;
}

/** What a call hands over: its name, and what it is about as the log says it ("node 4"). */
export interface About {
  call: "GATHER_REQUEST" | "BODY_REQUEST";
  thing: string;
}

const lower = (s: unknown) => String(s ?? "").toLowerCase();

/** Owner side: the remote gatherers whose request is being served now, by id. */
export class RemoteGatherers {
  private byId = new Map<string, { gatherer: RemoteGatherer; runs: number }>();

  get(id: string): RemoteGatherer | null {
    return this.byId.get(String(id))?.gatherer ?? null;
  }

  private byName(username: string): RemoteGatherer | null {
    for (const entry of this.byId.values()) if (lower(entry.gatherer.username) === lower(username)) return entry.gatherer;
    return null;
  }

  /** Their node's answer to hasRoomFor, or null when `username` is not a remote gatherer. */
  roomOf(username: string): boolean | null {
    return this.byName(username)?.hasRoom ?? null;
  }

  /** Runs `work` with `gatherer` known; the newest snapshot of a gatherer wins, and it is dropped after its last run. */
  async run<T>(gatherer: RemoteGatherer, work: () => Promise<T>): Promise<T> {
    const key = String(gatherer.id);
    const entry = this.byId.get(key);
    if (entry) {
      entry.gatherer = gatherer;
      entry.runs++;
    } else {
      this.byId.set(key, { gatherer, runs: 1 });
    }
    try {
      return await work();
    } finally {
      const now = this.byId.get(key);
      if (now && --now.runs === 0) this.byId.delete(key);
    }
  }
}

type OwnDeps = Pick<ServiceDeps, "gatherer" | "hasRoomFor">;

export function withRemoteGatherers(base: OwnDeps, gatherers: RemoteGatherers): OwnDeps {
  return {
    gatherer: (id) => gatherers.get(id) ?? base.gatherer(id),
    hasRoomFor: async (username, gives) => gatherers.roomOf(username) ?? (await base.hasRoomFor(username, gives)),
  };
}

export const GATHER_MIRROR_TOLERANCE_PX = 96;

export interface GatherMirror {
  username?: string;
  isDead?: boolean;
  isGhost?: boolean;
  location?: { map?: string; position?: { x?: number; y?: number } };
}

export interface CallerDeps {
  /** The node a mirrored player came from (mirrors.ts mirrorOwner). */
  ownerOf(id: string): string | null;
  /** The mirror with this id (mirrors.ts mirrorPlayers): its name, its state, and where its node last said it stood. */
  mirrorOf(id: string): GatherMirror | null | undefined;
}

export interface AnswerDeps extends CallerDeps {
  service: Pick<GatherService, "start" | "finish">;
  gatherers: RemoteGatherers;
}

/** The snapshot as the rules read it: every field of a gatherer, typed. Null when it cannot be one (no position). */
function snapshotOf(sent: RemoteGatherer): RemoteGatherer | null {
  const x = Number(sent.x);
  const y = Number(sent.y);
  // A position that is not a number would pass the range check (NaN is never farther than the range).
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return {
    id: String(sent.id), username: String(sent.username ?? ""), map: String(sent.map ?? ""),
    layerId: sent.layerId == null ? null : String(sent.layerId), x, y,
    dead: !!sent.dead, stunned: !!sent.stunned, casting: !!sent.casting, moving: !!sent.moving, inCombat: !!sent.inCombat,
    hasRoom: !!sent.hasRoom,
  };
}

/** Whether the snapshot stands somewhere its mirror does not: another map, or farther than the tolerance. */
export function strayed(mirror: GatherMirror | null | undefined, gatherer: RemoteGatherer): boolean {
  const position = mirror?.location?.position;
  if (position?.x == null || position?.y == null) return true;
  const x = Number(position.x);
  const y = Number(position.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return true;
  if (bareMap(mirror?.location?.map) !== bareMap(gatherer.map)) return true;
  const dx = x - gatherer.x;
  const dy = y - gatherer.y;
  return dx * dx + dy * dy > GATHER_MIRROR_TOLERANCE_PX * GATHER_MIRROR_TOLERANCE_PX;
}

/** What a request or an answer says is given, typed. Null when it is no such list. */
export function givesOf(raw: unknown): Given[] | null {
  if (!Array.isArray(raw) || raw.length > RULE_LIMITS.gives) return null;
  const gives = raw.map((row) => ({ item: String(row?.item ?? ""), quantity: Number(row?.quantity) }));
  return gives.every(({ item, quantity }) => item && Number.isInteger(quantity) && quantity > 0) ? gives : null;
}

const listed = (gives: readonly Given[]) => gives.map(({ item, quantity }) => `${lower(item)} ${quantity}`).sort().join("|");

/** The player a call of `from` is for, with their mirror here, or null when `from` has no such player. Dead here is dead. */
export function callerOf(sent: RemoteGatherer | undefined, from: string, deps: CallerDeps): { gatherer: RemoteGatherer; mirror: GatherMirror } | null {
  if (!sent || deps.ownerOf(String(sent.id)) !== from) return null;
  const mirror = deps.mirrorOf(String(sent.id));
  if (!mirror || lower(mirror.username) !== lower(sent.username)) return null;
  const gatherer = snapshotOf(sent);
  if (gatherer) gatherer.dead = gatherer.dead || !!(mirror.isDead || mirror.isGhost);
  return gatherer && { gatherer, mirror };
}

/** Parks what a call hands over before its answer goes out (cluster/grants.ts), as serveItems does. Without a store it is null. */
export const parkGives = async (username: string, gives: readonly Given[], call: About["call"], id?: string): Promise<string | null> =>
  gives.length === 0 ? null : grants.park({ username, items: gives.map(({ item, quantity }) => ({ itemName: item, quantity })), copper: 0, call }, id);

export async function answerGather(request: GatherRequest, from: string, deps: AnswerDeps): Promise<GatherAnswer> {
  const caller = callerOf(request?.gatherer, from, deps);
  if (!caller) return { ok: false, reason: REASONS.gone };
  const { gatherer, mirror } = caller;
  const nodeId = Number(request.nodeId);
  if (request.phase !== "start" && request.phase !== "finish") {
    log.warn(`GATHER_REQUEST from ${from} for ${gatherer.username} has no phase: refused`);
    return { ok: false, reason: REASONS.failed };
  }
  // A finish refused for its place is the node lost to the gatherer, as the service answers a local one.
  const finishing = request.phase === "finish";
  if (strayed(mirror, gatherer)) return { ok: false, reason: finishing ? REASONS.lost : REASONS.gone };
  return deps.gatherers.run(gatherer, async () => {
    if (request.phase === "start") {
      const started = await deps.service.start(gatherer.id, nodeId, []);
      return started.ok ? { ok: true, node: started.node } : { ok: false, reason: started.reason };
    }
    const gives = givesOf(request.gives);
    if (!gives) {
      log.warn(`GATHER_REQUEST from ${from} for ${gatherer.username} does not say what they get: refused`);
      return { ok: false, reason: REASONS.failed };
    }
    // Written on their own node, from what is parked below.
    const outcome = await deps.service.finish(gatherer.id, nodeId, gives, async () => true);
    if (!outcome.ok) return { ok: false, reason: outcome.reason };
    log.info(`GATHER_REQUEST from ${from}: ${gatherer.username} (${gatherer.id}) was handed ${said(gives)} from node ${nodeId}`);
    const grantId = await parkGives(gatherer.username, gives, "GATHER_REQUEST");
    const handed: GatherAnswer = { ok: true, node: outcome.node, gives };
    return grantId ? { ...handed, grantId } : handed;
  });
}

export const requestGather = (owner: string, request: GatherRequest): Promise<GatherAnswer> =>
  requestHanded<ReasonKey, GatherAnswer>(owner, { call: "GATHER_REQUEST", thing: `node ${request.nodeId}` }, request);

type Asked = { phase: string; gatherer: RemoteGatherer; gives: Given[] };
type Answered<R> = { ok: boolean; reason?: R; gives?: Given[]; grantId?: string };

/** Asks the owner of a thing. A finish hands over what was settled: it is claimed here, or what may have become of it is logged. */
export async function requestHanded<R extends string, A extends Answered<R | typeof REASONS.failed>>(owner: string, { call, thing }: About, request: Asked): Promise<A> {
  const failed = { ok: false, reason: REASONS.failed } as A;
  const outcome = await linkCalls.call<A>(owner, call, request);
  const what = `${call} finish of ${thing} (${said(request.gives)}) on ${owner} for ${request.gatherer?.username}`;
  if (outcome.ok && outcome.answer) {
    const grantId = request.phase === "finish" && outcome.answer.ok ? outcome.answer.grantId : undefined;
    // As askOwner: a parked item is written here only once this node has taken it.
    if (typeof grantId === "string" && !(await grants.claim(grantId, handOverOf({ items: outcome.answer.gives })))) {
      log.warn(`${what}: hand-over ${grantId} was not claimed here, so it is not written here (${owner}'s recovery has it, unless the line above says it may be lost)`);
      return failed;
    }
    return outcome.answer;
  }
  if (request.phase === "finish") {
    const after = grants.attached() ? `if ${owner} took anything for them, its recovery gives it` : "what the owner took for them may be lost";
    if (outcome.ok || !neverRan(outcome)) log.warn(`${what} ended ${outcome.ok ? "empty" : outcome.why}: ${after}`);
    else if (outcome.why !== "down") log.warn(`${what} ended ${outcome.why}: it did not run, so nothing was taken`);
  }
  return failed;
}

export interface ReceiveDeps {
  /** What was asked for, settled here: the owner's answer must say the same (security review L7). */
  gives: Given[];
  /** Whether the player's session is still the one this node holds (a player who left, or logged in elsewhere, is not). */
  stillHere(): boolean;
  /** Writes it: false when nothing was written, "refused" when the player no longer had what the try takes. */
  give(grantId?: string): Promise<boolean | "refused">;
}

export const receiveGathered = (username: string, owner: string, nodeId: number, answer: GatherAnswer, deps: ReceiveDeps) =>
  receiveHanded(username, owner, { call: "GATHER_REQUEST", thing: `node ${nodeId}` }, answer, deps);

/** Writes what the owner of a thing handed over for a player here. What cannot be written now is parked again, or logged by name as lost. */
export async function receiveHanded(username: string, owner: string, { call, thing }: About, answer: Answered<string>, deps: ReceiveDeps): Promise<{ ok: true } | { ok: false; reason: "failed" }> {
  const { gives } = deps, failed = { ok: false as const, reason: REASONS.failed };
  const answered = givesOf(answer.gives);
  if (!answered || listed(answered) !== listed(gives)) {
    log.warn(`${call} finish of ${thing} on ${owner} for ${username}: the answer gives ${answered ? said(answered.map((row) => ({ ...row, item: row.item.slice(0, 64) }))) : "no list"} and ${said(gives)} was asked for: nothing is granted`);
    return failed;
  }
  const grantId = typeof answer.grantId === "string" ? answer.grantId : undefined;
  const lost = `${said(gives)} from ${thing} of ${owner} was lost for ${username}`;
  // The session may have ended during the round trip: another node can hold this player's rows by now.
  if (!deps.stillHere()) {
    await parkAgain(call, username, gives, `${lost}, who left meanwhile`, grantId);
    return failed;
  }
  let given: boolean | "refused";
  try {
    given = await deps.give(grantId);
  } catch (error) {
    log.error(`${lost}: ${error}`);
    return failed;
  }
  if (given === true) return { ok: true };
  // Parked again it would be given for nothing: they no longer have what the try takes.
  if (given === "refused") log.info(`${lost}: they no longer had what it takes`);
  else await parkAgain(call, username, gives, lost, grantId);
  return failed;
}

async function parkAgain(call: About["call"], username: string, gives: readonly Given[], lost: string, grantId?: string): Promise<void> {
  if (gives.length === 0) return;
  let id: string | null = null;
  try {
    id = await parkGives(username, gives, call, grantId);
  } catch (error) {
    log.error(`${lost} (it could not be parked again: ${error})`);
    return;
  }
  if (!id) {
    log.error(lost);
    return;
  }
  log.warn(`${said(gives)} for ${username} could not be written here: it is parked again as hand-over ${id}`);
}
