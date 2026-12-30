import { randomUUID } from "node:crypto";
import { deliverToPlayer } from "../cluster/deliver";
import log from "../modules/logger";
import { getIconUrl } from "../modules/spriteSheetManager";
import assetCache from "../services/assetCache";
import mapIndex from "../services/mapindex";
import playerCache from "../services/playermanager";
import creatures from "../systems/creatures";
import {
  countOf, died, enter, fighterOf, flagRefusal, graveyardFor, healed, hit, leave, openMatch, placeOf, slain, stateOf, tick, timeIn, useFlag,
  type Match, type News,
} from "../systems/battlegrounds/match";
import { battleRole } from "../systems/battlegrounds/gear";
import { payOut, type Pay } from "../systems/battlegrounds/rewards";
import { callTruce, clearSide, forgetMatch, matchIdOf, setSide, setWatching } from "../systems/battlegrounds/sides";
import type { Battleground, Place, Side, Spot } from "../systems/battlegrounds/types";
import { copyBook } from "../systems/dungeons/copybook";
import { bareName } from "../systems/dungeons/copykey";
import { Events, listener } from "../systems/events";
import { setting } from "../systems/gamesettings/store";
import skeletons from "../systems/skeletons";
import { itemsByName, linkOf, type ItemLink } from "../systems/itemlinks";
import { lowerSolid, raiseSolid } from "../systems/solids";
import { rolesOf } from "../systems/subclasschoice";
import { detailsOf, type BattleDetails } from "./battledetails";
import { closeCopyHere, openMapCopy, sendToPortal } from "./dungeons";
import { packetManager } from "./packet_manager";
import { castStanding, interruptPlayerCast, placePlayer, sendBelongingsOf, sendPacket } from "./receiver";
import { showStealth } from "./stealthshown";
import { reviveWhole } from "./wholerevive";

/** The battles that are fought on this node: each on a copy of its map, with its gates, guards, flags and dead (systems/battlegrounds/match.ts has the rules). */

/** What a player of a battle is shown of it. Times are what is left, in ms. */
export interface BattleView {
  id: string; name: string; map: string; phase: Match["phase"]; side: Side; leftMs: number; riseMs: number | null;
  sides: Array<{ name: string; color: string; left: number; full: number; players: number }>;
  places: Array<{ id: string; name: string; kind: Place["kind"]; x: number; y: number; owner: Side | null; contestedBy: Side | null; leftMs: number; destroyed: boolean; particle: string | null }>;
  gates: Array<Spot & { id: string; width: number; particle: string | null }>;
  reach: number;
  /** For whoever only watches, unseen on the map: `side` means nothing to them. */
  spectating?: true;
}
export interface ScoreRow { name: string; side: Side; className: string; spec: string; kills: number; deaths: number; assists: number; damage: number; healing: number; flags: number; here: boolean }
export interface BattleResult { winner: Side | null; won: boolean; /** How long was fought (ms). */ foughtMs: number; pay: (Omit<Pay, "items"> & { items: Array<Pay["items"][number] & { info: ItemLink | null }> }) | null }

export interface BattleNews { at: number; text: string; color: string | null }
/** A battle as the instance editor shows it: all of both sides. Health is what is left of it, 0 to 100. */
export interface WatchedBattle {
  battle: BattleView; map: BattleDetails["map"]; score: ScoreRow[]; news: BattleNews[];
  players: Array<{ name: string; side: Side; x: number; y: number; health: number; dead: boolean }>;
  leaders: Array<{ place: string; name: string; x: number; y: number; health: number }>;
}

/** A gate is made of pieces this wide: a solid is half as deep as it is wide. */
const GATE_PIECE = 64;
/** A ghost farther than this (px) from where it rises is taken there. */
const RISE_REACH = 160;
/** Who has a place but has not come in by then is not coming. */
const ARRIVE_MS = 90_000;
const WARN_IDLE_MS = 60_000;
const NEWS_KEPT = 100;

interface Seat { name: string; side: Side; since: number; away: number; at: string; warned: boolean }
interface Field {
  match: Match; key: string; gates: BattleView["gates"];
  seats: Map<string, Seat>;
  guards: Map<string, number[]>; marshals: Map<string, number[]>;
  /** The captains and commanders, by creature. */
  leaders: Map<number, string>;
  classes: Map<string, { className: string; spec: string }>;
  watching: Set<string>;
  /** Staff who stand on the map to watch, by name. They have no seat, and no part in anything. */
  spectators: Set<string>;
  dirty: boolean; ticks: number; closing: boolean;
  /** What burns at the flags and gates, and the connections that know what it looks like. */
  particles: Particle[]; told: WeakSet<object>; details: BattleDetails;
  /** What was called out, the last first. */
  news: BattleNews[];
}
const fields = new Map<string, Field>();
const lower = (name: string) => name.toLowerCase();

/** Told when a battle has a free place, and when it is no more; set by the queue. */
let onSeats: { stood(match: string, name: string, deserted: boolean): Promise<void>; ended(match: string): Promise<void> } | null = null;
export const setBattleQueue = (queue: typeof onSeats): void => { onSeats = queue; };

export const battleHere = (id: string): Match | null => fields.get(id)?.match ?? null;
const fieldOf = (p: any): Field | null => {
  const id = matchIdOf(p?.username), field = id ? fields.get(id) : undefined;
  return field && bareName(String(p.location?.map ?? "")) === field.key ? field : null;
};
const playersOn = (field: Field): any[] => [...(mapIndex.getPlayersOnMap(field.key) ?? [])].map((id) => playerCache.get(id)).filter((p: any) => p?.wt);
/** The battle someone watches from its map. */
const watchedBy = (p: any): Field | null => {
  const name = lower(String(p?.username ?? "")), key = bareName(String(p?.location?.map ?? ""));
  return [...fields.values()].find((field) => field.key === key && field.spectators.has(name)) ?? null;
};
export const watchesInside = (p: any): boolean => watchedBy(p) !== null;
/** Takes someone who watches out of a battle that closes; set by socket/battlewatch.ts. */
let sendWatcherOut: (p: any) => Promise<unknown> = async () => {};
export const setWatcherExit = (exit: typeof sendWatcherOut): void => { sendWatcherOut = exit; };
const seatOf = (field: Field, name: unknown): Seat | undefined => field.seats.get(lower(String(name ?? "")));

// ---------------------------------------------------------------- opening

function gatesOf(def: Battleground, id: string): BattleView["gates"] {
  return def.places.flatMap((place) => {
    if (place.kind !== "camp" || !place.gate || def.rules.prepareSeconds <= 0) return [];
    const { x, y, width } = place.gate, count = Math.max(1, Math.round(width / GATE_PIECE)), piece = width / count;
    const particle = place.side === null ? null : def.sides[place.side].particle;
    return Array.from({ length: count }, (_, i) => ({ id: `gate:${id}:${place.id}:${i}`, x: Math.round(x - width / 2 + piece * (i + 0.5)), y, width: piece, particle }));
  });
}

/** Opens the battle's copy of the map and puts everything of it in place. */
export async function openField(def: Battleground): Promise<{ id: string; key: string }> {
  const id = randomUUID().slice(0, 8), gates = gatesOf(def, id), burns = new Set([def.neutralParticle, ...def.sides.map((side) => side.particle)].filter(Boolean).map((one) => lower(one!)));
  const field: Field = {
    match: openMatch(id, def, Date.now()), key: "", gates, seats: new Map(), guards: new Map(), marshals: new Map(), leaders: new Map(),
    classes: new Map(), watching: new Set(), spectators: new Set(), dirty: true, ticks: 0, closing: false,
    particles: (((await assetCache.get("particles")) as Particle[] | null) ?? []).filter((one) => burns.has(lower(String(one.name)))), told: new WeakSet(), details: await detailsOf(def), news: [],
  };
  const copy = await openMapCopy(def.map, async (key) => {
    field.key = key;
    return { dungeonId: -def.id, size: 20, bossTotal: 0, battle: id };
  });
  for (const gate of gates) raiseSolid({ id: gate.id, map: copy.key, layerId: null, x: gate.x, y: gate.y, width: gate.width });
  for (const place of def.places) {
    postGuards(field, place);
    if (place.creature === undefined || place.side === null) continue;
    const leads = place.kind === "captain" || place.kind === "commander", at = place.post ?? place;
    const ids = creatures.spawnOfSide(copy.key, place.side, [{ template: place.creature, x: at.x, y: at.y }]);
    if (!ids.length) log.warn(`[Battlegrounds] ${def.name}: ${place.name} has a creature that does not exist (${place.creature})`);
    if (leads) for (const creature of ids) field.leaders.set(creature, place.id);
    else field.marshals.set(place.id, ids);
  }
  fields.set(id, field);
  return { id, key: copy.key };
}

/** The guards of whoever has a place now, instead of those who stood there. */
function postGuards(field: Field, place: Place): void {
  creatures.dismissCreatures(field.guards.get(place.id) ?? []);
  field.guards.delete(place.id);
  const state = stateOf(field.match, place.id);
  if (!place.guards?.length || state.owner === null || state.contestedBy !== null || state.destroyed) return;
  const template = field.match.def.sides[state.owner].guard;
  if (template !== null) field.guards.set(place.id, creatures.spawnOfSide(field.key, state.owner, place.guards.map((at) => ({ template, ...at }))));
}

/** Where a player of a side comes in. */
export function startSpot(def: Battleground, side: Side): Spot {
  const camp = def.places.find((place) => place.kind === "camp" && place.side === side)!, spots = camp.start?.length ? camp.start : [camp.rise ?? camp];
  return spots[Math.floor(Math.random() * spots.length)]!;
}

/** A place in the battle is a player's: they are on their way, or were in it before. */
export async function seat(id: string, name: string, side: Side): Promise<void> {
  const field = fields.get(id);
  if (!field || seatOf(field, name)) return;
  field.seats.set(lower(name), { name, side, since: Date.now(), away: 0, at: "", warned: false });
  setSide(name, id, side);
  await editCopy(field, (entered) => [...entered, lower(name)]);
  await learnClass(field, name);
}
/** Who may stand on the map to watch, from now on. Those who come in are let in as fighters are: also after a lost connection. */
export async function setSpectators(id: string, names: string[]): Promise<void> {
  const field = fields.get(id), now = new Set(names.map(lower));
  if (!field) return;
  const come = [...now].filter((name) => !field.spectators.has(name)), gone = [...field.spectators].filter((name) => !now.has(name));
  if (!come.length && !gone.length) return;
  field.spectators = now;
  for (const name of come) setWatching(name, field.key);
  for (const name of gone) {
    field.watching.delete(name);
    setWatching(name, null);
    // All of it is shown again to one who comes back.
    const p = playerCache.getByUsername(name) as any;
    if (p?.wt) field.told.delete(p.wt);
  }
  await editCopy(field, (entered) => [...entered.filter((name) => !gone.includes(name) || !!seatOf(field, name)), ...come.filter((name) => !entered.includes(name))]);
}
/** Where someone who watches comes in: beside a player, else at the graveyard nearest the middle. */
export function watchSpot(def: Battleground, id: string, beside: string | null): Spot {
  const field = fields.get(id), one = field && beside ? playersOn(field).find((p) => lower(p.username) === lower(beside) && seatOf(field, p.username)) : null;
  if (one) return { x: Math.round(one.location.position.x), y: Math.round(one.location.position.y) };
  const flags = def.places.filter((place) => place.rise && place.kind === "graveyard"), middle = { x: def.places.reduce((n, place) => n + place.x, 0) / def.places.length, y: def.places.reduce((n, place) => n + place.y, 0) / def.places.length };
  const far = (place: Place) => Math.hypot(place.x - middle.x, place.y - middle.y);
  return flags.sort((a, b) => far(a) - far(b))[0]?.rise ?? startSpot(def, 0);
}
async function learnClass(field: Field, name: string): Promise<void> {
  const role = (await rolesOf([name]))[name];
  field.classes.set(lower(name), { className: role?.className ?? "", spec: role?.subclass ?? "" });
}

async function editCopy(field: Field, change: (entered: string[]) => string[]): Promise<void> {
  const book = copyBook();
  await book.locked(-field.match.def.id, async () => {
    const copy = await book.get(field.key);
    if (copy) await book.put({ ...copy, entered: change(copy.entered) });
  });
}

/** A player is out of the battle for good. `deserted`: they left while it ran. */
async function stand(field: Field, name: string, deserted: boolean): Promise<void> {
  const id = field.match.id, one = seatOf(field, name);
  if (!one) return;
  field.seats.delete(lower(name));
  field.watching.delete(lower(name));
  leave(field.match, name, deserted, Date.now());
  clearSide(name, id);
  skeletons.clear(field.key, one.name);
  field.dirty = true;
  await editCopy(field, (entered) => entered.filter((other) => other !== lower(name)));
  await onSeats?.stood(id, one.name, deserted && field.match.phase !== "over");
}

/** Takes a player out of the battle and back to where they were. */
export async function quitBattle(p: any, deserted = true): Promise<void> {
  const field = fieldOf(p);
  if (!field) return;
  await stand(field, p.username, deserted);
  sendPacket(p.wt, packetManager.battleState(null));
  if (p.casting) await interruptPlayerCast(p);
  if (p.isDead || p.isGhost) await reviveWhole(p);
  await sendToPortal(p);
}

// ------------------------------------------------------------------ dying

/** The graveyard a dead player's spirit goes to in a battle; null for one who is in none. */
export function battleGraveyard(p: any): { map: string; x: number; y: number } | null {
  const field = fieldOf(p), one = field && seatOf(field, p.username);
  const at = one && graveyardFor(field.match, one.side, p.location.position);
  return at ? { map: field.key, x: at.x, y: at.y } : null;
}

/** All of the battle's spirits come back to life at the graveyards of their sides. */
async function rise(field: Field): Promise<void> {
  for (const p of playersOn(field)) {
    if (!p.isGhost || p.ghostTeleportPending) continue;
    try {
      const at = battleGraveyard(p), here = p.location.position;
      await reviveWhole(p);
      skeletons.clear(field.key, p.username, setting("battleSkeletonSeconds") * 1000);
      if (at && Math.hypot(at.x - here.x, at.y - here.y) > RISE_REACH) await placePlayer(p, field.key, at.x, at.y);
    } catch (error) {
      log.error(`${p.username} could not rise in battle ${field.match.id}: ${error}`);
    }
  }
}

// ------------------------------------------------------------------ flags

const FLAG_NOTES = { graveyard: "Claiming", supply: "Claiming", tower: "Setting fire to" } as const;

/** A player uses the flag they stand at. */
export async function useFlagOf(p: any, id: unknown): Promise<void> {
  const field = fieldOf(p), place = field && placeOf(field.match, id), at = p?.location?.position;
  if (!field || !place || !at || p.isDead || p.isGhost) return;
  const refuse = (message: string) => sendPacket(p.wt, packetManager.notify({ message }));
  if (Math.hypot(at.x - place.x, at.y - place.y) > setting("battleFlagRange")) return refuse("You are too far away.");
  const why = flagRefusal(field.match, p.username, place.id);
  if (why) return refuse(why);
  if (p.isVanished || p.isStealth) return refuse("You cannot do that while hidden.");
  if (p.moving) return refuse("You must stand still to do that.");
  const own = stateOf(field.match, place.id).owner === seatOf(field, p.username)?.side;
  const note = own ? "Defending" : FLAG_NOTES[place.kind as keyof typeof FLAG_NOTES];
  const after = await castStanding(p, `${note} ${place.name}`, field.match.def.rules.flagSeconds * 1000);
  // (somebody else may have been quicker)
  if (after && fieldOf(after) === field) await act(field, useFlag(field.match, after.username, place.id, Date.now()));
}

// ------------------------------------------------------------------- news

function say(field: Field, text: string, side: Side | null): void {
  const color = side === null ? null : field.match.def.sides[side].color, packet = packetManager.battleNews({ text, color });
  for (const p of playersOn(field)) sendPacket(p.wt, packet);
  field.news.unshift({ at: Date.now(), text, color });
  field.news.length = Math.min(field.news.length, NEWS_KEPT);
}

async function act(field: Field, news: News[]): Promise<void> {
  const { def } = field.match, called = (side: Side) => def.sides[side].name;
  for (const one of news) {
    field.dirty = true;
    switch (one.kind) {
      case "started":
        for (const gate of field.gates) lowerSolid(gate.id);
        field.gates = [];
        say(field, "The battle has begun!", null);
        // (they may have changed their specialization behind the gates)
        for (const { name } of field.seats.values()) await learnClass(field, name);
        field.dirty = true;
        break;
      case "contested":
        postGuards(field, one.place);
        say(field, one.place.kind === "tower" ? `${called(one.side)} set fire to ${one.place.name}` : `${called(one.side)} assaulted ${one.place.name}`, one.side);
        break;
      case "defended":
      case "taken":
        postGuards(field, one.place);
        say(field, `${called(one.side)} ${one.kind === "taken" ? "captured" : "defended"} ${one.place.name}`, one.side);
        break;
      case "destroyed":
        postGuards(field, one.place);
        creatures.dismissCreatures(field.marshals.get(one.place.id) ?? []);
        say(field, `${called(one.side)} destroyed ${one.place.name}`, one.side);
        break;
      case "slain":
        say(field, `${creatures.getTemplate(one.place.creature ?? 0)?.name ?? one.place.name} has been slain`, one.side === 0 ? 1 : 0);
        break;
      case "low":
        say(field, `${called(one.side)}: ${one.left} reinforcements left`, one.side);
        break;
      case "rise":
        await rise(field);
        break;
      case "idle": {
        const p = playerCache.getByUsername(one.name);
        if (p && fieldOf(p) === field) {
          sendPacket(p.wt, packetManager.notify({ message: "You were taken out of the battle for standing idle." }));
          await quitBattle(p);
        }
        break;
      }
      case "over":
        await over(field, one.winner);
        break;
      case "close":
        await closeField(field);
        break;
    }
  }
}

async function over(field: Field, winner: Side | null): Promise<void> {
  const { match } = field, now = Date.now();
  callTruce(match.id);
  for (const gate of field.gates) lowerSolid(gate.id);
  field.gates = [];
  say(field, winner === null ? "The battle ends in a draw" : `${match.def.sides[winner].name} won the battle!`, winner);
  for (const p of playersOn(field)) {
    if (p.casting) await interruptPlayerCast(p);
    if (p.isDead || p.isGhost) await reviveWhole(p).catch((error) => log.error(`${p.username} could not be revived after a battle: ${error}`));
  }
  const paid = await Promise.all([...match.fighters.values()].filter((one) => !one.left).map(async (one) => {
    const role = (await rolesOf([one.name]))[one.name]?.role;
    const pay = await payOut(match, one, { className: field.classes.get(lower(one.name))?.className ?? "", role: battleRole(role) }, now).catch((error) => {
      log.error(`${one.name} could not be given what battle ${match.id} earned: ${error}`);
      return null;
    });
    return { name: one.name, pay, side: one.side };
  }));
  const score = packetManager.battleScore(scoreOf(field)), known = itemsByName(((await assetCache.get("items")) as any[]) ?? []);
  const shown = (pay: Pay | null): BattleResult["pay"] => pay && { ...pay, items: pay.items.map((item) => ({ ...item, info: known.has(lower(item.name)) ? linkOf(known.get(lower(item.name)), getIconUrl) : null })) };
  for (const { name, pay, side } of paid) {
    await deliverToPlayer(name, [...score, ...packetManager.battleResult({ winner, won: winner === side, foughtMs: match.startedAt ? now - match.startedAt : 0, pay: shown(pay) })]);
    const p = pay && (pay.coins > 0 || pay.items.length) ? playerCache.getByUsername(name) : null;
    if (p) await sendBelongingsOf(p).catch((error) => log.error(`${name} could not be shown what a battle gave them: ${error}`));
  }
}

/** Ends a battle nobody came to. */
export async function closeBattle(id: string): Promise<void> {
  const field = fields.get(id);
  if (field) await closeField(field);
}

async function closeField(field: Field): Promise<void> {
  if (field.closing) return;
  field.closing = true;
  const { id } = field.match;
  for (const p of playersOn(field)) await (field.spectators.has(lower(p.username)) ? sendWatcherOut(p) : quitBattle(p, false)).catch((error) => log.error(`${p.username} could not be sent out of battle ${id}: ${error}`));
  for (const gate of field.gates) lowerSolid(gate.id);
  skeletons.clearMap(field.key);
  fields.delete(id);
  for (const name of field.spectators) setWatching(name, null);
  forgetMatch(id);
  await onSeats?.ended(id);
  await closeCopyHere(field.key);
}

// ------------------------------------------------------------------ shown

function viewOf(field: Field, side: Side, now: number): BattleView {
  const { match, match: { def } } = field;
  return {
    id: match.id, name: def.name, map: bareName(def.map), phase: match.phase, side, leftMs: Math.max(0, match.until - now), riseMs: match.phase === "fighting" ? Math.max(0, match.riseAt - now) : null,
    sides: def.sides.map((one, at) => ({ name: one.name, color: one.color, left: match.reinforcements[at as Side], full: def.rules.reinforcements, players: countOf(match, at as Side) })),
    places: def.places.map((place) => {
      const state = stateOf(match, place.id), holder = state.contestedBy ?? state.owner;
      const lit = (place.kind === "graveyard" || place.kind === "supply" || place.kind === "tower") && !state.destroyed;
      return {
        id: place.id, name: place.name, kind: place.kind, x: place.x, y: place.y, owner: state.owner, contestedBy: state.contestedBy,
        leftMs: state.contestedBy === null ? 0 : Math.max(0, state.until - now), destroyed: state.destroyed,
        particle: !lit ? null : holder === null ? def.neutralParticle : def.sides[holder].particle,
      };
    }),
    gates: field.gates, reach: setting("battleFlagRange"),
  };
}

function scoreOf(field: Field): ScoreRow[] {
  return [...field.match.fighters.values()].map((one) => ({
    name: one.name, side: one.side, className: field.classes.get(lower(one.name))?.className ?? "", spec: field.classes.get(lower(one.name))?.spec ?? "", kills: one.kills, deaths: one.deaths, assists: one.assists,
    damage: Math.round(one.damage), healing: Math.round(one.healing), flags: one.flags, here: one.since > 0,
  }));
}

function show(field: Field, now: number): void {
  const packets = ([0, 1] as const).map((side) => packetManager.battleState(viewOf(field, side, now)));
  const watched = field.spectators.size ? packetManager.battleState({ ...viewOf(field, 0, now), spectating: true }) : null;
  for (const p of playersOn(field)) {
    const one = seatOf(field, p.username), sees = one ? packets[one.side] : field.spectators.has(lower(p.username)) ? watched : null;
    if (!sees) continue;
    const first = !field.told.has(p.wt);
    if (first) sendPacket(p.wt, packetManager.spellParticles(field.particles));
    sendPacket(p.wt, sees);
    if (!first) continue;
    field.told.add(p.wt);
    sendPacket(p.wt, packetManager.battleDetails(field.details));
  }
}

/** A player opens the table of the battle, or closes it. */
export function watchScore(p: any, on: boolean): void {
  const field = fieldOf(p) ?? watchedBy(p);
  if (!field) return;
  if (!on) return void field.watching.delete(lower(p.username));
  field.watching.add(lower(p.username));
  sendPacket(p.wt, packetManager.battleScore(scoreOf(field)));
}

/** Everyone of a side sees on their maps where the others of it are: an admin in stealth only they themselves and other admins. */
function showMates(field: Field): void {
  const here = playersOn(field), sides: any[][] = [[], []], hidden = new Set(here.filter((p) => p.isStealth).map((p) => p.username));
  for (const p of here) {
    const one = seatOf(field, p.username), at = p.location.position;
    if (one) sides[one.side]!.push({ n: p.username, x: Math.round(at.x), y: Math.round(at.y), d: p.isDead || p.isGhost ? 1 : 0 });
  }
  const all = sides.map((mates) => packetManager.battleMates(mates)), open = hidden.size ? sides.map((mates) => packetManager.battleMates(mates.filter((m) => !hidden.has(m.n)))) : all;
  for (const p of here) {
    const one = seatOf(field, p.username);
    if (one) sendPacket(p.wt, (p.isAdmin || p.isStealth ? all : open)[one.side]!);
  }
  if (!field.spectators.size) return;
  // Whoever watches sees both sides, and which is which.
  const everyone = packetManager.battleMates(sides.flatMap((mates, s) => mates.map((mate) => ({ ...mate, s }))));
  for (const p of here) if (field.spectators.has(lower(p.username)) && !seatOf(field, p.username)) sendPacket(p.wt, everyone);
}

const part = (left: unknown, most: unknown): number => Math.max(0, Math.min(100, Math.round((Number(left) || 0) / Math.max(1, Number(most) || 1) * 100)));

/** The spectators of a battle who are online here, but not on its map any more. */
export const strayed = (id: string): string[] => { const field = fields.get(id); return field ? [...field.spectators].filter((name) => { const p = playerCache.getByUsername(name) as any; return p?.wt && bareName(String(p.location?.map ?? "")) !== field.key; }) : []; };
/** The battles fought on this node. */
export const battlesHere = (): string[] => [...fields.keys()];
/** Everything of a battle, for staff who watch it; null for one that is not fought on this node. */
export function watchedBattle(id: string): WatchedBattle | null {
  const field = fields.get(id);
  if (!field) return null;
  return {
    battle: viewOf(field, 0, Date.now()), map: field.details.map, score: scoreOf(field), news: field.news,
    players: playersOn(field).flatMap((p) => {
      const one = seatOf(field, p.username), at = p.location.position, dead = !!(p.isDead || p.isGhost);
      return one ? [{ name: one.name, side: one.side, x: Math.round(at.x), y: Math.round(at.y), health: dead ? 0 : part(p.stats?.health, p.stats?.total_max_health), dead }] : [];
    }),
    leaders: [...field.leaders].flatMap(([creature, place]) => {
      const one = creatures.getCreature(creature);
      return one && one.health > 0 ? [{ place, name: creatures.getTemplate(one.templateId)?.name ?? "", x: Math.round(one.x), y: Math.round(one.y), health: part(one.health, one.maxHealth) }] : [];
    }),
  };
}

// ------------------------------------------------------------------- tick

/** Who is here, who is back and who is gone, and who has moved since. */
async function attend(field: Field, now: number): Promise<void> {
  const here = new Map(playersOn(field).map((p) => [lower(p.username), p]));
  const { rules } = field.match.def;
  for (const [name, one] of [...field.seats]) {
    const p = here.get(name), fighter = fighterOf(field.match, name);
    if (p) {
      if (!fighter?.since) {
        enter(field.match, one.name, one.side, now);
        setSide(one.name, field.match.id, one.side);
        field.dirty = true;
      }
      one.away = 0;
      const at = `${p.location.position?.x},${p.location.position?.y}`;
      if (at !== one.at) Object.assign(one, { at, warned: false }), enter(field.match, one.name, one.side, now);
      const still = now - (fighterOf(field.match, name)?.active ?? now);
      if (field.match.phase === "fighting" && rules.idleSeconds > 0 && !one.warned && still >= rules.idleSeconds * 1000 - WARN_IDLE_MS) {
        one.warned = true;
        sendPacket(p.wt, packetManager.notify({ message: "You will be taken out of the battle for standing idle." }));
      }
      continue;
    }
    if (fighter?.since) {
      leave(field.match, one.name, false, now);
      one.away = now;
      field.dirty = true;
    }
    const online = playerCache.getByUsername(one.name) as any;
    // Out of the map on their own account, or not back in time; one who never came is not a deserter.
    const gone = fighter ? !!online?.wt && one.away > 0 && now - one.away > 5000 || now - one.away > rules.awaySeconds * 1000 : now - one.since > ARRIVE_MS;
    if (gone) {
      await stand(field, one.name, !!fighter);
      if (online?.wt) sendPacket(online.wt, packetManager.battleState(null));
    }
  }
}

async function tickField(field: Field): Promise<void> {
  const now = Date.now();
  if (field.match.phase !== "over") await attend(field, now);
  // (one who watches is hidden, whatever happened to them)
  for (const p of field.spectators.size ? playersOn(field) : []) if (field.spectators.has(lower(p.username))) {
    if (!field.told.has(p.wt)) field.dirty = true;
    if (p.isStealth) continue;
    p.isStealth = true;
    await showStealth(p);
  }
  await act(field, tick(field.match, now));
  if (!fields.has(field.match.id)) return;
  field.ticks++;
  const shown = field.dirty;
  if (field.dirty || field.ticks % 15 === 0) {
    field.dirty = false;
    show(field, now);
  }
  if (shown || field.ticks % 2 === 0) showMates(field);
  if (field.ticks % 3 === 0 && field.watching.size && field.match.phase !== "over") {
    const packet = packetManager.battleScore(scoreOf(field));
    for (const p of playersOn(field)) if (field.watching.has(lower(p.username))) sendPacket(p.wt, packet);
  }
}

/** How long a player was in a battle, for tests and logs. */
export const timeOf = (id: string, name: string): number => { const match = battleHere(id), one = match && fighterOf(match, name); return one ? timeIn(one, Date.now()) : 0; };

const both = (one: any, other: any): Match | null => {
  if (fields.size === 0) return null;
  const id = matchIdOf(one?.username);
  return id && id === matchIdOf(other?.username) ? battleHere(id) : null;
};

/** Starts the battles' part of the server's tick, and what they hear of fights. */
export function startBattlefields(): void {
  const running = new Set<string>();
  listener.on(Events.SERVER_TICK, () => {
    for (const field of [...fields.values()]) {
      const { id } = field.match;
      if (running.has(id)) continue;
      running.add(id);
      tickField(field).catch((error) => log.error(`The tick of battle ${id} failed: ${error}`)).finally(() => running.delete(id));
    }
  });
  listener.on(Events.PLAYER_DAMAGED, ({ attacker, target, damage }: any) => {
    const match = damage > 0 ? both(attacker, target) : null;
    if (match) hit(match, attacker.username, target.username, Number(damage) || 0, Date.now());
  });
  listener.on(Events.PLAYER_HEALED, ({ caster, target, amount, restored }: any) => {
    const match = both(caster, target);
    // (healing someone who is at full health is no part of the score)
    if (match) healed(match, caster.username, Number(restored ?? amount) || 0);
  });
  // Whoever casts is not idle.
  listener.on(Events.SPELL_CAST, ({ player }: any) => {
    const field = fields.size ? fieldOf(player) : null, one = field && fighterOf(field.match, player.username);
    if (one) one.active = Date.now();
  });
  listener.on(Events.PLAYER_DEATH, ({ player, killer }: any) => {
    const field = fields.size ? fieldOf(player) : null;
    if (field) void act(field, died(field.match, player.username, killer?.username ?? null, Date.now()));
  });
  listener.on(Events.CREATURE_KILLED, ({ creature }: any) => {
    if (creature?.side === undefined) return;
    const field = [...fields.values()].find((one) => one.leaders.has(creature.id));
    if (field) void act(field, slain(field.match, field.leaders.get(creature.id)!, Date.now()));
  });
}
