import { randomUUID } from "node:crypto";
import { sharedState } from "../cluster/sharedstate";
import { askPlayer, deliverToPlayer, whetherOnline } from "../cluster/deliver";
import log from "../modules/logger";
import playerCache from "../services/playermanager";
import { battlegroundDefs, problemsOf } from "../systems/battlegrounds/definitions";
import {
  accept, drop, emptyQueue, endBattle, entryOf, expire, inviteOf, newBattle, refill, runningOf, shuffled, stand, startBattle, waitingCount,
  type QueueState,
} from "../systems/battlegrounds/queue";
import { battleRole } from "../systems/battlegrounds/gear";
import { battleRecords } from "../systems/battlegrounds/record";
import type { Battleground, BattleRole, Side } from "../systems/battlegrounds/types";
import { dungeonCharacters } from "../systems/dungeons/characterstate";
import { bareName, isCopyKey } from "../systems/dungeons/copykey";
import { Events, listener } from "../systems/events";
import { partyById } from "../systems/finder/group";
import { setting } from "../systems/gamesettings/store";
import { capital } from "../systems/partyrules";
import parties from "../systems/parties";
import player from "../systems/player";
import { roleOfCharacter } from "../systems/subclasschoice";
import { detailsOf, type BattleDetails } from "./battledetails";
import { battleHere, closeBattle, openField, quitBattle, seat, setBattleQueue, startBattlefields, startSpot, watchesInside } from "./battlefield";
import { packetManager } from "./packet_manager";
import { despawnBatchQueue, forceStopPlayerMovement, sendPacket, spawnBatchQueue, transitionPlayerToMap } from "./receiver";

/** Battlegrounds from the outside: the queue and the way in. The battles themselves are in battlefield.ts. */

/** Where a player stands. Times are ms. */
export interface BattleStatus {
  queue: { waitedMs: number } | null;
  /** (their side is not told before they are in) */
  invite: { name: string; leftMs: number } | null;
  /** Whether a place in a battle is theirs. */
  inBattle: boolean;
}
export interface BattleOffer {
  battlegrounds: Array<BattleDetails & { levelMin: number; levelMax: number; minPlayers: number; waiting: number; running: number; locked: string | null }>;
  /** How many are in the player's party, themselves too; 0 without one. */
  party: number; canQueue: string | null;
  wins: number; losses: number; kills: number; deaths: number;
}

/** By battleground: how many wait for it, and how many battles of it run. */
export type BattleWaiting = Record<number, { waiting: number; running: number }>;

/** A battle that runs, on any node. */
export interface BattleRunning { id: string; name: string; sides: Array<{ name: string; color: string; players: number }> }

const LOOK_MS = 5000;
const LEVEL_WAIT_MS = 1500;
const keep = sharedState<QueueState>("battlegrounds", emptyQueue);
const tell = (name: string, message: string) => deliverToPlayer(name, packetManager.notify({ message }));
const open = () => setting("battlegroundsOpen") === 1;
const sizesOf = (def: Battleground) => ({ teamSize: def.rules.teamSize, minPlayers: def.rules.minPlayers });
const inviteUntil = () => Date.now() + setting("battleInviteSeconds") * 1000;

const roleOf = async (name: string): Promise<BattleRole> => battleRole((await roleOfCharacter(name))?.role);
async function levelOf(name: string): Promise<number | null> {
  const here = playerCache.getByUsername(name) as any;
  if (here) return Number(here.stats?.level) || 1;
  const answer = await askPlayer<number>(name, "finder-level", null, LEVEL_WAIT_MS);
  return answer.status === "answered" ? answer.value : null;
}
const partyOf = async (name: string) => {
  const id = await parties.getPartyId(name);
  return id === null ? null : partyById(id);
};
const minutes = (ms: number) => { const left = Math.max(1, Math.ceil(ms / 60_000)); return `${left} minute${left === 1 ? "" : "s"}`; };

// ----------------------------------------------------------------- status

function statusOf(name: string, state: QueueState, defs: Battleground[]): BattleStatus {
  const entry = entryOf(state, name), invite = inviteOf(state, name);
  const asked = invite && state.running.find((one) => one.id === invite.match), def = asked && defs.find((one) => one.id === asked.battleground);
  return {
    queue: entry && { waitedMs: Date.now() - entry.since },
    invite: invite && def ? { name: def.name, leftMs: Math.max(0, invite.until - Date.now()) } : null,
    inBattle: !!runningOf(state, name),
  };
}
export const sendBattleStatus = (name: string): Promise<void> => showAll([name]);
/** Shows players where they stand. The queue and the battlegrounds are read once for all of them: with a full queue everyone is shown every time someone joins. */
async function showAll(names: Iterable<string>): Promise<void> {
  const all = [...new Set(names)];
  if (!all.length) return;
  const [state, defs] = await Promise.all([keep.read(), battlegroundDefs.all()]);
  await Promise.all(all.map((name) => deliverToPlayer(name, packetManager.battleStatus(statusOf(name, state, defs)))
    .catch((error) => log.warn(`${name} could not be shown the battleground queue: ${error}`))));
}

const waitingOf = (state: QueueState, defs: Battleground[]): BattleWaiting =>
  Object.fromEntries(defs.map((def) => [def.id, { waiting: waitingCount(state, def.id), running: state.running.filter((one) => one.battleground === def.id).length }]));
export const playable = async (): Promise<Battleground[]> => (await battlegroundDefs.all()).filter((def) => def.enabled && problemsOf(def).length === 0);

/** The battles that run, for staff. */
export async function battlesNow(): Promise<BattleRunning[]> {
  const [state, defs] = await Promise.all([keep.read(), battlegroundDefs.all()]);
  return state.running.flatMap((match) => {
    const def = defs.find((one) => one.id === match.battleground);
    return def ? [{ id: match.id, name: def.name, sides: def.sides.map(({ name, color }, side) => ({ name, color, players: match.seats.filter((one) => one.side === side).length })) }] : [];
  });
}

/** A battle that runs, with its map and rules; null for one that is over. */
export async function battleNow(id: unknown): Promise<{ id: string; key: string; def: Battleground } | null> {
  const match = (await keep.read()).running.find((one) => one.id === id), def = match && (await battlegroundDefs.all()).find((one) => one.id === match.battleground);
  return match && def ? { id: match.id, key: match.key, def } : null;
}

/** Who has the window open here, and what they were last told of who waits. */
const looking = new Set<string>();
let toldWaiting = "";
export const lookAway = (name: string): void => { looking.delete(name); };

/** Whoever looks at the window sees the players come and go. */
async function showWaiting(state: QueueState): Promise<void> {
  if (!looking.size) return;
  const waiting = waitingOf(state, await playable()), text = JSON.stringify(waiting);
  if (text === toldWaiting) return;
  toldWaiting = text;
  const packet = packetManager.battleWaiting(waiting);
  for (const name of [...looking]) {
    const p = playerCache.getByUsername(name) as any;
    if (p?.wt) sendPacket(p.wt, packet);
    else looking.delete(name);
  }
}

export async function offerFor(p: any): Promise<BattleOffer> {
  const name = String(p.username), [state, record, party] = await Promise.all([keep.read(), battleRecords.of(name), partyOf(name)]);
  const level = Number(p.stats?.level) || 1, defs = await playable(), waiting = waitingOf(state, defs);
  looking.add(name);
  return {
    battlegrounds: await Promise.all(defs.map(async (def) => ({
      ...(await detailsOf(def)), levelMin: def.rules.levelMin, levelMax: def.rules.levelMax, minPlayers: def.rules.minPlayers, ...waiting[def.id]!, locked: levelLock(def, level),
    }))),
    party: party?.members.length ?? 0,
    canQueue: !open() ? "Battlegrounds are closed." : isGuest(name) ? FOR_ACCOUNTS : party && party.leader.toLowerCase() !== name.toLowerCase() ? "Your party leader queues for your party."
      : record.lockedUntil > Date.now() ? `You left a battle. You can queue again in ${minutes(record.lockedUntil - Date.now())}.` : null,
    wins: record.wins, losses: record.losses, kills: record.kills, deaths: record.deaths,
  };
}

/** A guest casts nothing and cannot be attacked, so there is no battle for them. */
const isGuest = (name: string): boolean => (playerCache.getByUsername(name) as any)?.isGuest === true;
const FOR_ACCOUNTS = "Please create an account to use that feature.";

const levelLock = (def: Battleground, level: number): string | null =>
  level < def.rules.levelMin ? `Requires level ${def.rules.levelMin}` : level > def.rules.levelMax ? `Only up to level ${def.rules.levelMax}` : null;

// ------------------------------------------------------------------ queue

/** Puts a player, or the party they lead, in the queue for every battleground they can enter: which one it is turns out by chance. Why not, or null. */
export async function joinQueue(name: string): Promise<string | null> {
  if (!open()) return "Battlegrounds are closed.";
  let defs = await playable();
  if (!defs.length) return "There are no battlegrounds.";
  const party = await partyOf(name);
  if (party && party.leader.toLowerCase() !== name.toLowerCase()) return "Your party leader queues for your party.";
  const names = party?.members ?? [name], self = (one: string) => one.toLowerCase() === name.toLowerCase();
  const largest = Math.max(...defs.map((def) => def.rules.teamSize));
  if (names.length > largest) return `A side has only ${largest} players.`;
  defs = defs.filter((def) => names.length <= def.rules.teamSize);
  const players: Array<{ name: string; role: BattleRole }> = [];
  for (const one of names) {
    const who = self(one) ? "You are" : `${capital(one)} is`, level = await levelOf(one);
    if (level === null) return `${who} not online.`;
    if (isGuest(one)) return self(one) ? FOR_ACCOUNTS : `${capital(one)} is a guest and cannot join.`;
    const fit = defs.filter((def) => !levelLock(def, level)), lock = levelLock(defs[0]!, level);
    if (!fit.length) return self(one) ? `${lock}.` : `${capital(one)}: ${lock!.toLowerCase()}.`;
    defs = fit;
    const { lockedUntil } = await battleRecords.of(one);
    if (lockedUntil > Date.now()) return `${self(one) ? "You" : capital(one)} left a battle and can queue again in ${minutes(lockedUntil - Date.now())}.`;
    players.push({ name: one, role: await roleOf(one) });
  }
  const why = await keep.change(async (state) => {
    for (const { name: one } of players) {
      if (runningOf(state, one)) return `${self(one) ? "You are" : `${capital(one)} is`} in a battle already.`;
      if (entryOf(state, one) || inviteOf(state, one)) return `${self(one) ? "You are" : `${capital(one)} is`} in the queue already.`;
    }
    state.entries.push({ id: randomUUID(), partyId: party?.id ?? null, players, battlegrounds: defs.map((def) => def.id), since: Date.now() });
    return null;
  });
  if (why === null) await showAll(names);
  return why;
}

export async function leaveQueue(name: string): Promise<void> {
  const out = await keep.change(async (state) => drop(state, name));
  await showAll([name, ...out]);
  for (const other of out) if (other.toLowerCase() !== name.toLowerCase()) await tell(other, `${capital(name)} took your party out of the battleground queue.`);
}

/** A player whose battle is ready goes into it, or not. */
export async function answerInvite(p: any, goes: boolean): Promise<void> {
  const name = String(p.username);
  if (!goes) return leaveQueue(name);
  const refuse = (message: string) => sendPacket(p.wt, packetManager.notify({ message }));
  if (p.isDead || p.isGhost) return refuse("You cannot enter a battle while dead.");
  if (p.combat) return refuse("You cannot enter a battle while in combat.");
  if (watchesInside(p)) return refuse("Stop spectating before you enter a battle.");
  const got = await keep.change(async (state) => accept(state, name));
  if (!got) {
    refuse("That battle is no longer open.");
    return sendBattleStatus(name);
  }
  if (!(await goIn(p, got.match.battleground, got.match.id, got.match.key, got.side).catch((error) => { log.error(`${name} could not enter a battle: ${error}`); return false; }))) {
    await keep.change(async (state) => stand(state, got.match.id, name));
    refuse("You could not be taken to the battle. Try again.");
  }
  await sendBattleStatus(name);
}

async function goIn(p: any, battleground: number, match: string, key: string, side: Side): Promise<boolean> {
  const def = await battlegroundDefs.get(battleground);
  if (!def || !p.location?.position) return false;
  await seat(match, p.username, side);
  return takeIn(p, key, startSpot(def, side));
}

/** Takes a player onto a battle's map, and keeps where they came from. */
export async function takeIn(p: any, key: string, to: { x: number; y: number }): Promise<boolean> {
  const at = p.location.position;
  // Whoever is in a dungeon comes back to its door.
  if (!isCopyKey(String(p.location.map))) await dungeonCharacters.setPortal(p.username, { map: bareName(String(p.location.map)), x: Math.round(at.x), y: Math.round(at.y) });
  await forceStopPlayerMovement(p);
  const spot = { ...to, direction: "down" };
  if (!(await player.arriveAt(p.id, key, spot as any))) return false;
  await transitionPlayerToMap(p, key, spot, p.wt, spawnBatchQueue, despawnBatchQueue);
  return true;
}

/** A player leaves the battle they are in. */
export async function leaveBattle(p: any): Promise<void> {
  await quitBattle(p);
  await sendBattleStatus(p.username);
}

// ------------------------------------------------------------------- tick

let looked = 0;

async function tick(): Promise<void> {
  const now = Date.now(), before = await keep.read();
  await showWaiting(before);
  if (!before.entries.length && !before.invites.length && !before.running.length) return;
  const defs = await battlegroundDefs.all(), sizes = (id: number) => { const def = defs.find((one) => one.id === id); return def && sizesOf(def); };

  // Who took a place on another node is in the battle from here.
  for (const match of before.running) if (battleHere(match.id)) for (const one of match.seats) await seat(match.id, one.name, one.side);

  const late = await keep.change(async (state) => expire(state, now));
  for (const one of late) await tell(one.name, "You did not enter the battle in time and left the queue.");
  await showAll(late.map((one) => one.name));

  if (now - looked >= LOOK_MS) {
    looked = now;
    for (const entry of before.entries) for (const { name } of entry.players) {
      if ((await whetherOnline(name)) === false) { await leaveQueue(name); break; }
    }
    const asked = await keep.change(async (state) => state.running.flatMap((match) => { const size = sizes(match.battleground); return size && battleHere(match.id)?.phase !== "over" ? refill(state, match, size, inviteUntil()) : []; }));
    await showAll(asked.map((one) => one.name));
  }

  for (const def of shuffled(defs)) {
    if (!def.enabled || !newBattle(await keep.read(), def.id, sizesOf(def))) continue;
    // The map is opened first: whoever is asked can go in at once.
    const { id, key } = await openField(def);
    const asked = await keep.change(async (state) => {
      const taken = newBattle(state, def.id, sizesOf(def));
      return taken && startBattle(state, { id, battleground: def.id, key, node: null, open: true, seats: [] }, taken, inviteUntil());
    });
    if (!asked) { await closeBattle(id); continue; }
    log.info(`[Battlegrounds] ${def.name} opened for ${asked.length} players (${key})`);
    await showAll(asked.map((one) => one.name));
  }
}

/** Starts the queue's part of the server's tick, and its watch on the parties. */
export function startBattlegrounds(): void {
  startBattlefields();
  setBattleQueue({
    stood: async (match, name, deserted) => {
      await keep.change(async (state) => stand(state, match, name));
      const def = battleHere(match)?.def;
      if (deserted && def && def.rules.leaverSeconds > 0) await battleRecords.change(name, (record) => ({ ...record, lockedUntil: Date.now() + def.rules.leaverSeconds * 1000 }));
      await sendBattleStatus(name);
    },
    ended: async (match) => {
      const asked = await keep.change(async (state) => endBattle(state, match));
      await showAll(asked.map((one) => one.name));
    },
  });
  let running = false;
  listener.on(Events.SERVER_TICK, async () => {
    if (running) return;
    running = true;
    try {
      await tick();
    } catch (error) {
      log.error(`The battleground queue's tick failed: ${error}`);
    } finally {
      running = false;
    }
  });
  listener.on(Events.PARTY_CHANGED, async (event: any) => {
    const names = [...new Set([event?.username, event?.kickedUsername, ...(event?.members ?? [])].filter((name): name is string => typeof name === "string" && !!name))];
    try {
      const state = await keep.read();
      const changed = names.find((name) => { const entry = entryOf(state, name); return entry && (entry.partyId !== null || names.length > 1); });
      if (!changed) return;
      const out = await keep.change(async (held) => drop(held, changed));
      await showAll(out);
      for (const name of out) await tell(name, "Your party changed and left the battleground queue.");
    } catch (error) {
      log.error(`The battleground queue could not follow a party's change: ${error}`);
    }
  });
}
