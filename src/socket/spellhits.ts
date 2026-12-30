import assetCache from "../services/assetCache";
import { byName } from "../modules/lookup";
import layerManager from "../services/layermanager";
import playerCache from "../services/playermanager";
import { listener } from "../modules/event_bus";
import log from "../modules/logger";
import { getIconUrl } from "../modules/spriteSheetManager";
import * as creatures from "../systems/creatures";
import { dotLeft as creatureDotLeft } from "../systems/creatures/auras";
import { spellMissChance } from "../systems/creatures/combat";
import type { CreatureInstance } from "../systems/creatures/types";
import { isHeld } from "../systems/cutsceneheld";
import { areDueling, duelShields } from "../systems/duels";
import { creatureKey, helpInNeed, hurtPlayer, landBy, openDoors } from "../systems/aftermath";
import { addEcho, copyDot, dotLeft, dotsBy, dropDot, holdDots } from "../systems/dots";
import "./losetarget";
import { Events, setPlayerCombat } from "../systems/events";
import { areaOf, closedIn, findZoneById, getZonesOnMap, inZone, removeZone, setPassHandler, setSeekHandler, setTrapHandler, spanOf, spawnZone, type GroundAoeZone } from "../systems/groundaoe";
import { healPlayer, misses, refuses, restoredOf, takeHit, type HitFrom } from "../systems/hits";
import { anySpell, heldSpell, isNobodys } from "../systems/helperspells";
import { cleanse, cleanseFirst, giveModifier, giveReadied, type TakenOff } from "../systems/modifiereffects";
import { addCarried, addReadied, armorOf, carriedBy, endModifier, modifierFlag, type Carried, type ModifierInstance } from "../systems/modifiers";
import player from "../systems/player";
import { areaSpellHarms, PVP_BODY, pvpEnabled, type PvpAllowed } from "../systems/pvpzone";
import { gainResource } from "../systems/resources";
import { applyBarrier, cancelEffect, dropDebuff, getVanishedEffectId, applySpellEffects, broadcastEffectsUpdate, setOnBarrierBroken } from "../systems/spelleffects";
import { tieCreature } from "../systems/spellextras";
import { rollHeal } from "../systems/spellmath";
import { particleNames } from "../systems/spellparticles";
import { againstPlayers, atTheMoment, carried, chainLoss, critChance, critChanceOn, critStats, crowdFactor, effectOf, effectsOf, endedStates, fitted, forCaster, harms, healthCost, isWhen, letGo, NO_STATE, passivesOf, passiveSum, plainCast, rangeOf, reaches, shareOf, stateFactor, timesCast, worthOf, type SpellCast, type TargetState } from "../systems/spellpower";
import { firstRank } from "../systems/spellranks";
import subclasses from "../systems/subclasses";
import { asCastBy, cooldownNow, talentRules } from "../systems/talents";
import { stateOfCreature, stateOfPlayer } from "../systems/targetstate";
import { takeSure, tiesOn, type Tie } from "../systems/ties";
import { burst, command, dismiss, leapTo, noteTarget, promote, raise, ride, roomFor, setMinionRange, setMinionStrike, setOnMinionEnd, smallOnes, standing, traitsOf } from "../systems/creatures/minions";
import { broadcastStatsUpdateToAOI, broadcastToAOIBestEffort, getPlayersNearPoint } from "./aoi";
import { goTo, stepAway, stepBehind, stepBeside, stepForward, stepSwap, throwTo, wayOf } from "./displace";
import { takeFrom } from "./collects";
import { followed, rememberIcon } from "./spellthen";
import { countUse, endsEarly, markWayBack, openFor, readyAgain, sooner, tellLeft } from "./wayback";
import { packetManager } from "./packet_manager";
import { inParty } from "./partystate";
import { handlePlayerDeath, playersAndMirrorsNear, routeSplashToMirror } from "./receiver";

// What a player's spell does to one target, creature or player, and to those it reaches from there.

/** Someone a spell can hit. */
export type Foe = { creature: CreatureInstance; player?: undefined } | { player: any; creature?: undefined };

/** How a hit or a heal went. `plain`: what it was worth before what its own target is in, for what others get of it. `spell`: as it fitted its target. */
export interface Blow {
  dealt: number; plain: number; isCrit: boolean; spell?: SpellData; state?: TargetState;
  /** The caster's damage over time that was on the target, when the spell spreads it: it may have ended it. */
  dots?: readonly any[];
}

export interface BlowRules {
  /** What it is worth, instead of a roll of its own. */
  plain?: number;
  /** The share of it this target gets. */
  share?: number;
  /** It is the spell's own target: it can be a critical hit, and sets off what the spell sets off. */
  main?: boolean;
  /** Cannot be resisted: the cast has landed already. */
  sure?: boolean;
  /** Only the damage. */
  bare?: boolean;
  /** It is the only one the spell hits. */
  alone?: boolean;
  /** What the threat of its damage is multiplied by. */
  threat?: number;
  /** It answers a blow, or goes on by itself: nothing answers it. */
  quiet?: boolean;
  /** It is a part of another spell's cast: what follows a hit of that one does not follow this. */
  also?: boolean;
}

/** How a caster's blow is told to who takes it. */
export const blowFrom = (caster: any, quiet = false, crit = false): HitFrom => ({ ...(crit ? { crit } : {}), id: String(caster.id), at: caster.location?.position ?? null, ...(quiet ? { periodic: true } : {}) });

const STRIKE_GAP_MS = 120;
/** How far a caster can be from the target of a spell that strikes later to appear behind it. */
const LATER_REACH_PX = 1200;
const BOLT_SECONDS = 0.15;

const damageOf = (spell: SpellData): number => Number(spell?.damage) || 0;
const foeId = (f: Foe): string => (f.creature ? creatureKey(f.creature.id) : String(f.player.id));
const foeAt = (f: Foe): { x: number; y: number } => (f.creature ? f.creature : f.player.location.position);
const foeStands = (f: Foe): boolean =>
  f.creature ? f.creature.state !== "dead" && f.creature.state !== "evading" : !f.player.isDead && !f.player.isGhost && !!f.player.stats && (f.player.remote || f.player.stats.health > 0);

/** The health one has left, in percent. */
export const foeHealth = (f: Foe): number =>
  f.creature ? (100 * f.creature.health) / Math.max(1, f.creature.maxHealth) : (100 * (Number(f.player.stats?.health) || 0)) / Math.max(1, Number(f.player.stats?.total_max_health) || 1);

/** The damage of a cast before anything about its target: the spell's own, more with each level, and the caster's Damage. */
export function rollDamage(caster: any, spell: SpellData, rng: () => number = Math.random): number {
  if (spell.exact) return damageOf(spell);
  const steps = (Number(caster?.stats?.level) || 1) - 1;
  return Math.floor(rng() * (steps * 3 + 1)) + damageOf(spell) + steps * 2 + (Number(caster?.stats?.stat_damage) || 0);
}

const stateOf = (foe: Foe, casterId: string): TargetState => (foe.creature ? stateOfCreature(foe.creature, casterId) : stateOfPlayer(foe.player, casterId));

/** What a player carries is used up: it goes, and all it hangs on when nothing else is left. */
function usedUp(who: any, on: ModifierInstance, carried: Carried): void {
  on.carried = (on.carried ?? []).filter((c) => c !== carried);
  if (!on.carried.length && !on.changes.length && !on.guard && !on.ready?.length) endModifier(who, on.id);
  broadcastEffectsUpdate(who);
}

/** The shares of other spells the caster knows that the spell gives its target too. */
async function alsoCast(caster: any, spell: SpellData): Promise<SpellCast["also"]> {
  // (what runs on the caster joins its spell to every cast of another)
  const joining = carriedBy(caster, "joins").filter(({ carried: c }) => String(c.more.spell).toLowerCase() === spell.name.toLowerCase());
  for (const { on, carried: c } of joining) if (c.more.left > 0 && --c.more.left === 0) usedUp(caster, on, c);
  const joined = joining.map(({ carried: c }) => ({ cast: c.more.cast, value: c.value, radius: c.more.radius }) as SpellEffect);
  const wanted = [...effectsOf(spell, "also_cast"), ...joined];
  if (!wanted.length) return undefined;
  const out: NonNullable<SpellCast["also"]> = [];
  for (const effect of wanted) {
    const other = await heldSpell(caster, effect.cast);
    if (!other) continue;
    const given = shareOf(caster, spell, asCastBy(caster, other.name, other), (Number(effect.value) || 0) / 100);
    const marked = { ...(Number(effect.stacks) > 0 ? { stacks: Number(effect.stacks) } : {}), ...(Number(effect.sealed) > 0 ? { sealed: Number(effect.sealed) } : {}) };
    if (Object.keys(marked).length) given.spell = { ...given.spell, effects: given.spell.effects!.map((e) => (e.type === "damage_over_time" || e.type === "heal_over_time" ? { ...e, ...marked } : e)) };
    out.push({ cast: given, when: effect.when, threshold: effect.threshold, of: effect.of, near: effect.near, radius: Number(effect.radius) || 0, count: Number(effect.count) || 0, skip: !!effect.skip });
  }
  return out;
}

/**
 * A spell let go, once its cast and cost are done: the resource is used and filled, what is for the caster is given to
 * them, and a step is made. Everything the spell does after goes by what this answers. `main`: who it is cast on.
 */
export async function releaseCast(caster: any, spell: SpellData, main?: Foe, aim?: { x: number; y: number }): Promise<SpellCast> {
  const targetId = main && foeId(main);
  const bursts = effectOf(spell, "burst_minion"), several = Math.floor(Number(bursts?.count) || 1);
  let used = bursts ? burst(caster) : null;
  if (used && several > 1) used = await runsTo(caster, used);
  const dead = effectOf(spell, "corpse");
  const at = main ? stateOf(main, String(caster.id)) : NO_STATE;
  const paced = cooldownNow(caster, spell.name) !== 1;
  let cast = letGo(caster, spell, targetId, undefined, at);
  if (dead && Number(dead.value) > 0 && corpseNear(caster, aim ?? caster.location.position, Number(dead.radius) || 0)) cast = timesCast(cast, 1 + Number(dead.value) / 100);
  if (used) cast = { ...cast, at: used };
  const costs = healthCost(caster, spell);
  if (costs > 0) caster.stats.health = Math.max(1, Math.round(caster.stats.health - costs));
  const paid = effectOf(spell, "health_damage");
  if (paid) cast = { ...cast, spell: { ...cast.spell, damage: Math.round((costs * (Number(paid.value) || 0)) / 100), exact: true } };
  const now = fitted(spell, at);
  for (const effect of effectsOf(now, "modifier")) if (forCaster(now, effect)) await giveModifier(caster, spell, effect);
  for (const effect of effectsOf(now, "ready_spell")) await giveReadied(caster, spell, effect, targetId);
  for (const effect of effectsOf(now, "sooner")) await sooner(caster, String(effect.cast), Number(effect.value) || 0);
  for (const effect of effectsOf(now, "cleanse")) if (effect.who === "caster") cleanse(caster, Number(effect.count) || 1, Date.now(), String(effect.only ?? ""));
  landToo(caster, now, targetId);
  if (paced) void tellLeft(caster, spell.name);
  const step = effectOf(now, "step");
  const from = step && caster.location?.position ? { x: Number(caster.location.position.x), y: Number(caster.location.position.y) } : null;
  if (step?.to === "swap") {
    if (main && main.player !== caster && !(await stepSwap(caster, main))) tell(caster, "Your target cannot be moved there.");
  } else if (step?.to === "target" || step?.to === "behind") {
    const px = Number(step.value) || 0;
    if (main && main.player !== caster) await (step.to === "behind" ? stepBehind(caster, { ...foeAt(main), direction: main.creature ? main.creature.dir : main.player.location.position.direction }, px) : stepBeside(caster, foeAt(main), px));
  } else if (step?.to === "backward") await stepAway(caster, Number(step.value) || 0);
  else if (step) await stepForward(caster, Number(step.value) || 0);
  for (const effect of effectsOf(now, "minion")) await raise(caster, spell, effect);
  for (const effect of effectsOf(now, "minions_leap")) if (main) {
    const slower = Math.min(MOST_HELD, leapTo(caster, targetId!) * (Number(effect.value) || 0));
    command(caster, targetId!, 0, 0);
    if (slower > 0) cast = { ...cast, spell: { ...cast.spell, effects: [...(cast.spell.effects ?? []), { type: "slow", value: slower, duration: Number(effect.duration) || 0 } as SpellEffect] } };
  }
  for (const effect of effectsOf(now, "promotes")) promote(caster, effect);
  for (const effect of effectsOf(now, "rides")) ride(caster, String(effect.cast), spell.name, Number(effect.duration) || 0);
  for (const effect of effectsOf(now, "command_minions")) if (main) command(caster, targetId!, Number(effect.value) || 0, Number(effect.duration) || 0);
  const back = effectOf(now, "way_back");
  if (back) await markWayBack(caster, spell, Number(back.duration) || 0, Math.max(1, Number(back.count) || 1));
  const also = await alsoCast(caster, spell);
  const hurl = effectOf(now, "hurls");
  gatherMore(caster, spell, targetId);
  await startCarrying(caster, spell);
  const uses = talentRules(caster).filter((r) => r.type === "spell_charges" && String(r.spell).toLowerCase() === spell.name.toLowerCase()).reduce((sum, r) => sum + (Number(r.value) || 0), 0);
  if (uses > 0) await countUse(caster, spell, uses);
  rememberIcon(spell);
  if (several > 1) burstRest(caster, cast, several - 1);
  followed(caster, spell.name, "cast", at, cast.gave, { target: targetId, used: cast.spent, ...(used ? { at: used } : {}) });
  answerCast(String(caster.id), caster.location, layerManager.getPlayerLayer(caster.id), { player: caster });
  if (from && step?.passes) {
    const { x, y } = caster.location.position;
    cast = { ...cast, at: from, ...(Math.hypot(x - from.x, y - from.y) > 1 ? { toward: { x: Number(x), y: Number(y) } } : {}) };
  }
  if (from && effectOf(now, "trail")) cast = { ...cast, path: { from, to: { x: Number(caster.location.position.x), y: Number(caster.location.position.y) } } };
  const out = { ...cast, gave: new Map(), ...(also?.length ? { also } : {}) };
  if (hurl && aim) await hurlAt(caster, out, Number(hurl.radius) || 0, aim);
  return out;
}

/** Who a caster hit last with a spell of their own, as ties.ts names them: goes with the player object. */
const lastHit = new WeakMap<object, string>();

/** The enemy the caster fights, or the nearest one, is thrown to a spot. One the spell does not reach there is hit where it stands. */
async function hurlAt(caster: any, cast: SpellCast, reach: number, aim: { x: number; y: number }): Promise<void> {
  const near = await enemiesNear(caster, caster.location.position, reach, "");
  const foe = near.find((f) => foeId(f) === lastHit.get(caster)) ?? near[0];
  if (!foe) return;
  await throwTo(foe, aim);
  const at = foeAt(foe);
  if (Math.hypot(at.x - aim.x, at.y - aim.y) <= (Number(cast.spell.aoe_radius) || 0)) return;
  const remote: Promise<boolean>[] = [];
  await hitFoe(caster, cast, foe, remote, { main: true });
  if (remote.length) await Promise.allSettled(remote);
}

const tell = (who: any, message: string): void => {
  if (who?.wt?.readyState === 1) for (const packet of packetManager.notify({ message })) who.wt.send(packet);
};

const wordsOf = (spell: unknown): string => String(spell ?? "").split("_").map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ");

/** What a spell puts on its caster that works with their next casts: one that joins another, and strikes that gather. */
async function startCarrying(caster: any, spell: SpellData): Promise<void> {
  if (effectOf(spell, "ends_again")) await openFor(caster, spell.name, Math.max(0, ...effectsOf(spell, "modifier").map((e) => Number(e.duration) || 0)));
  const look = { icon: getIconUrl(spell.icon ?? null), particles: null };
  for (const e of effectsOf(spell, "only_casts")) {
    addCarried(caster, spell.name, { type: "only_casts", value: 0, casterId: String(caster.id), seconds: Number(e.duration) || 0, text: `You can only cast ${wordsOf(e.spell)}`, more: { spell: String(e.spell ?? "") } }, look);
    broadcastEffectsUpdate(caster);
  }
  for (const e of [...effectsOf(spell, "joins"), ...effectsOf(spell, "gather")]) {
    const seconds = Number(e.duration) || 0, gathers = e.type === "gather";
    addCarried(caster, spell.name, {
      type: e.type, value: gathers ? 0 : Number(e.value) || 0, casterId: String(caster.id), seconds,
      text: gathers ? `Each ${wordsOf(e.spell)} adds a strike` : `${wordsOf(e.spell)} also applies ${wordsOf(e.cast)}`,
      more: { spell: String(e.spell ?? ""), cast: String(e.cast ?? ""), radius: Number(e.radius) || 0, most: Number(e.most) || 1, share: Number(e.value) || 0, target: null, left: Number(e.count) || 0 },
    }, look);
    broadcastEffectsUpdate(caster);
    if (gathers && endsEarly(caster, spell)) await openFor(caster, spell.name, seconds);
  }
}

/** A cast adds to the strikes its caster gathers with it. */
function gatherMore(caster: any, spell: SpellData, targetId: string | undefined): void {
  for (const { carried: c } of carriedBy(caster, "gather")) {
    if (String(c.more.spell).toLowerCase() !== spell.name.toLowerCase()) continue;
    if (targetId) c.more.target = targetId;
    c.value = Math.min(c.more.most, c.value + 1);
    c.text = `${c.value} of ${c.more.most} strikes gathered`;
    broadcastEffectsUpdate(caster);
  }
}

/** Those who cast in an area that waits for it get what it does, once each. `at`: where they stand. */
export function answerCast(who: string, at: any, layerId: string | null, foe: Foe): void {
  const spot = foe.creature ?? at?.position;
  if (!spot) return;
  for (const zone of getZonesOnMap(String(at?.map ?? ""))) {
    if (!zone.waits || zone.casterId === who || zone.expiresAt <= Date.now() || zone.met?.has(who) || (layerId !== null && zone.layerId !== layerId) || !inZone(zone, spot)) continue;
    const caster = playerCache.get(zone.casterId);
    if (!caster) continue;
    (zone.met ??= new Set()).add(who);
    const land = async () => {
      if (foe.player && !(await playersReached(caster, spot.x, spot.y, 1, false)).includes(foe.player)) return void zone.met!.delete(who);
      await hitFoe(caster, zone.blast as SpellCast, foe, [], { sure: true, quiet: true });
    };
    land().catch((error) => log.error(`${zone.spellName} could not answer a cast: ${error}`));
  }
}
creatures.setOnCreatureCasts((creature) => answerCast(creatureKey(creature.id), { map: creature.map }, creature.layerId, { creature }));

/** Whether an area of an enemy's keeps a player from targeting a spot. */
export async function closedOff(who: any, to: { x: number; y: number }): Promise<boolean> {
  const at = who.location.position;
  const shut: string[] = [];
  if (!closedIn(who.location.map, layerManager.getPlayerLayer(who.id), at, to, (casterId) => { if (casterId !== String(who.id)) shut.push(casterId); return false; }) && !shut.length) return false;
  for (const id of shut) {
    const caster = playerCache.get(id);
    if (caster && (await playersReached(caster, at.x, at.y, 1, false)).includes(who)) return true;
  }
  return false;
}

/** What a spell adds of others, as far as its target is in the state for it. */
const alsoFor = (cast: SpellCast, state: TargetState): SpellCast[] =>
  (cast.also ?? []).filter((a) => !a.skip && (!a.when || isWhen(state, a))).map((a) => a.cast);

/** What a spell lets land besides: of those that are one of several, one. Where the caster stands now is where it comes from. */
function landToo(caster: any, spell: SpellData, target: string | undefined): void {
  const all = effectsOf(spell, "also_lands"), several = all.filter((e) => e.one_of);
  if (!all.length) return;
  const from = spotOf(caster);
  for (const effect of [...all.filter((e) => !e.one_of), ...(several.length ? [several[Math.floor(Math.random() * several.length)]] : [])]) landBy(String(caster.id), effect, (Number(effect.value) || 0) / 100, { target, from });
}

/** What keeps a player from being somewhere else at once, in words, or null. */
export const heldInPlace = (caster: any): string | null => (modifierFlag(caster, "no_dash") ? "You are stuck and cannot dash, leap or teleport." : null);
/** The most a spell slows by what holds on to its target (%). */
const MOST_HELD = 90;
/** How far a minion that is to burst looks for an enemy, and how far apart (ms) several of them burst. */
const RUN_PX = 500, BURST_GAP_MS = 200;

/** Where a minion that runs at the nearest enemy gets to. */
async function runsTo(caster: any, from: { x: number; y: number }): Promise<{ x: number; y: number }> {
  const [foe] = await enemiesNear(caster, from, RUN_PX, "");
  return foe ? { x: foeAt(foe).x, y: foeAt(foe).y } : from;
}

/** More of the caster's minions burst, one after another, each at the enemy nearest to it. */
function burstRest(caster: any, cast: SpellCast, count: number): void {
  smallOnes(String(caster.id)).slice(0, count).forEach((minion, i) => setTimeout(() => quietly(`The burst of ${cast.spell.name}`, (async () => {
    if (caster.isDead || minion.state === "dead") return;
    const at = await runsTo(caster, minion);
    dismiss(minion, Date.now(), "used");
    showAt(caster, cast.spell, at, 0.05);
    await hitArea(caster, cast, at.x, at.y, Number(cast.spell.aoe_radius) || 1);
  })()), (i + 1) * BURST_GAP_MS));
}

/** Another minion of a spell of the caster's, if there is room for one. */
async function callOne(caster: any, name: string, at?: { x: number; y: number }): Promise<void> {
  const spell = await spellOf(caster, name), effect = effectOf(spell, "minion");
  if (!spell || !effect || !roomFor(String(caster.id), spell.name, Math.max(1, Math.floor(Number(effect.most) || 1)))) return;
  await raise(caster, spell, { ...effect, count: 1 }, Date.now(), at);
}

/** For a spell that holds on to its target: takes the caster along. */
export function holdOn(caster: any, spell: SpellData, main: Foe): (() => Promise<unknown>) | undefined {
  return effectOf(spell, "holds_on") ? async () => { if (foeStands(main)) await stepBeside(caster, foeAt(main), rangeOf(caster, spell) * 2); } : undefined;
}

/** What a spell needs of the world around its caster, in words, or null when all is there. */
export function worldRefusal(caster: any, spell: SpellData, aim?: { x: number; y: number }): string | null {
  if (effectOf(spell, "burst_minion") && !standing(String(caster.id)).length) return "You have no minion.";
  const held = effectOf(spell, "step") ? heldInPlace(caster) : null;
  if (held) return held;
  if ((effectOf(spell, "minions_leap") || effectOf(spell, "promotes") || effectsOf(spell, "minion").some((e) => Number(e.uses) > 0)) && !smallOnes(String(caster.id)).length) return "You have no minion.";
  const rides = effectOf(spell, "rides");
  if (rides && !standing(String(caster.id)).some((c) => c.minion!.spell.toLowerCase() === String(rides.cast).toLowerCase())) return `You need the minion of ${wordsOf(rides.cast)}.`;
  const dead = effectOf(spell, "corpse");
  if (dead?.required && !corpseNear(caster, aim ?? caster.location.position, Number(dead.radius) || 0, Number(dead.below) || 0)) return "There is no corpse near.";
  if (healthCost(caster, spell) >= Number(caster.stats?.health)) return "You do not have enough health.";
  const hurl = effectOf(spell, "hurls");
  if (hurl) {
    const at = caster.location.position, reach = Number(hurl.radius) || 0;
    const people = getPlayersNearPoint(at.x, at.y, String(caster.location.map).replaceAll(".json", ""), reach, layerManager.getPlayerLayer(String(caster.id))).some((p: any) => p.id !== caster.id && !inParty(caster, p.username) && !p.isDead && !p.isStealth);
    if (!people && !creatures.creaturesInRadius(caster, at.x, at.y, reach).length) return "There is no enemy near you to throw.";
  }
  const needs = effectOf(spell, "tether") ?? effectOf(spell, "blows_up");
  if (needs && !areaOf(caster, String(needs.cast))) return `You have no ${wordsOf(needs.cast)}.`;
  return null;
}

/** What keeps a player to one spell, in words, or null. */
export function onlyCasts(caster: any, first: string): string | null {
  const [only] = carriedBy(caster, "only_casts");
  return only && String(only.carried.more.spell).toLowerCase() !== first.toLowerCase() ? `You can only cast ${wordsOf(only.carried.more.spell)} now.` : null;
}

/** Shows that a spell came to nothing on a player: they refused it, or its caster missed. */
export function cameToNothing(caster: any, target: any): void {
  setPlayerCombat(caster, true);
  setPlayerCombat(target, true);
  broadcastStatsUpdateToAOI(target, caster, packetManager.updateStats({ id: caster.id, target: target.id, stats: target.stats, isCrit: false, damage: 0 }));
}

/** Whether a corpse lies near a spot. `below`: a creature in the fight with less health than this percent does as well. */
function corpseNear(caster: any, at: { x: number; y: number }, radius: number, below = 0): boolean {
  const layer = layerManager.getPlayerLayer(caster.id);
  const near = creatures.registry.queryRadius(String(caster.location.map).replaceAll(".json", ""), at.x, at.y, radius).filter((c) => !c.owner && (c.layerId === null || c.layerId === layer));
  if (near.some((c) => c.state === "dead" || (below > 0 && (c.state === "combat" || c.state === "fleeing") && (100 * c.health) / Math.max(1, c.maxHealth) < below))) return true;
  return playersAndMirrorsNear(at.x, at.y, caster.location.map, radius, layer).some((p: any) => p.isDead && !p.isStealth && p.id !== caster.id);
}

/** A share of a heal comes again over some seconds, for who is made for it. */
export function echoHeal(caster: any, target: any, healed: number): void {
  if (!(healed > 0) || target?.remote || target?.isDead) return;
  for (const rule of passivesOf(caster, "heal_echo")) addEcho(target, caster, subclasses.held(caster)?.passive_name || "heal_echo", (healed * (Number(rule.value) || 0)) / 100, Number(rule.duration) || 0);
}

/** What is healed beyond full health becomes a shield, where the spell says so. */
export async function overheal(caster: any, target: any, spell: SpellData, over: number): Promise<void> {
  const effect = effectOf(spell, "overheal");
  if (!effect || !(over > 0) || !target?.stats || target.remote) return;
  const more = 1 + (Number(effect.more) || 0) / 100;
  const most = Math.floor(((Number(target.stats.total_max_health) || 0) * (Number(effect.value) || 0) * more) / 100);
  const held = (target.barriers ?? []).find((b: any) => b.id === spell.name)?.amount ?? 0;
  const amount = Math.min(most, held + Math.round(over * more));
  if (amount > 0) await applyBarrier(target, spell, amount, Number(effect.duration) || 0, showStats(caster), broadcastEffectsUpdate, caster);
}

const showStats = (caster: any) => (p: any) =>
  broadcastStatsUpdateToAOI(p, caster, packetManager.updateStats({ id: p.id, target: p.id, stats: p.stats }));

// A shield that damage used up: the next cast of who had it is faster, or the enemies near them are slowed.
setOnBarrierBroken(async (player, { spell, breaks }) => {
  if (player.isDead || player.isGhost) return;
  const made = byName((await assetCache.get("spells")) as SpellData[] | null, spell);
  await runBreaks(player, spell, made, breaks);
});

/** What a spell does when it is over in its own way: its shield broke, or its caster is back at their mark. */
export async function runBreaks(player: any, spell: string, made: SpellData | undefined, breaks: readonly any[]): Promise<void> {
  for (const effect of breaks) {
    const value = Number(effect.value) || 0, seconds = Number(effect.duration) || 0;
    if (effect.does === "cast_time") {
      addReadied(player, spell, { spell: "", gives: "cast_time", value, radius: 0, alone: 0, targetId: null, left: 1, seconds }, { icon: getIconUrl(made?.icon ?? null), particles: null });
      broadcastEffectsUpdate(player);
    } else if (effect.does === "heal") healPlayer(player, ((Number(player.stats?.total_max_health) || 0) * value) / 100, player, spell);
    else if (effect.does === "slow") {
      const slow = { ...made, id: made?.id ?? null, name: spell, damage: 0, player_strength: 100, effects: [{ type: "slow", value, duration: seconds, added: true }] } as SpellData;
      const at = player.location.position;
      await hitArea(player, plainCast(slow), at.x, at.y, Number(effect.radius) || 0);
    }
  }
}

/** A critical hit fills the resource of who is made for it. */
export function critFills(caster: any): void {
  const more = passiveSum(caster, "crit_resource");
  if (more > 0) gainResource(caster, more);
}

/** Lands a spell on a creature. Null when nothing came of it. */
export function hitCreature(caster: any, cast: SpellCast, creature: CreatureInstance, rules: BlowRules = {}): Blow | null {
  const { combat } = creatures;
  const now = Date.now();
  const casterId = String(caster.id);
  if (creature.state === "dead") return null;
  if (creature.state === "evading") {
    // Immune while evading: this shows "Evading" and does nothing else.
    combat.damageCreature(creature, casterId, 0, now);
    return null;
  }
  if (!rules.quiet) noteTarget(casterId, creatureKey(creature.id), !!rules.main);
  if (rules.main) lastHit.set(caster, creatureKey(creature.id));
  const state = { ...stateOfCreature(creature, casterId, now), alone: rules.alone };
  const spell = fitted(cast.spell, state);
  if (!reaches(spell, state)) return null;
  const text = { creatureId: creature.id, targetId: `creature:${creature.id}`, sourceId: casterId };
  if (!rules.sure && (Math.random() * 100 < spellMissChance(Number(caster.stats?.level) || 1, creature.level) || misses(caster))) {
    // A resisted spell still pulls the creature.
    combat.damageCreature(creature, casterId, 0, now);
    combat.emitCombatText({ ...text, kind: "resist", amount: 0 });
    return null;
  }

  let plain = damageOf(spell) > 0 ? rules.plain ?? rollDamage(caster, spell) * cast.damage : 0;
  const sure = plain > 0 && !rules.quiet && !rules.bare && takeSure(creatureKey(creature.id), casterId, now);
  const isCrit = sure || !!rules.main && plain > 0 && Math.random() * 100 < critChanceOn(caster, spell, state);
  if (isCrit) plain *= 1.5 + (Number(caster.stats?.stat_critical_damage) || 0) / 100;
  if (rules.main) {
    for (const detonate of effectsOf(spell, "detonate")) {
      const dots = detonate.keeps ? creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now) : combat.takeDots(creature, casterId);
      plain += (dots.reduce((sum, d) => sum + creatureDotLeft(d), 0) * (Number(detonate.value) || 0)) / 100;
    }
  }

  let dealt = 0;
  const dots = rules.main && effectOf(spell, "spread_dots") ? creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now) : undefined;
  if (!rules.bare) combat.endStates(creature, casterId, endedStates(spell, state));
  if (plain > 0) {
    const amount = Math.max(1, Math.round(plain * (rules.share ?? 1) * stateFactor(caster, spell, state)));
    const kind = isCrit ? "crit" : "spell";
    // A mirrored creature's text is shown by its owner, which needs the kind (emitCombatText does nothing for a mirror).
    dealt = combat.damageCreature(creature, casterId, amount, now, rules.threat ?? 1, creature.remote ? kind : null);
    combat.emitCombatText({ ...text, kind, amount: dealt });
  } else {
    combat.damageCreature(creature, casterId, 0, now);
  }
  if (!rules.bare) {
    combat.applySpellToCreature(creature, casterId, spell, now);
    tieCreature(caster, creature, spell);
    for (const other of alsoFor(cast, state)) if (harms(other.spell)) dealt += hitCreature(caster, other, creature, { sure: true, also: true })?.dealt ?? 0;
  }
  if (!rules.bare && !rules.quiet && !rules.also) {
    followed(caster, cast.spell.name, "hit", state, cast.gave, { target: creatureKey(creature.id) });
    if (isCrit) followed(caster, cast.spell.name, "crit", state, cast.gave, { target: creatureKey(creature.id) });
  }
  if (dealt > 0 && (creature.state as string) === "dead") {
    if (effectOf(spell, "kill_resets")) void readyAgain(caster, spell.name);
    if (!rules.quiet && !rules.also) followed(caster, cast.spell.name, "kill", state, cast.gave, { target: creatureKey(creature.id) });
  }
  return { dealt, plain, isCrit, spell, state, ...(dots ? { dots } : {}) };
}

/** Ends what a spell uses up on a player: slows, stuns, or the caster's damage over time. */
export function endPlayerStates(target: any, casterId: string, ended: ReturnType<typeof endedStates>): void {
  let changed = false;
  if (ended.slow) changed = dropDebuff.all(target, "slow") || changed;
  if (ended.stun) changed = dropDebuff.all(target, "stun") || changed;
  if (ended.dots) for (const d of dotsBy(target, casterId)) changed = dropDot(target, d.id) || changed;
  if (changed) broadcastEffectsUpdate(target);
}

/** Takes the caster's damage over time off a player, or leaves it there, and answers what it still had to deal. */
export function setOffDots(target: any, casterId: string, keeps = false): number {
  let left = 0;
  if (keeps) return dotsBy(target, casterId).reduce((sum, d) => sum + dotLeft(d), 0);
  for (const d of dotsBy(target, casterId)) {
    left += dotLeft(d);
    dropDot(target, d.id);
  }
  if (left > 0) broadcastEffectsUpdate(target);
  return left;
}

/** Less what a player avoids and what their armor takes. */
export function pastDefenses(target: any, damage: number): number {
  if (!(damage > 0)) return damage;
  if (Math.random() * 100 < (Number(target.stats?.stat_avoidance) || 0)) return 0;
  return Math.floor(damage * (1 - Math.min(armorOf(target), 75) / 100));
}

/**
 * Lands a spell on a player it was not cast on (an area, a jump, a splash). Hits on players of other nodes are added to
 * `remote`, to be waited for together. Null when nothing came of it.
 */
export async function hitPlayer(caster: any, cast: SpellCast, target: any, remote: Promise<boolean>[], rules: BlowRules = {}): Promise<Blow | null> {
  const casterId = String(caster.id);
  const state = { ...stateOfPlayer(target, casterId), alone: rules.alone };
  let spell = fitted(cast.spell, state);
  const base = damageOf(spell);
  const heals = base < 0;
  const helps = !harms(spell);
  if (!reaches(spell, state)) return null;
  if (!helps && !rules.quiet) noteTarget(casterId, String(target.id), !!rules.main);
  if (!helps && !rules.quiet && !rules.bare && !target.remote && ((!rules.sure && misses(caster)) || refuses(target))) {
    cameToNothing(caster, target);
    return null;
  }
  const first = helps && !rules.bare ? cleanseFirst(target, spell) : { spell, times: 1, thrown: [] };
  spell = first.spell;
  throwAll(caster, target, first.thrown);
  const strength = (rules.share ?? 1) * first.times * stateFactor(caster, spell, state, heals);
  let plain = rules.plain ?? (heals ? rollHeal(base, critStats(caster), Number(spell.cast_time) || 0).amount * cast.heal : base > 0 ? rollDamage(caster, spell) * cast.damage : 0);
  const isCrit = !heals && plain > 0 && !rules.quiet && !rules.bare && (takeSure(String(target.id), casterId) || (!!rules.main && Math.random() * 100 < critChanceOn(caster, spell, state)));
  if (isCrit) plain *= 1 + (Number(caster.stats?.stat_critical_damage) || 0) / 100;
  const amount = heals ? -Math.round(plain * strength) : pastDefenses(target, Math.round(plain * strength * againstPlayers(spell)));
  const dodged = !heals && plain > 0 && amount === 0;
  const shows = base !== 0 || plain > 0;

  // A duel keeps out what has no part in it: neither the hit nor what the spell would leave on them lands (duels.ts).
  // Asked before the hit is sent to another node, which does not know of a duel held here.
  if (duelShields(casterId, target.id, !helps)) return null;

  // A player of a neighbouring node: its owner checks no-PvP and immunity, and applies the hit (spec 4).
  if (routeSplashToMirror(remote, caster, target, spell, amount, { skipEffects: dodged || rules.bare, showsDamage: shows, harmful: !helps })) return { dealt: Math.abs(amount), plain, isCrit, spell };
  if (!rules.bare) endPlayerStates(target, casterId, endedStates(spell, state));
  const taken = takeHit(target, amount, blowFrom(caster, rules.quiet, isCrit));
  const full = Math.max(0, target.stats.health - taken.toHealth - target.stats.total_max_health);
  target.stats.health = Math.min(Math.round(target.stats.health - taken.toHealth), target.stats.total_max_health);
  if (heals) await overheal(caster, target, spell, full);
  if (amount < 0) {
    listener.emit(Events.PLAYER_HEALED, { caster, target, amount: -amount, restored: restoredOf(-amount, -amount - full), source: spell.name } as any);
    echoHeal(caster, target, -taken.damage);
  }
  listener.emit(Events.PLAYER_DAMAGED, { attacker: caster, target, damage: taken.damage, isCrit });

  if (target.stats.health <= 0) {
    await handlePlayerDeath(target, caster, { damage: taken.damage, isCrit });
    if (effectOf(spell, "kill_resets")) void readyAgain(caster, spell.name);
    if (!rules.quiet && !rules.also) followed(caster, cast.spell.name, "kill", state, cast.gave, { target: String(target.id) });
  } else {
    if (!dodged && !rules.bare) {
      await applySpellEffects(spell, caster, target,
        (p: any) => broadcastStatsUpdateToAOI(p, caster, packetManager.updateStats({ id: p.id, target: p.id, stats: p.stats })),
        (p: any) => broadcastEffectsUpdate(p));
    }
    if (shows) broadcastStatsUpdateToAOI(target, caster, packetManager.updateStats({ id: caster.id, target: target.id, stats: target.stats, isCrit, damage: taken.damage }));
  }

  setPlayerCombat(caster, true);
  setPlayerCombat(target, true);
  target.last_attack = performance.now();
  if (taken.damage > 0 && target.isVanished) {
    const vanishId = getVanishedEffectId(target);
    if (vanishId) {
      cancelEffect(target, vanishId);
      broadcastEffectsUpdate(target);
    }
  }
  let dealt = Math.abs(taken.damage);
  if (!dodged && !rules.bare) {
    dealt += await alsoHit(caster, cast, target, state, remote);
    if (!rules.quiet && !rules.also && heals) followed(caster, cast.spell.name, "heal", state, cast.gave, { target: String(target.id) });
    if (!rules.quiet && !rules.also && !helps) {
      followed(caster, cast.spell.name, "hit", state, cast.gave, { target: String(target.id) });
      if (isCrit) followed(caster, cast.spell.name, "crit", state, cast.gave, { target: String(target.id) });
    }
  }
  return { dealt, plain, isCrit, spell };
}

/** Lands on a player what the spell adds of others. What it dealt or healed. */
export async function alsoHit(caster: any, cast: SpellCast, target: any, state: TargetState, remote: Promise<boolean>[]): Promise<number> {
  let dealt = 0;
  for (const other of alsoFor(cast, state)) {
    if (harms(other.spell) !== harms(cast.spell) || target.isDead) continue;
    dealt += (await hitPlayer(caster, other, target, remote, { sure: true, also: true }))?.dealt ?? 0;
  }
  return dealt;
}

/** The players an area of the caster's reaches: their party for one that heals, else those it may harm. */
export async function playersReached(caster: any, x: number, y: number, radius: number, helps: boolean): Promise<any[]> {
  const allowed: PvpAllowed = (position) => player.isInPvPZone(caster.location.map, position as PositionData, PVP_BODY);
  const out: any[] = [];
  for (const p of playersAndMirrorsNear(x, y, caster.location.map, radius, layerManager.getPlayerLayer(caster.id))) {
    // An admin in stealth is out of the game for everyone else: no spell touches them. Nor guests, the dead and ghosts.
    if (p.isGuest || p.isGhost || p.isDead || p.isStealth) continue;
    if (!helps && modifierFlag(p, "no_target")) continue;
    // The two of a running duel are enemies, of one party or not, and wherever they stand.
    const duelFoe = areDueling(String(caster.id), String(p.id));
    const mine = p.id === caster.id || (!duelFoe && inParty(caster, p.username));
    if (mine !== helps) continue;
    // A duel keeps out everyone who has no part in it, both ways (duels.ts).
    if (duelShields(caster.id, p.id, !helps)) continue;
    const at = p.location?.position;
    if (!at || Math.hypot(at.x - x, at.y - y) > radius) continue;
    // A player held in a cutscene is out of harm's way, and nobody in a no-PvP zone is harmed, nor anyone while the caster is in one.
    // (the opponent of a running duel is harmed where the duel is, a no-PvP area too)
    if (duelFoe && !helps && !isHeld(p)) {
      out.push(p);
      continue;
    }
    if (!helps && (isHeld(p) || !(await areaSpellHarms(caster.location.position, at, allowed, pvpEnabled(p.username))))) continue;
    out.push(p);
  }
  return out;
}

const hitFoe = (caster: any, cast: SpellCast, foe: Foe, remote: Promise<boolean>[], rules: BlowRules): Blow | null | Promise<Blow | null> =>
  foe.creature ? hitCreature(caster, cast, foe.creature, rules) : hitPlayer(caster, cast, foe.player, remote, rules);

/** Who else a spell can reach near a point, the nearest first. Players only when it was cast on one. `fighting`: only those in a fight already. `helps`: the party. */
async function foesNear(caster: any, main: Foe, at: { x: number; y: number }, radius: number, fighting: boolean, except: ReadonlySet<string>, helps = false): Promise<Foe[]> {
  const near: Foe[] = helps ? [] : creatures.creaturesInRadius(caster, at.x, at.y, radius)
    .filter((c) => !fighting || c.state === "combat" || c.state === "fleeing")
    .map((creature) => ({ creature }));
  if (main.player) for (const p of await playersReached(caster, at.x, at.y, radius, helps)) if (!fighting || p.combat) near.push({ player: p });
  return near
    .filter((f) => !except.has(foeId(f)) && foeStands(f))
    .sort((a, b) => Math.hypot(foeAt(a).x - at.x, foeAt(a).y - at.y) - Math.hypot(foeAt(b).x - at.x, foeAt(b).y - at.y));
}

/** Shows the spell fly from one to another. */
function showBolt(caster: any, from: string, to: string, spell: SpellData): void {
  broadcastToAOIBestEffort(caster, packetManager.projectile({
    id: from, time: BOLT_SECONDS, target_id: to, spell: spell.name, icon: getIconUrl(spell.icon),
    ...(from.startsWith("c:") || to.startsWith("c:") ? { creature: true } : { entity: false }), particles: particleNames(spell.particles),
  }));
}

const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** What adds up with each strike of a spell: its slow. */
async function pileOn(caster: any, cast: SpellCast, foe: Foe): Promise<void> {
  const effects = effectsOf(cast.spell, "slow").filter((e) => Number(e.most) > 0);
  if (!effects.length || !foeStands(foe)) return;
  const spell = { ...cast.spell, effects };
  if (foe.creature) creatures.combat.applySpellToCreature(foe.creature, String(caster.id), spell, Date.now());
  else if (!foe.player.remote) await applySpellEffects(spell, caster, foe.player, showStats(caster), broadcastEffectsUpdate);
}

/** A spell that falls apart into strikes, dealt in turn to its target and those in the fight near it. */
export async function strikeInTurn(caster: any, cast: SpellCast, main: Foe): Promise<void> {
  const strikes = effectOf(cast.spell, "strikes");
  const count = Math.max(1, Math.floor(Number(strikes?.count) || 0) || cast.spent);
  const all = [main, ...(await foesNear(caster, main, foeAt(main), Number(strikes?.radius) || 0, true, new Set([foeId(main)])))];
  let plain = rollDamage(caster, cast.spell) * cast.damage;
  const reached = all.filter(foeStands).length;
  if (Math.random() * 100 < critChance(caster)) {
    plain *= (main.creature ? 1.5 : 1) + (Number(caster.stats?.stat_critical_damage) || 0) / 100;
    critFills(caster);
  }
  const met = new Set<string>(), out = new Set<string>();
  const remote: Promise<boolean>[] = [];
  let dealt = 0;
  for (let i = 0; i < count; i++) {
    if (i > 0) await wait(STRIKE_GAP_MS);
    const standing = all.filter((f) => foeStands(f) && !out.has(foeId(f)));
    if (!standing.length || caster.isDead) break;
    const foe = standing[i % standing.length]!;
    if (i > 0) showBolt(caster, String(caster.id), foeId(foe), cast.spell);
    const blow = await hitFoe(caster, cast, foe, remote, { plain: plain / count, share: crowdFactor(cast.spell, reached, foe === all[0], false), alone: reached === 1, sure: true, bare: met.has(foeId(foe)) });
    // (who refused the spell is struck no more)
    if (!blow && foe.player && !met.has(foeId(foe))) out.add(foeId(foe));
    if (blow && met.has(foeId(foe))) await pileOn(caster, cast, foe);
    met.add(foeId(foe));
    dealt += blow?.dealt ?? 0;
  }
  followed(caster, cast.spell.name, "several", undefined, cast.gave, { count: met.size - out.size });
  if (remote.length) await Promise.allSettled(remote);
  await drain(caster, cast.spell, dealt);
}

/** One more hit of a spell that keeps coming, on who it was cast at. False once they are gone, too far away or out of sight. */
export async function landAgain(caster: any, cast: SpellCast, main: Foe): Promise<boolean> {
  const at = foeStands(main) ? foeAt(main) : null, from = caster.location?.position;
  if (!at || !from || Math.hypot(at.x - from.x, at.y - from.y) > rangeOf(caster, cast.spell)) return false;
  if (main.creature ? !creatures.isTargetableBy(caster, main.creature) || !creatures.hasLineOfSight(caster, main.creature) : !(await playersReached(caster, at.x, at.y, 1, false)).includes(main.player)) return false;
  showBolt(caster, String(caster.id), foeId(main), cast.spell);
  const remote: Promise<boolean>[] = [];
  const blow = await hitFoe(caster, cast, main, remote, { main: true, alone: true });
  if (remote.length) await Promise.allSettled(remote);
  if (blow) await afterBlow(caster, cast, main, blow);
  return true;
}

/** The caster is healed by a share of what the spell dealt, or healed others by. */
export async function drain(caster: any, spell: SpellData, dealt: number): Promise<void> {
  const share = Number(effectOf(spell, "drain")?.value) || 0;
  if (!(share > 0 && dealt > 0)) return;
  const live = playerCache.get(caster.id) ?? caster;
  const amount = Math.round((dealt * share) / 100);
  await overheal(caster, live, spell, amount - healPlayer(live, amount, caster, spell.name));
}

/** The spell lands once more on the same target a moment later. */
function hitAgain(caster: any, cast: SpellCast, main: Foe, plain: number, again: any): void {
  const land = async () => {
    if (caster.isDead || !foeStands(main)) return;
    const remote: Promise<boolean>[] = [];
    await hitFoe(caster, cast, main, remote, { plain, share: (Number(again.value) || 0) / 100, bare: true, sure: true });
    if (remote.length) await Promise.allSettled(remote);
  };
  setTimeout(() => land().catch((error) => log.error(`A second hit of ${cast.spell.name} failed: ${error}`)), (Number(again.delay) || 0) * 1000);
}

/** What follows a hit or a heal on the spell's own target: critical hits filling the resource, those around it, and the drain. */
export async function afterBlow(caster: any, cast: SpellCast, main: Foe, blow: Blow): Promise<void> {
  // As it was for its target; each of the others gets it as it is for them.
  const spell = blow.spell ?? cast.spell;
  const casterId = String(caster.id);
  const helps = !harms(cast.spell);
  if (blow.isCrit && !helps) critFills(caster);
  const at = { x: foeAt(main).x, y: foeAt(main).y };
  const mainId = foeId(main);
  const remote: Promise<boolean>[] = [];
  // (healing oneself gives nothing back)
  let dealt = main.player && main.player.id === caster.id ? 0 : blow.dealt;

  const spread = effectOf(spell, "spread_dots");
  if (spread) {
    const now = Date.now();
    const foes = await foesNear(caster, main, at, Number(spread.radius) || 0, true, new Set([mainId]));
    if (main.creature) {
      const theirs = blow.dots ?? main.creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now);
      for (const foe of foes) if (foe.creature) for (const d of theirs) creatures.combat.giveDot(foe.creature, d, now);
    } else {
      const theirs = blow.dots ?? dotsBy(main.player, casterId, now);
      for (const foe of foes) if (foe.player && !foe.player.remote) for (const d of theirs) copyDot(d, foe.player);
    }
  }

  for (const splash of effectsOf(spell, "splash")) {
    if (!(blow.plain > 0) && !splash.carries) continue;
    const share = (Number(splash.value) || 0) / 100;
    const near = await foesNear(caster, main, at, Number(splash.radius) || 0, false, new Set([mainId]), helps);
    const others = Number(splash.count) > 0 ? near.slice(0, Number(splash.count)) : near;
    const theirs = splash.carries ? carried(cast, share, at) : cast;
    for (const foe of others) dealt += (await hitFoe(caster, theirs, foe, remote, { plain: blow.plain, share, bare: !splash.carries }))?.dealt ?? 0;
    if (!others.length && Number(splash.alone) > 0 && blow.plain > 0 && foeStands(main)) {
      dealt += (await hitFoe(caster, cast, main, remote, { plain: blow.plain, share: Number(splash.alone) / 100, bare: true, sure: true }))?.dealt ?? 0;
    }
  }

  // (what it adds of others for those near its target)
  for (const also of cast.also ?? []) {
    if (!(Number(also.radius) > 0) || !harms(also.cast.spell) || (also.when && !(blow.state && isWhen(blow.state, also)))) continue;
    const near = await foesNear(caster, main, at, Number(also.radius), false, new Set([mainId]));
    for (const foe of also.count ? near.slice(0, also.count) : near) {
      if (damageOf(also.cast.spell) > 0) showBolt(caster, mainId, foeId(foe), also.cast.spell);
      await hitFoe(caster, also.cast, foe, remote, { sure: true, also: true });
    }
  }

  for (const again of effectsOf(spell, "again")) {
    if (!(blow.plain > 0)) continue;
    if (again.only_alone && (await foesNear(caster, main, at, Number(again.radius) || 0, false, new Set([mainId]))).length) continue;
    hitAgain(caster, cast, main, blow.plain, again);
  }

  let struck = 1;
  const pierces = effectOf(spell, "pierces");
  if (pierces && blow.plain > 0) {
    const from = caster.location.position, far = Math.hypot(at.x - from.x, at.y - from.y), width = Number(pierces.width) || 0;
    const onWay = inLine({ value: width }, Number(from.x), Number(from.y), far, at);
    for (const foe of await foesNear(caster, main, { x: (Number(from.x) + at.x) / 2, y: (Number(from.y) + at.y) / 2 }, (far + width) / 2, false, new Set([mainId]))) {
      if (!onWay(foeAt(foe))) continue;
      struck++;
      dealt += (await hitFoe(caster, cast, foe, remote, { plain: blow.plain, share: (Number(pierces.value) || 0) / 100, also: true }))?.dealt ?? 0;
    }
  }

  const chain = effectOf(spell, "chain");
  if (chain && blow.plain > 0) {
    const keeps = Math.max(0, 1 - chainLoss(caster, chain) / 100);
    const met = new Set([mainId]);
    let last = main;
    for (let jump = 1; jump <= (Number(chain.count) || 0) && keeps > 0; jump++) {
      const [next] = await foesNear(caster, main, foeAt(last), Number(chain.radius) || 0, true, met);
      if (!next) break;
      showBolt(caster, foeId(last), foeId(next), spell);
      await wait(STRIKE_GAP_MS);
      met.add(foeId(next));
      if (foeStands(next)) dealt += (await hitFoe(caster, cast, next, remote, { plain: blow.plain, share: keeps ** jump }))?.dealt ?? 0;
      struck++;
      last = next;
    }
  }
  if (!helps && struck > 1) followed(caster, cast.spell.name, "several", undefined, cast.gave, { count: struck });

  if (remote.length) await Promise.allSettled(remote);
  for (const left of effectsOf(spell, "leaves")) await leaveShare(caster, cast.spell, left, at.x, at.y);
  await drain(caster, spell, dealt);
}

/** What a spell leaves behind where it hit: a share of a spell, spread over the time it stays. */
async function leaveShare(caster: any, spell: SpellData, left: any, x: number, y: number): Promise<void> {
  const seconds = Math.max(1, Number(left.duration) || 1);
  const held = left.cast ? await heldSpell(caster, left.cast) : null;
  if (left.cast && !held) return;
  const other = held ? asCastBy(caster, held.name, held) : spell;
  const helps = !harms(other);
  // (heals thrown one by one are for that many people: what stays is a share of them all)
  const thrown = helps ? Math.max(1, Math.floor(Number(effectOf(other, "strikes")?.count) || 1)) : 1;
  const share = (Number(left.value) || 0) / 100 / thrown, slow = Number(left.slow) || 0;
  // (one that only slows deals nothing)
  const each = left.whole ? Math.round(Math.abs(damageOf(other)) * share) : share > 0 ? Math.max(1, Math.round((worthOf(other) * share) / seconds)) : 0;
  const effects = [
    ...(left.whole ? (other.effects ?? []).filter((e) => !["leaves", "splash", "again", "step", "minion"].includes(e?.type)) : []),
    ...(slow > 0 ? [{ type: "slow", value: slow, duration: 1.5 } as SpellEffect] : []),
  ];
  const ground = { ...other, name: left.whole ? other.name : spell.name, icon: left.whole ? other.icon : spell.icon, damage: helps ? -each : each, effects } as SpellData;
  const strong = shareOf(caster, spell, ground, 1);
  leaveArea(caster, { ...strong, spell: { ...ground, effects: ground.effects!.map((e) => (e.type === "damage_over_time" ? strong.spell.effects!.find((o) => o.type === e.type) ?? e : e)) } }, x, y, Number(left.radius) || 0, seconds);
}

/** So far upstream that all of a river is carried one way. */
const UPSTREAM_PX = 100_000;
/** The way from one spot to another, as a step of 1 px; down without one. */
function wayFrom(a: { x: number; y: number }, b: { x: number; y: number }): { x: number; y: number } {
  const far = Math.hypot(b.x - a.x, b.y - a.y);
  return far < 1 ? { x: 0, y: 1 } : { x: (b.x - a.x) / far, y: (b.y - a.y) / far };
}
const along = (at: { x: number; y: number }, way: { x: number; y: number }, px: number) => ({ x: at.x + way.x * px, y: at.y + way.y * px });

/** Leaves the area of a spell on the ground for a time: once a second it does to those in it what the spell does. */
export function leaveArea(caster: any, cast: SpellCast, x: number, y: number, radius: number, seconds: number): void {
  const { spell } = cast;
  const particles = particleNames(spell.particles);
  const helps = !harms(spell);
  const follows = effectOf(spell, "follows"), drifts = effectOf(spell, "drifts"), trap = effectOf(spell, "trap"), sips = effectOf(spell, "sips");
  const deaths = effectOf(spell, "deaths");
  const bursts = effectOf(spell, "bursts"), wall = effectOf(spell, "wall"), grows = effectOf(spell, "grows");
  const collects = effectOf(spell, "collects"), river = effectOf(spell, "river"), flow = river ? wayFrom(caster.location.position, { x, y }) : null;
  const tether = effectOf(spell, "tether"), other = tether && areaOf(caster, String(tether.cast));
  if (tether) {
    if (!other) return;
    radius = Math.max(5, (Number(tether.width) || 0) / 2);
    seconds = Number(tether.duration) || seconds;
  }
  const points = other ? pointsBetween(spotOf(caster), other.position, radius) : cast.path && effectOf(spell, "trail") ? pointsBetween(cast.path.from, cast.path.to, radius)
    : flow ? pointsBetween(along({ x, y }, flow, -Number(river.value) / 2 || 0), along({ x, y }, flow, Number(river.value) / 2 || 0), radius)
    : wall ? wallAt(caster.location.position, { x, y }, Number(wall.value) || 0, radius) : undefined;
  const middle = points?.length ? { x: (points[0]!.x + points.at(-1)!.x) / 2, y: (points[0]!.y + points.at(-1)!.y) / 2 } : { x, y };
  let effects = Array.isArray(spell.effects) ? spell.effects : null;
  // (carried along: thrown away from a spot far upstream)
  if (flow && Number(river.pushes) > 0) effects = [...(effects ?? []), { type: "push", value: Number(river.pushes), from: "target", at: along({ x, y }, flow, -UPSTREAM_PX) } as unknown as SpellEffect];
  const lay = (position: { x: number; y: number }) => spawnZone({
    ...(points ? { points } : {}),
    more: {
      blast: cast, ...(cast.gave ? { gave: cast.gave } : {}),
      ...(drifts ? { drift: { way: drifts.to === "enemy" ? null : wayOf(caster.location.position.direction), speed: Number(drifts.value) || 0, seeks: drifts.to === "enemy", movedAt: Date.now(), soughtAt: 0 } } : {}),
      ...(wall ? { wall: { every: (Number(wall.every) || 1) * 1000, hit: new Map(), in: new Set() } } : {}),
      ...(other ? { tether: { to: other.id, shownAt: 0 }, wall: { every: (Number(tether.every) || 1) * 1000, hit: new Map(), in: new Set() } } : {}),
      ...(effectOf(spell, "solid") ? { solid: Number(effectOf(spell, "solid").width) || 0 } : {}), ...(effectOf(spell, "shelters") ? { shelters: Number(effectOf(spell, "shelters").value) || 0 } : {}),
      ...(collects ? { collects: { held: 0, most: Number(collects.value) || 1, near: Number(collects.near) || 48 } } : {}),
      ...(effectOf(spell, "on_cast") ? { waits: true } : {}), ...(effectOf(spell, "closed_in") ? { closes: true } : {}),
      ...(grows ? { grows: { value: Number(grows.value) || 0, most: Number(grows.most) || 1, hits: new Map() } } : {}),
    },
    ...(bursts ? { trap: { cast: String(bursts.cast ?? ""), blast: cast, timed: true, more: Number(bursts.value) || 0 } } : {}),
    ...(follows ? { follows: true } : {}), ...(sips ? { sips: Number(sips.count) || 1 } : {}), ...(trap ? { trap: { cast: String(trap.cast ?? ""), blast: cast } } : {}),
    ...(deaths ? { trap: { cast: "", blast: cast, deaths: Number(deaths.radius) || radius } } : {}),
    spellId: spell.id as number, spellName: spell.name, casterId: caster.id, casterUsername: caster.username, mapName: caster.location.map, position,
    radius, duration: seconds, tickInterval: Number(follows?.every) || 1, damagePerTick: Math.round(damageOf(spell) * (helps ? cast.heal : cast.damage)), damageType: helps ? "heal" : "damage",
    particles: particles.length > 0 ? particles : null, effects, spell,
  });
  const zone = lay(middle);
  if (!effectOf(spell, "rift")) return;
  // Two ends of one passage. Who opened it stands in the near one: they leave it first.
  const near = lay({ x: Number(caster.location.position.x), y: Number(caster.location.position.y) });
  zone.passage = { to: near.id, came: new Set() };
  near.passage = { to: zone.id, came: new Set([String(caster.id)]) };
}

const spotOf = (p: any): { x: number; y: number } => ({ x: Number(p.location.position.x), y: Number(p.location.position.y) });

/** Circles from one spot to another, close enough to leave no gap. */
function pointsBetween(from: { x: number; y: number }, to: { x: number; y: number }, radius: number): { x: number; y: number }[] {
  const steps = Math.max(1, Math.ceil(Math.hypot(to.x - from.x, to.y - from.y) / Math.max(10, radius)));
  return Array.from({ length: steps + 1 }, (_, i) => ({ x: Math.round(from.x + ((to.x - from.x) * i) / steps), y: Math.round(from.y + ((to.y - from.y) * i) / steps) }));
}

/** A line of a length through a spot, across the way there. */
function wallAt(from: { x: number; y: number }, at: { x: number; y: number }, length: number, radius: number): { x: number; y: number }[] {
  const far = Math.hypot(at.x - from.x, at.y - from.y);
  const across = far < 1 ? { x: 1, y: 0 } : { x: -(at.y - from.y) / far, y: (at.x - from.x) / far };
  const half = Math.max(0, length / 2 - radius);
  return pointsBetween({ x: at.x - across.x * half, y: at.y - across.y * half }, { x: at.x + across.x * half, y: at.y + across.y * half }, radius);
}

/** One look at who comes into a wall or a passage. */
export const passZone = (zone: GroundAoeZone): Promise<void> => {
  if (zone.passage) return letThrough(zone);
  if (zone.collects) return takeFrom(zone);
  if (zone.tether) stretch(zone);
  return crossWall(zone);
};
/** How often a line to an area is shown (ms). */
const TETHER_SHOWN_MS = 500;
/** A line between its caster and an area lies where they are now. */
function stretch(zone: GroundAoeZone): void {
  const caster = playerCache.get(zone.casterId), other = findZoneById(zone.tether!.to);
  if (!caster || !other) return;
  zone.points = pointsBetween(spotOf(caster), other.position, zone.radius);
  zone.position = { x: (zone.points[0]!.x + zone.points.at(-1)!.x) / 2, y: (zone.points[0]!.y + zone.points.at(-1)!.y) / 2 };
  const now = Date.now();
  if (now < zone.tether!.shownAt) return;
  zone.tether!.shownAt = now + TETHER_SHOWN_MS;
  showAt(caster, zone.spell, other.position, BOLT_SECONDS);
}

/** Shows a spell fly from its caster to a spot. */
function showAt(caster: any, spell: SpellData, to: { x: number; y: number }, time: number): void {
  broadcastToAOIBestEffort(caster, packetManager.projectile({
    id: caster.id, time, target_id: caster.id, spell: spell.name, icon: getIconUrl(spell.icon), entity: false, isThrown: true, targetX: to.x, targetY: to.y, particles: particleNames(spell.particles),
  }));
}
setPassHandler(passZone);

/** A wall hits who came into it. */
async function crossWall(zone: GroundAoeZone): Promise<void> {
  const caster = playerCache.get(zone.casterId), wall = zone.wall!;
  if (!caster || caster.isDead) return;
  const now = Date.now(), here = new Set<string>();
  const remote: Promise<boolean>[] = [];
  let dealt = 0;
  for (const foe of await enemiesNear(caster, zone.position, spanOf(zone), "")) {
    if (!inZone(zone, foeAt(foe))) continue;
    // (one the ground does nothing to walks through)
    if (!zone.tether && foe.player && modifierFlag(foe.player, "no_ground")) continue;
    const id = foeId(foe);
    here.add(id);
    if ((wall.in.has(id) && !zone.tether) || now - (wall.hit.get(id) ?? 0) < wall.every) continue;
    wall.hit.set(id, now);
    dealt += (await hitFoe(caster, zone.blast as SpellCast, foe, remote, {}))?.dealt ?? 0;
  }
  wall.in = here;
  if (remote.length) await Promise.allSettled(remote);
  if (dealt > 0) await drain(caster, zone.spell, dealt);
}

/** The caster of a passage and their party come out of its other end. */
async function letThrough(zone: GroundAoeZone): Promise<void> {
  const caster = playerCache.get(zone.casterId), { to, came } = zone.passage!;
  const other = getZonesOnMap(zone.mapName).find((z) => z.id === to);
  if (!caster || !other?.passage) return;
  const here = new Set<string>();
  if (caster.location.map !== zone.mapName) return;
  for (const p of await playersReached(caster, zone.position.x, zone.position.y, zone.radius, true)) {
    if (p.remote || isHeld(p)) continue;
    const id = String(p.id);
    here.add(id);
    if (came.has(id)) continue;
    other.passage.came.add(id);
    await goTo(p, other.position);
  }
  for (const id of came) if (!here.has(id)) came.delete(id);
}

/** What waits on the ground goes off: the whole spell, on everyone in reach. */
async function goOff(zone: GroundAoeZone, more = 0): Promise<void> {
  const caster = playerCache.get(zone.casterId);
  if (!removeZone(zone.id) || !caster || caster.isDead) return;
  const cast = timesCast(zone.trap!.blast as SpellCast, 1 + more / 100);
  showAt(caster, cast.spell, zone.position, 0.05);
  await hitArea(caster, cast, zone.position.x, zone.position.y, zone.radius);
}
/** What drifts to the nearest enemy turns to it. */
const SEEK_PX = 600;
setSeekHandler(async (zone) => {
  const caster = playerCache.get(zone.casterId);
  const [foe] = caster ? await enemiesNear(caster, zone.position, SEEK_PX, "") : [];
  return foe ? foeAt(foe) : null;
});
/** Somebody died, or a minion was used up: areas that wait for that go off around the spot. `owner`: whose minion it was. */
function diedAt(at: { x: number; y: number; map: string }, layer: string | null, owner: string | null, username = ""): void {
  for (const zone of getZonesOnMap(at.map)) {
    if (!zone.trap?.deaths || zone.expiresAt <= Date.now() || !inZone(zone, at) || (owner !== null && owner !== String(zone.casterId))) continue;
    const caster = playerCache.get(zone.casterId);
    if (!caster || caster.isDead || (layer !== null && layerManager.getPlayerLayer(zone.casterId) !== layer) || (username && (caster.username === username || inParty(caster, username)))) continue;
    const { x, y } = at, cast = zone.trap.blast as SpellCast;
    showAt(caster, cast.spell, { x, y }, 0.05);
    quietly(`A blast of ${zone.spellName}`, hitArea(caster, cast, x, y, zone.trap.deaths, { sure: true }));
  }
}
setOnMinionEnd((owner, minion, how) => {
  const at = { x: minion.x, y: minion.y };
  if (how !== "over") diedAt({ ...at, map: minion.map }, minion.layerId, String(owner.id));
  if (how !== "used") for (const rule of traitsOf(owner, minion.minion!.spell, "bursts")) landBy(String(owner.id), { cast: rule.cast, to: "around", radius: rule.radius }, (Number(rule.value) || 0) / 100, { at });
});
setTrapHandler(async (zone, over) => {
  const caster = playerCache.get(zone.casterId);
  if (zone.trap!.deaths) return;
  if (over) return goOff(zone);
  if (caster && (await enemiesNear(caster, zone.position, zone.radius, "")).length) await goOff(zone);
});

/** The caster's traps and areas that a cast of this spell sets off, where it hit. */
export async function setOffTraps(caster: any, spell: SpellData, at: { x: number; y: number }, reach: number): Promise<void> {
  for (const zone of [...getZonesOnMap(caster.location.map)]) {
    if (!zone.trap || zone.casterId !== String(caster.id) || zone.trap.cast.toLowerCase() !== spell.name.toLowerCase()) continue;
    if (Math.hypot(zone.position.x - at.x, zone.position.y - at.y) <= zone.radius + reach) await goOff(zone, zone.trap.more ?? 0);
  }
  for (const zone of [...getZonesOnMap(caster.location.map)]) {
    const turns = zone.casterId === String(caster.id) ? effectOf(zone.spell, "becomes") : undefined;
    if (!turns || String(turns.cast).toLowerCase() !== spell.name.toLowerCase() || Math.hypot(zone.position.x - at.x, zone.position.y - at.y) > spanOf(zone) + reach) continue;
    const into = await spellOf(caster, String(turns.into));
    if (!into || !removeZone(zone.id)) continue;
    const strong = shareOf(caster, into, into, 1);
    leaveArea(caster, { ...strong, spell: { ...into, effects: strong.spell.effects! } }, zone.position.x, zone.position.y, zone.radius, Number((into as any).ground_duration) || 1);
  }
  for (const effect of effectsOf(spell, "burst_area")) {
    for (const zone of [...getZonesOnMap(caster.location.map)]) {
      if (zone.trap || zone.wall || zone.passage || zone.casterId !== String(caster.id) || zone.spellName.toLowerCase() !== String(effect.cast).toLowerCase()) continue;
      if (Math.hypot(zone.position.x - at.x, zone.position.y - at.y) > spanOf(zone) + reach) continue;
      // (a tick that would come with its end does not)
      const ticks = Math.max(0, Math.ceil((zone.expiresAt - zone.nextTickAt) / zone.tickInterval));
      if (!removeZone(zone.id) || ticks < 1) continue;
      const rest = plainCast({ ...zone.spell, effects: [] });
      await hitArea(caster, rest, zone.position.x, zone.position.y, zone.radius, { plain: (zone.damagePerTick * ticks * (Number(effect.value) || 0)) / 100, bare: true, sure: true });
    }
  }
}

/** What a talent has a spell do in the caster's area of another spell too: the spell itself, or another one there. */
async function alsoAtAreas(caster: any, cast: SpellCast): Promise<void> {
  const { spell } = cast;
  for (const rule of talentRules(caster)) {
    if (rule.type !== "spell_at_area" || String(rule.spell).toLowerCase() !== spell.name.toLowerCase()) continue;
    const zone = areaOf(caster, String(rule.at));
    // (called minions are such an area too, as wide as the spell itself)
    for (const minion of zone ? [] : standing(String(caster.id)).filter((c) => String(c.minion?.spell).toLowerCase() === String(rule.at).toLowerCase())) {
      const other = rule.cast ? await spellOf(caster, String(rule.cast)) : null, share = (Number(rule.value) || 0) / 100, wide = Number((other ?? spell).aoe_radius) || 0;
      if (rule.cast && !other) continue;
      await hitArea(caster, other ? shareOf(caster, spell, { ...other, effects: [] }, share) : cast, minion.x, minion.y, wide, { ...(other ? {} : { share }), bare: true, sure: true });
    }
    if (!zone) continue;
    const share = (Number(rule.value) || 0) / 100, { x, y } = zone.position, seconds = Number(spell.ground_duration) || 0;
    const other = rule.cast ? await spellOf(caster, String(rule.cast)) : null;
    if (rule.cast && !other) continue;
    if (other) await hitArea(caster, shareOf(caster, spell, { ...other, effects: [] }, share), x, y, zone.radius, { bare: true, sure: true });
    else if (seconds > 0) leaveArea(caster, timesCast({ ...cast, spell: { ...spell, effects: (spell.effects ?? []).filter((e) => e?.type !== "follows") } }, share), x, y, Number(spell.aoe_radius) || 0, seconds);
    else await hitArea(caster, cast, x, y, zone.radius, { share, bare: true });
  }
}

/** The caster's area of another spell goes up, with all of this one, once its delay is over. */
function blowUp(caster: any, cast: SpellCast, up: any, radius: number): void {
  const zone = areaOf(caster, String(up.cast));
  if (!zone) return;
  const go = async () => {
    removeZone(zone.id);
    if (caster.isDead) return;
    const times = 1 + ((Number(up.value) || 0) * Math.min(zone.echoed ?? 0, Number(up.most) || 1)) / 100;
    showAt(caster, cast.spell, zone.position, 0.05);
    await hitArea(caster, timesCast(cast, times), zone.position.x, zone.position.y, radius, { up: true });
  };
  setTimeout(() => go().catch((error) => log.error(`${cast.spell.name} did not go off: ${error}`)), (Number(up.delay) || 0) * 1000);
}

/** Each cast of a spell also hits what stands in the caster's ground spells that answer it. */
export async function echoCast(caster: any, cast: SpellCast): Promise<void> {
  await alsoAtAreas(caster, cast);
  if (!(damageOf(cast.spell) > 0)) return;
  const now = Date.now();
  const mine = getZonesOnMap(caster.location.map).filter((z) => z.casterId === String(caster.id) && z.expiresAt > now && effectOf({ effects: z.effects }, "echo"));
  if (!mine.length) return;
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  const first = (name: unknown) => String(firstRank(list, name)?.name ?? name).toLowerCase();
  const remote: Promise<boolean>[] = [];
  for (const zone of mine) {
    const echo = effectOf({ effects: zone.effects }, "echo");
    if (first(echo.spell) !== first(cast.spell.name)) continue;
    const share = (Number(echo.value) || 0) / 100;
    zone.echoed = (zone.echoed ?? 0) + 1;
    for (const creature of creatures.creaturesInRadius(caster, zone.position.x, zone.position.y, zone.radius)) hitCreature(caster, cast, creature, { share, bare: true });
    for (const p of await playersReached(caster, zone.position.x, zone.position.y, zone.radius, false)) await hitPlayer(caster, cast, p, remote, { share, bare: true });
  }
  if (remote.length) await Promise.allSettled(remote);
}

/** Whether a spot is in the band of a spell that goes out in a line from (x, y) toward `toward`. */
function inLine(line: any, x: number, y: number, radius: number, toward: { x: number; y: number }): (at: { x: number; y: number }) => boolean {
  const far = Math.hypot(toward.x - x, toward.y - y) || 1;
  const way = { x: (toward.x - x) / far, y: (toward.y - y) / far }, half = (Number(line.value) || 0) / 2;
  return (at) => {
    const dx = at.x - x, dy = at.y - y, along = dx * way.x + dy * way.y;
    return along >= -half / 2 && along <= radius && Math.abs(dy * way.x - dx * way.y) <= half;
  };
}

const healthShare = (p: any): number => (Number(p.stats?.health) || 0) / Math.max(1, Number(p.stats?.total_max_health) || 1);

/** A heal that falls apart into strikes: each goes to whoever is hurt most then. */
async function healInTurn(caster: any, cast: SpellCast, x: number, y: number, radius: number): Promise<number> {
  const count = Math.max(1, Math.floor(Number(effectOf(cast.spell, "strikes")!.count) || 0) || cast.spent);
  const plain = (rollHeal(damageOf(cast.spell), critStats(caster), Number(cast.spell.cast_time) || 0).amount * cast.heal) / count;
  const met = new Set<string>();
  const remote: Promise<boolean>[] = [];
  let dealt = 0;
  for (let i = 0; i < count && !caster.isDead; i++) {
    if (i > 0) await wait(STRIKE_GAP_MS);
    const [most] = (await playersReached(caster, x, y, radius, true)).sort((a, b) => healthShare(a) - healthShare(b));
    if (!most) break;
    showBolt(caster, String(caster.id), String(most.id), cast.spell);
    dealt += (await hitPlayer(caster, cast, most, remote, { plain, bare: met.has(String(most.id)) }))?.dealt ?? 0;
    met.add(String(most.id));
  }
  if (remote.length) await Promise.allSettled(remote);
  return dealt;
}

/** An area of the caster's lands: on every creature in it (never one that heals), and on the players it reaches. `toward`: where one that is a line goes. */
export async function hitArea(caster: any, cast: SpellCast, x: number, y: number, radius: number, rules: BlowRules & { toward?: { x: number; y: number }; up?: boolean } = {}): Promise<void> {
  const up = rules.up ? undefined : effectOf(cast.spell, "blows_up");
  if (up) return blowUp(caster, cast, up, radius);
  const helps = !harms(cast.spell);
  const line = effectOf(cast.spell, "line");
  const inside = line && rules.toward ? inLine(line, x, y, radius, rules.toward) : () => true;
  let dealt = 0;
  const remote: Promise<boolean>[] = [];
  if (helps && effectOf(cast.spell, "strikes")) dealt = await healInTurn(caster, cast, x, y, radius);
  else {
    // (as it was before the first hit: one that dies passes its damage over time on, and is not hit by it)
    const near = helps ? [] : creatures.creaturesInRadius(caster, x, y, radius).filter(inside);
    const people = (await playersReached(caster, x, y, radius, helps)).filter((p) => inside(p.location.position));
    const count = near.length + people.length;
    const most = people.length ? people.reduce((a, b) => (healthShare(b) < healthShare(a) ? b : a)) : null;
    let first = true;
    const forOne = (hurtMost: boolean): BlowRules => {
      const share = (rules.share ?? 1) * crowdFactor(cast.spell, count, first, hurtMost);
      first = false;
      return { ...rules, share, alone: count === 1 };
    };
    for (const creature of near) dealt += hitCreature(caster, cast, creature, forOne(false))?.dealt ?? 0;
    for (const p of people) dealt += (await hitPlayer(caster, cast, p, remote, forOne(p === most)))?.dealt ?? 0;
    if (!rules.bare) followed(caster, cast.spell.name, "several", undefined, cast.gave, { count });
  }
  // The hits on mirrors go to their owners together, so one dead link delays none of the others.
  if (remote.length) await Promise.allSettled(remote);
  await drain(caster, cast.spell, dealt);
  if (rules.bare) return;
  for (const left of effectsOf(cast.spell, "leaves")) await leaveShare(caster, cast.spell, left, x, y);
  for (const again of effectsOf(cast.spell, "again")) {
    if (again.only_alone) continue;
    setTimeout(() => {
      if (!caster.isDead) hitArea(caster, cast, x, y, radius, { share: (Number(again.value) || 0) / 100, bare: true, toward: rules.toward }).catch((error) => log.error(`A second blast of ${cast.spell.name} failed: ${error}`));
    }, (Number(again.delay) || 0) * 1000);
  }
}

// ------------------------------------------------------- what comes by itself (aftermath.ts)

/** Someone by the name ties.ts has for them, still standing. */
function foeBy(key: string): Foe | null {
  const foe: Foe | null = key.startsWith("c:")
    ? ((creature) => (creature ? { creature } : null))(creatures.getCreature(Number(key.slice(2))))
    : ((p) => (p ? { player: p } : null))(playerCache.get(key));
  return foe && foeStands(foe) ? foe : null;
}

/** Enemies of the caster near a spot, players too where they may be harmed, the nearest first. */
export async function enemiesNear(caster: any, at: { x: number; y: number }, radius: number, except: string): Promise<Foe[]> {
  const near: Foe[] = creatures.creaturesInRadius(caster, at.x, at.y, radius).map((creature) => ({ creature }));
  for (const p of await playersReached(caster, at.x, at.y, radius, false)) near.push({ player: p });
  const far = (f: Foe) => Math.hypot(foeAt(f).x - at.x, foeAt(f).y - at.y);
  return near.filter((f) => foeId(f) !== except && foeStands(f)).sort((a, b) => far(a) - far(b));
}

/** Damage that is a part of other damage. */
function pass(caster: any, foe: Foe, amount: number, spell: SpellData): void {
  if (!(amount >= 1)) return;
  if (foe.creature) {
    const now = Date.now();
    creatures.combat.damageCreature(foe.creature, String(caster.id), Math.round(amount), now, 1, "spell", true);
  } else if (!foe.player.remote) void hurtPlayer(foe.player, amount * againstPlayers(spell), { id: String(caster.id) }, spell.name);
}

/** What was taken off somebody lands on another. */
function throwAt(caster: any, foe: Foe, off: TakenOff): void {
  const now = Date.now(), seconds = off.left / 1000;
  if (off.kind === "dot") {
    const { dot } = off;
    if (foe.creature) creatures.combat.giveDot(foe.creature, { id: dot.id, casterId: String(caster.id), amountPerTick: dot.damagePerTick, intervalMs: dot.interval * 1000, expiresAt: dot.expiresAt, nextTickAt: dot.nextTickAt, stacks: dot.stacks, maxStacks: dot.maxStacks }, now);
    else copyDot({ ...dot, casterId: String(caster.id), casterUsername: caster.username }, foe.player);
    return;
  }
  const effects = off.kind === "modifier" ? off.modifier.changes.map((c) => ({ type: "modifier", stat: c.stat, value: c.value, duration: seconds })) : [{ type: off.kind, value: off.percent, duration: seconds }];
  const spell = { id: null, name: off.spell, icon: null, damage: 0, player_strength: 100, effects } as unknown as SpellData;
  if (foe.creature) creatures.combat.applySpellToCreature(foe.creature, String(caster.id), spell, now);
  else void applySpellEffects(spell, caster, foe.player, showStats(caster), broadcastEffectsUpdate);
}

/** What a cleanse took off a player goes to the enemies nearest them. */
export function throwAll(caster: any, from: any, thrown: readonly { off: TakenOff; within: number }[]): void {
  for (const { off, within } of thrown) {
    enemiesNear(caster, from.location.position, within, String(from.id))
      .then(([foe]) => { if (foe) throwAt(caster, foe, off); })
      .catch((error) => log.error(`A harmful effect could not be thrown at an enemy: ${error}`));
  }
}

/** The spell of a name as its caster would cast it: the highest rank they know, or their rank of one nobody learns. */
async function spellOf(caster: any, name: string): Promise<SpellData | null> {
  const spell = await anySpell(caster, name);
  return spell && asCastBy(caster, spell.name, spell);
}

async function answerWith(casterId: string, target: string, name: string, share: number, as: { name: string; icon: string | null; shows?: boolean }): Promise<void> {
  const caster = playerCache.get(casterId), foe = foeBy(target);
  const spell = caster && foe && !caster.isDead ? await spellOf(caster, name) : null;
  if (!spell) return;
  const cast = shareOf(caster, { name: as.name, icon: as.icon } as SpellData, spell, share);
  if (as.shows) showBolt(caster, target, target, spell);
  const remote: Promise<boolean>[] = [];
  await hitFoe(caster, cast, foe!, remote, { sure: true, quiet: true });
  if (remote.length) await Promise.allSettled(remote);
}

/** A heal in need that moves on goes to the one of the caster's party near who has the least health and none of it yet. */
async function moveOn(caster: any, from: any, on: { spell: string; icon: string | null; particles: Particle[] | null }, given: Carried, heal: number): Promise<void> {
  const at = from.location?.position, has = (p: any) => carriedBy(p, given.type).some((c) => c.on.spell === on.spell);
  if (!at) return;
  const [next] = (await playersReached(caster, Number(at.x), Number(at.y), Number(given.more.reach) || 0, true))
    .filter((p) => !p.remote && String(p.id) !== String(from.id) && !p.isDead && !p.isGhost && !has(p)).sort((a, b) => healthShare(a) - healthShare(b));
  const { expiresAt, ...rest } = given, seconds = (expiresAt - Date.now()) / 1000;
  if (!next || !(seconds > 0)) return;
  const { used: _used, ...more } = given.more;
  addCarried(next, on.spell, { ...rest, more: { ...more, heals: [heal], hops: more.hops - 1 }, seconds }, { icon: on.icon, particles: on.particles });
  broadcastEffectsUpdate(next);
  helpInNeed(next);
}

/** Another spell of the caster's lands on those a rule names (`to`), for a share of it. `at`: around where, for those near the target. */
async function landOn(casterId: string, rule: any, share: number, about: { target?: string; at?: { x: number; y: number }; from?: { x: number; y: number } }): Promise<void> {
  const caster = playerCache.get(casterId), to = String(rule.to ?? "target");
  const spell = caster?.location?.position && !caster.isDead ? await spellOf(caster, String(rule.cast)) : null;
  if (!spell) return;
  const main = about.target ? foeBy(about.target) : null, helps = !harms(spell);
  const at = to === "around" || to === "dotted" ? about.at ?? (main && { x: foeAt(main).x, y: foeAt(main).y }) : about.from ?? spotOf(caster);
  const radius = Number(rule.radius) || 0, count = Math.floor(Number(rule.count) || 0);
  let foes: Foe[] = [];
  if (to === "target") foes = main ? [main] : [];
  else if (to === "caster") foes = [{ player: caster }];
  else if (!at) return;
  else if (helps || to === "party" || to === "lowest") {
    const party = (await playersReached(caster, at.x, at.y, radius, true)).sort((a, b) => healthShare(a) - healthShare(b));
    foes = (to === "lowest" ? party.slice(0, Math.max(1, count)) : count > 0 ? party.slice(0, count) : party).map((p) => ({ player: p }));
  } else {
    foes = await enemiesNear(caster, at, radius, to === "around" ? about.target ?? "" : "");
    if (to === "dotted") foes = foes.filter((foe) => stateOf(foe, casterId).myDot);
    if (count > 0) foes = foes.slice(0, count);
  }
  const part = shareOf(caster, { name: spell.name, icon: spell.icon } as SpellData, spell, share);
  // (a spell nobody can learn is there for this: it lands with all it has. Of another only what it deals and heals does)
  const whole = await isNobodys(rule.cast), strong = [...part.spell.effects!];
  const effects = whole ? (spell.effects ?? []).map((e) => strong.find((s) => s.type === e.type && strong.splice(strong.indexOf(s), 1)) ?? e) : strong;
  if (!whole && share >= 1) effects.push(...effectsOf(spell, "extend"));
  const remote: Promise<boolean>[] = [];
  const spot = to === "around" && !about.target;
  if (spot) showAt(caster, spell, at!, 0.05);
  for (const foe of foes) {
    if (spell.particles && !spot) showBolt(caster, to === "around" && about.target ? about.target : String(caster.id), foeId(foe), spell);
    const pushed = whole && at ? effects.map((e) => (e.type === "push" && e.from === "target" ? { ...e, at: { x: at.x, y: at.y } } : e)) : effects;
    const cast = { ...part, spell: { ...part.spell, name: spell.name, icon: spell.icon, effects: pushed } };
    const blow = await hitFoe(caster, cast, foe, remote, { sure: true, quiet: true });
    if (blow && whole && effectOf(cast.spell, "splash")) await afterBlow(caster, cast, foe, blow);
  }
  if (remote.length) await Promise.allSettled(remote);
}

/** The time of a spell that strikes later is over: its caster may appear behind the target first. */
async function strikeLater(waited: Tie): Promise<void> {
  const caster = playerCache.get(waited.casterId), foe = foeBy(waited.target);
  if (!caster?.location?.position || caster.isDead || caster.isGhost || !foe) return;
  const there = foe.creature?.map ?? foe.player?.location.map, plain = (map: unknown) => String(map ?? "").replaceAll(".json", "");
  if (plain(there) !== plain(caster.location.map)) return;
  if (waited.more.behind) await stepBehind(caster, { ...foeAt(foe), direction: foe.creature ? foe.creature.dir : foe.player.location.position.direction }, LATER_REACH_PX);
  const spell = await spellOf(caster, String(waited.more.cast));
  if (!spell) return;
  const as = { name: waited.spell, icon: waited.more.spell?.icon ?? null } as SpellData, cast = shareOf(caster, as, spell, waited.value / 100);
  const remote: Promise<boolean>[] = [];
  // (what it does more to some is a part of the strike)
  await hitFoe(caster, { ...cast, spell: { ...cast.spell, ...as, effects: [...cast.spell.effects!, ...effectsOf(spell, "condition")] } }, foe, remote, { sure: true, quiet: true });
  if (remote.length) await Promise.allSettled(remote);
}

/** What a player gathered strikes who their last cast went at, one after another. */
async function strikeGathered(caster: any, on: { spell: string; icon: string | null }, gathered: { value: number; more?: any }): Promise<void> {
  const spell = await spellOf(caster, String(gathered.more.cast)), id = gathered.more.target as string | null;
  if (!spell || !id) return;
  const { damage } = shareOf(caster, spell, { ...spell, effects: [] }, gathered.more.share / 100);
  const cast: SpellCast = { ...plainCast({ ...spell, name: on.spell, effects: [] }), damage };
  const remote: Promise<boolean>[] = [];
  for (let i = 0; i < gathered.value; i++) {
    if (i > 0) await wait(STRIKE_GAP_MS);
    const foe = foeBy(id);
    if (!foe || caster.isDead) break;
    showBolt(caster, String(caster.id), id, spell);
    await hitFoe(caster, cast, foe, remote, { sure: true, main: true });
  }
  if (remote.length) await Promise.allSettled(remote);
}

async function payDebt(debt: Tie): Promise<void> {
  const caster = playerCache.get(debt.casterId), foe = foeBy(debt.target);
  if (!caster || !foe) return;
  const spell = debt.more.spell as SpellData;
  const now = stateOf(foe, debt.casterId);
  const amount = debt.more.pot * (1 + atTheMoment(caster, spell, "power", now, false) / 100);
  const at = { ...foeAt(foe) };
  pass(caster, foe, amount, spell);
  for (const splash of effectsOf(spell, "splash")) {
    const near = await enemiesNear(caster, at, Number(splash.radius) || 0, debt.target);
    for (const other of Number(splash.count) > 0 ? near.slice(0, Number(splash.count)) : near) pass(caster, other, (amount * (Number(splash.value) || 0)) / 100, spell);
  }
}

async function infect(carrier: Tie): Promise<void> {
  const caster = playerCache.get(carrier.casterId), foe = foeBy(carrier.target);
  if (!caster || !foe) return;
  const now = Date.now();
  const near = await enemiesNear(caster, foeAt(foe), Number(carrier.more.radius) || 0, carrier.target);
  for (const other of near) {
    if (foe.creature && other.creature) {
      for (const d of foe.creature.auras.dots) if (d.amountPerTick > 0 && d.casterId === carrier.casterId && d.expiresAt > now && !other.creature.auras.dots.some((o) => o.id === d.id)) creatures.combat.giveDot(other.creature, d, now);
    } else if (foe.player && other.player && !other.player.remote) {
      const has = new Set(dotsBy(other.player, carrier.casterId, now).map((d) => d.id));
      for (const d of dotsBy(foe.player, carrier.casterId, now)) if (!has.has(d.id)) copyDot(d, other.player);
    }
  }
}

/** Damage over time that does not run out has at least this left, looked at each second. */
const HELD_MS = 2500;

/** The link of someone who died goes to the nearest enemy that has none of its caster's, for the time it has left. */
async function relink(link: Tie, from: { x: number; y: number }, radius: number): Promise<void> {
  const caster = playerCache.get(link.casterId), left = (link.expiresAt - Date.now()) / 1000;
  if (!caster || !(left > 0)) return;
  const foe = (await enemiesNear(caster, from, radius, link.target)).find((f) => !tiesOn(foeId(f), "link").some((t) => t.casterId === link.casterId));
  if (!foe) return;
  const spell = { ...(link.more.spell as SpellData), damage: 0, effects: [{ type: "link", value: link.value, duration: left }] } as SpellData;
  await hitFoe(caster, plainCast(spell), foe, [], { sure: true, quiet: true });
}

/** Those near someone whose carried heal worked get their part of it. */
async function spill(casterId: string, target: any, name: string, heal: number, splashes: any[]): Promise<void> {
  const caster = playerCache.get(casterId);
  if (!caster || !target.location?.position) return;
  for (const splash of splashes) {
    const at = target.location.position;
    const far = (p: any) => Math.hypot(p.location.position.x - at.x, p.location.position.y - at.y);
    const near = (await playersReached(caster, at.x, at.y, Number(splash.radius) || 0, true)).filter((p) => p.id !== target.id && !p.remote)
      .sort((a, b) => (splash.nearest ? far(a) - far(b) : healthShare(a) - healthShare(b)));
    for (const p of Number(splash.count) > 0 ? near.slice(0, Number(splash.count)) : near) echoHeal(caster, p, healPlayer(p, (heal * (Number(splash.value) || 0)) / 100, caster, name));
  }
}

// A hit of a minion: a share of a spell of its owner's, shown as the spell that called it.
setMinionStrike(async (owner, minion, target, share, flies) => {
  const foe = foeBy(target), made = minion.minion!;
  if (!foe || (foe.player && !(await playersReached(owner, foeAt(foe).x, foeAt(foe).y, 1, false)).includes(foe.player))) return 0;
  const other = await spellOf(owner, made.cast);
  if (!other) return 0;
  const name = { name: made.spell, icon: made.icon };
  const cast = shareOf(owner, name as SpellData, { ...other, effects: [] }, share);
  if (flies) showBolt(owner, creatureKey(minion.id), target, other);
  const remote: Promise<boolean>[] = [];
  const blow = await hitFoe(owner, { ...cast, spell: { ...cast.spell, ...name } }, foe, remote, { sure: true, quiet: true, bare: true, threat: made.draws ? 0 : 1 });
  for (const wide of blow ? traitsOf(owner, made.spell, "splash") : []) {
    for (const near of await enemiesNear(owner, foeAt(foe), Number(wide.radius) || 0, target)) {
      await hitFoe(owner, { ...cast, spell: { ...cast.spell, ...name } }, near, remote, { plain: blow!.plain, share: (Number(wide.value) || 0) / 100, sure: true, quiet: true, bare: true, threat: made.draws ? 0 : 1 });
    }
  }
  if (remote.length) await Promise.allSettled(remote);
  if (blow && !foeStands(foe)) for (const rise of traitsOf(owner, made.spell, "rises")) if (Math.random() * 100 < (Number(rise.chance) || 100)) await callOne(owner, String(rise.cast), { x: foeAt(foe).x, y: foeAt(foe).y });
  return blow?.dealt ?? 0;
});
setMinionRange(async (owner, name) => Number((await spellOf(owner, name))?.range) || 0);

const quietly = (what: string, work: Promise<unknown>): void => { work.catch((error) => log.error(`${what} failed: ${error}`)); };

openDoors({
  hurt: (casterId, target, amount, name) => {
    const caster = playerCache.get(casterId), foe = foeBy(target);
    if (caster && foe) pass(caster, foe, amount, { name, player_strength: 100 } as SpellData);
  },
  answer: (casterId, target, spell, share, as) => quietly(`The answer ${spell}`, answerWith(casterId, target, spell, share, as)),
  land: (casterId, rule, share, about) => quietly(`The spell ${rule.cast}`, landOn(casterId, rule, share, about)),
  later: (waited) => quietly(`The strike of ${waited.spell}`, strikeLater(waited)),
  pay: (debt) => quietly(`The payment of ${debt.spell}`, payDebt(debt)),
  keep: (held) => {
    const caster = playerCache.get(held.casterId), foe = foeBy(held.target), at = caster?.location?.position;
    if (!foe || !at || caster.isDead || Math.hypot(foeAt(foe).x - at.x, foeAt(foe).y - at.y) > (Number(held.more.radius) || 0)) return;
    if (foe.creature) creatures.combat.holdDots(foe.creature, held.casterId, HELD_MS, Date.now());
    else if (holdDots(foe.player, held.casterId, HELD_MS)) broadcastEffectsUpdate(foe.player);
  },
  relink: (link, from, radius) => quietly(`The link of ${link.spell}`, relink(link, from, radius)),
  infect: (carrier) => quietly(`The spread of ${carrier.spell}`, infect(carrier)),
  burst: (casterId, dead, amount, radius, name) => quietly("What the dead had left", (async () => {
    const caster = playerCache.get(casterId);
    if (caster) for (const foe of await enemiesNear(caster, dead, radius, dead.target)) pass(caster, foe, amount, { name, player_strength: 100 } as SpellData);
  })()),
  move: (casterId, dead, radius) => quietly("What the dead had", (async () => {
    const caster = playerCache.get(casterId);
    if (!caster || !dead.dots.length) return;
    const [foe] = (await enemiesNear(caster, dead, radius, dead.target)).filter((f) => (dead.target.startsWith("c:") ? f.creature : f.player && !f.player.remote));
    const now = Date.now();
    for (const d of foe ? dead.dots : []) if (foe!.creature) creatures.combat.giveDot(foe!.creature, d, now); else copyDot(d, foe!.player);
  })()),
  call: (casterId, spell, at) => quietly(`The minion of ${spell}`, (async () => {
    const caster = playerCache.get(casterId);
    if (caster && !caster.isDead) await callOne(caster, spell, at);
  })()),
  spread: (casterId, radius) => quietly("What spreads", (async () => {
    const caster = playerCache.get(casterId);
    if (!caster?.location?.position) return;
    const near = await enemiesNear(caster, spotOf(caster), radius, ""), now = Date.now();
    // (of each spell the one that has the longest left)
    const best = <D extends { id: string; expiresAt: number }>(dots: D[]): D[] => [...new Map(dots.sort((a, b) => a.expiresAt - b.expiresAt).map((d) => [d.id, d])).values()];
    const onCreatures = best(near.flatMap((f) => (f.creature ? f.creature.auras.dots.filter((d) => d.amountPerTick > 0 && d.casterId === casterId && d.expiresAt > now) : [])));
    const onPlayers = best(near.flatMap((f) => (f.player && !f.player.remote ? dotsBy(f.player, casterId, now) : [])));
    for (const foe of near) {
      if (foe.creature) { for (const d of onCreatures) if (!foe.creature.auras.dots.some((o) => o.id === d.id && o.casterId === casterId && o.expiresAt >= d.expiresAt)) creatures.combat.giveDot(foe.creature, d, now); }
      else if (!foe.player.remote) for (const d of onPlayers) if (!dotsBy(foe.player, casterId, now).some((o) => o.id === d.id && o.expiresAt >= d.expiresAt)) copyDot(d, foe.player);
    }
  })()),
  fallen: diedAt,
  strike: (player, on, gathered) => quietly(`The strikes of ${on.spell}`, strikeGathered(player, on, gathered)),
  spill: (casterId, target, spell, heal, splash) => quietly(`The splash of ${spell}`, spill(casterId, target, spell, heal, splash)),
  helped: (casterId, target, on, given, heal) => {
    const caster = playerCache.get(casterId);
    if (!caster) return;
    followed(caster, on.spell, "helps", undefined, undefined, { target: String(target.id), healed: heal });
    if (given.more.hops > 0) quietly(`The next of ${on.spell}`, moveOn(caster, target, on, given, heal));
  },
  died: (target, killer, info) => handlePlayerDeath(target, killer, info),
});
