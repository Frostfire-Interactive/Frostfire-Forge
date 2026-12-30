import layerManager from "../../services/layermanager";
import log from "../../modules/logger";
import playerCache from "../../services/playermanager";
import { getPlayerSpriteSheetData, type NpcSpriteLayers } from "../../modules/spriteSheetManager";
import { nextEntityId } from "../../cluster/entityids";
import { inParty } from "../../socket/partystate";
import { areDueling, duelShields, onDuelOver } from "../duels";
import { setPlayerCombat } from "../events";
import { healPlayer, setMinionShield } from "../hits";
import { endModifier, modifiersOf, modifierFactor, modifierPercent } from "../modifiers";
import player from "../player";
import { PVP_BODY, pvpEnabled } from "../pvpzone";
import { setGuarded } from "../selfstate";
import { passivesOf, setCounter } from "../spellpower";
import subclasses from "../subclasses";
import { spellStrength, talentRules } from "../talents";
import { createAuras, isStunned, slowMultiplier } from "./auras";
import { chaseSpeedOf, CreatureFlags, TICK_MS } from "./constants";
import { creatureUnitId, meleeRangePx, type CreatureCombatSystem, type PlayerUnit } from "./engine";
import { advance, directionFor, setDestination, stop } from "./movement";
import type { NavGrid, Point } from "./navgrid";
import registry from "./registry";
import type { CreatureSync } from "./sync";
import { createCombatState } from "./threat";
import { AIState, type CreatureInstance, type CreatureTemplate } from "./types";

// Creatures that fight for a player for a time (the "minion" effect). They are live creatures without a spawn point: they
// go where their owner goes and attack what the owner attacks. Their hits are shares of a spell of the owner's.

/** What only the creature system has; set by index.ts. */
export interface MinionWorld {
  combat: CreatureCombatSystem;
  sync: CreatureSync;
  grid(map: string): NavGrid | undefined;
  templateNamed(name: string): CreatureTemplate | undefined;
  template(id: number): CreatureTemplate | undefined;
  despawn(id: number, now: number): void;
}
let world: MinionWorld | null = null;
export const setMinionWorld = (given: MinionWorld): void => { world = given; };

/** Lands a hit of a minion on someone ("c:" and a creature's id, or a player's id) and answers what it dealt; set by spellhits.ts. */
export type MinionStrike = (owner: any, minion: CreatureInstance, target: string, share: number, flies: boolean) => Promise<number>;
let strike: MinionStrike | null = null;
/** Answers what was set before. */
export const setMinionStrike = (fn: MinionStrike): MinionStrike | null => { const was = strike; strike = fn; return was; };
/** How far a spell of the owner's reaches (px); set by spellhits.ts. */
let rangeOf: (owner: any, spell: string) => Promise<number> = async () => 0;
export const setMinionRange = (fn: typeof rangeOf): void => { rangeOf = fn; };
/** A minion is gone. "used": its owner used it up; "down": it was killed; "over": its time ended. */
export type MinionEnd = "used" | "down" | "over";
let ended: (owner: any, minion: CreatureInstance, how: MinionEnd) => void = () => {};
export const setOnMinionEnd = (fn: typeof ended): void => { ended = fn; };

const FOLLOW_PX = 56;
/** Nearer than this to its place, it stands. */
const PLACED_PX = 12;
/** It starts after its owner once it is this far from its place. */
const LEFT_BEHIND_PX = 44;
/** Further than this from its owner it is beside them at once. */
const LOST_PX = 900;
/** A target further than this from the owner is let go. */
const TARGET_REACH_PX = 1000;
const REPATH_MS = 400;
/** The share of its reach it stands from its target. */
const STAND_SHARE = 0.7;
const OPEN_CHECK_MS = 500, OPEN_COUNTS_MS = 5000;
const DRAW_MS = 1000;

/** owner -> their minions, the oldest first */
const byOwner = new Map<string, CreatureInstance[]>();
/** owner -> what they attack */
const targets = new Map<string, string>();

const normMap = (map: any): string => String(map || "").replaceAll(".json", "");
const far = (a: Point, b: Point): number => Math.hypot(a.x - b.x, a.y - b.y);

export const standing = (ownerId: string): CreatureInstance[] => (byOwner.get(ownerId) ?? []).filter((c) => c.state !== AIState.DEAD);
setCounter("minions", (player) => standing(String(player.id)).length);
export function* minionIds(): IterableIterator<number> {
  for (const list of byOwner.values()) for (const c of list) yield c.id;
}

/** The player a target is, or belongs to when it is a minion; null for a creature of the world. */
const playerOf = (target: string): string | null => (target.startsWith("c:") ? registry.get(Number(target.slice(2)))?.owner ?? null : target);
/**
 * Whether a duel keeps the caster from this target now, so that their minions do not take it either. A target is kept
 * until it is out of reach: one taken in the moment after a duel, by a later strike of the spell that decided it, would
 * be attacked as soon as that moment is over, with the loser at 1 health.
 */
const keptFrom = (ownerId: string, target: string): boolean => duelShields(ownerId, playerOf(target));

/** The caster attacks someone: so do their minions. `now` one already has a target, only the caster's own target changes it. */
export function noteTarget(ownerId: string, target: string, main: boolean): void {
  if (!byOwner.has(ownerId) || target === ownerId || keptFrom(ownerId, target)) return;
  if (main || !targets.has(ownerId)) targets.set(ownerId, target);
}

/** They all attack someone now, and hit them harder for a while. */
export function command(owner: any, target: string, percent: number, seconds: number, now: number = Date.now()): void {
  const id = String(owner.id);
  if (!byOwner.has(id) || keptFrom(id, target)) return;
  targets.set(id, target);
  for (const c of standing(id)) c.minion!.order = percent > 0 ? { target, percent, until: now + seconds * 1000 } : null;
}

/** What a player's minions attack ("c:" and a creature's id, or a player's id); null when nothing. */
export const minionTarget = (ownerId: string): string | null => targets.get(String(ownerId)) ?? null;

// A duel is over: the minions of the two let go of each other. A target is kept until it is out of reach, so the
// winner's minions would stand by the loser through the moment the two cannot harm each other, and where PvP is open
// attack again once it is over, with the loser at 1 health. What made them stronger against that target ends too.
onDuelOver((aId, bId) => {
  for (const [owner, foe] of [[aId, bId], [bId, aId]] as const) {
    const target = targets.get(owner);
    if (target !== undefined && playerOf(target) === foe) targets.delete(owner);
    for (const c of byOwner.get(owner) ?? []) if (c.minion?.order && playerOf(c.minion.order.target) === foe) c.minion.order = null;
  }
});

// ------------------------------------------------------- coming and going

/** Where around somebody a minion has its place. */
const placeOf = (slot: number, around: Point, px: number): Point => {
  const angle = Math.PI / 2 + slot * 2.4;
  return { x: around.x + Math.cos(angle) * px, y: around.y + Math.sin(angle) * px };
};

/** A spot a minion can stand on: its place, or where its owner stands. */
function groundFor(map: string, slot: number, around: Point, px: number): Point {
  const grid = world!.grid(map), place = placeOf(slot, around, px);
  return !grid || (grid.isWalkable(place.x, place.y) && grid.canTraverse(around, place)) ? place : { x: around.x, y: around.y };
}

/** What a player looks like, as a creature's layers. */
async function looksOf(owner: any): Promise<NpcSpriteLayers> {
  const s = await getPlayerSpriteSheetData("idle_down", owner.equipment || null);
  return {
    body: s.bodySprite, head: s.headSprite, helmet: s.armorHelmetSprite, shoulderguards: s.armorShoulderguardsSprite, neck: s.armorNeckSprite, hands: s.armorHandsSprite,
    chest: s.armorChestSprite, feet: s.armorFeetSprite, legs: s.armorLegsSprite, weapon: s.armorWeaponSprite, offHandWeapon: s.armorOffHandWeaponSprite, belt: s.armorBeltSprite,
    cape: s.armorCapeSprite, wristguards: s.armorWristguardsSprite,
  };
}

/** Calls the minions of a spell. The oldest of the same spell go when there are too many. */
export async function raise(owner: any, spell: SpellData, effect: any, now: number = Date.now(), from?: Point): Promise<CreatureInstance[]> {
  const template = world?.templateNamed(String(effect.creature ?? ""));
  const at = owner?.location?.position, seconds = Number(effect.duration) || 0;
  if (!world || !template || !at || !(seconds > 0)) {
    if (!template) log.warn(`${spell.name} calls ${effect.creature}, and there is no such creature`);
    return [];
  }
  const id = String(owner.id), map = normMap(owner.location.map);
  const look = effect.copy ? await looksOf(owner) : null;
  const reach = template.ranged || effect.stays ? await rangeOf(owner, String(effect.cast)) : 0;
  const joined = Number(effect.uses) > 0 ? takeUp(id, Number(effect.uses), now) : null;
  if (joined && !joined.length) return [];
  const most = Math.max(1, Math.floor(Number(effect.most) || 1)), count = Math.min(most, Math.max(1, Math.floor(Number(effect.count) || 1)));
  // (one made of others is worth a share of all they were)
  const from100 = joined ? joined.reduce((sum, c) => sum + c.maxHealth, 0) : (Number(owner.stats?.total_max_health) || 1) * modifierFactor(owner, "minion_health");
  const health = Math.max(1, Math.round((from100 * (Number(effect.health) || 1)) / 100));
  const strength = joined ? joined.reduce((sum, c) => sum + c.minion!.share * c.minion!.strength, 0) : spellStrength(owner, spell.name);
  const grown = 1 + ((Number(effect.size) || 0) + (joined ? (joined.length - 1) * (Number(effect.grows) || 0) : 0)) / 100;
  const made: CreatureInstance[] = [];
  for (let i = 0; i < count; i++) {
    const same = standing(id).filter((c) => c.minion!.spell === spell.name);
    for (const old of same.slice(0, Math.max(0, same.length - most + 1))) dismiss(old, now);
    const list = byOwner.get(id) ?? [];
    let slot = 0;
    while (list.some((c) => c.minion!.slot === slot)) slot++;
    const spot = from ? { x: from.x, y: from.y } : effect.stays && count === 1 ? { x: at.x, y: at.y } : groundFor(map, slot, at, FOLLOW_PX);
    const c: CreatureInstance = {
      id: nextEntityId(), templateId: template.id, spawnId: 0, poolId: null, map, layerId: layerManager.getPlayerLayer(owner.id), x: spot.x, y: spot.y, dir: at.direction || "down",
      homeX: spot.x, homeY: spot.y, level: Number(owner.stats?.level) || 1, health, maxHealth: health, state: AIState.IDLE, spawnedAt: now, move: null, waitUntil: 0,
      patrolIndex: 0, patrolForward: true, sentX: spot.x, sentY: spot.y, sentDir: at.direction || "down", sentMoving: false, combat: createCombatState(), auras: createAuras(),
      casting: null, abilityStates: new Map(), owner: id,
      minion: {
        spell: spell.name, icon: spell.icon ?? null, cast: String(effect.cast), share: (Number(effect.value) || 0) / 100, strength, until: now + seconds * 1000,
        draws: !!effect.draws, stays: !!effect.stays || !!effect.body || Number(effect.lures) > 0, lures: Number(effect.lures) || 0, luresOwn: !!effect.own, luresAt: 0, body: !!effect.body, reach, slot, look, order: null, nextAttackAt: now + 500, repathAt: 0, open: false, openAt: 0, ...(grown !== 1 ? { grown } : {}),
      },
    };
    byOwner.set(id, [...list, c]);
    registry.add(c);
    world.sync.onSpawn(c);
    made.push(c);
    lure(c, now);
  }
  return made;
}

/** What follows for a player whose body is hurt, and once it is gone; set by spellhits.ts. */
let bodies: { hurt(owner: any, amount: number, from: string, spell: string): void; back(owner: any, spell: string, at: Point & { map: string }): void } | null = null;
export const setBodies = (fn: typeof bodies): void => { bodies = fn; };
/** Damage done to the body of a player is theirs. */
export function bodyHurt(c: CreatureInstance, from: string, amount: number): void {
  const owner = playerCache.get(c.owner!);
  if (owner) bodies?.hurt(owner, amount, from, c.minion!.spell);
}

const LURE_MS = 500, LURED_MS = 1500, BODY_PX = 1500;
/** Creatures in a fight near a minion that lures attack it. */
function lure(c: CreatureInstance, now: number): void {
  const m = c.minion!;
  if (!(m.lures > 0) || now < m.luresAt) return;
  m.luresAt = now + LURE_MS;
  const unit = creatureUnitId(c.id);
  for (const foe of registry.queryRadius(c.map, c.x, c.y, m.lures)) {
    if (foe.owner || foe.remote || foe.state !== AIState.COMBAT || (foe.layerId !== null && foe.layerId !== c.layerId)) continue;
    if (m.luresOwn && foe.combat.threat.victimId !== c.owner && foe.combat.threat.victimId !== unit) continue;
    const { threat } = foe.combat, boss = ((world!.template(foe.templateId)?.flags ?? 0) & CreatureFlags.NO_TAUNT) !== 0;
    // (a body has the threat of who left it)
    world!.combat.drawnBy(foe, unit, m.body && !threat.has(unit) ? threat.threatOf(c.owner!) + 1 : 1, boss ? 0 : LURED_MS, now);
  }
}

/** A minion is gone. */
export function dismiss(c: CreatureInstance, now: number = Date.now(), how?: MinionEnd): void {
  const list = (byOwner.get(c.owner!) ?? []).filter((o) => o !== c);
  if (list.length) byOwner.set(c.owner!, list);
  else {
    byOwner.delete(c.owner!);
    targets.delete(c.owner!);
  }
  if (!registry.get(c.id)) return;
  if (c.minion?.body) {
    const owner = playerCache.get(c.owner!), unit = creatureUnitId(c.id);
    if (owner) {
      bodies?.back(owner, c.minion.spell, { x: c.x, y: c.y, map: c.map });
      // (who attacked the body goes on with who is in it again)
      for (const foe of registry.queryRadius(c.map, c.x, c.y, BODY_PX)) if (!foe.owner && foe.combat.threat.has(unit)) world!.combat.drawnBy(foe, String(owner.id), foe.combat.threat.threatOf(unit), 0, now);
    }
  }
  c.state = AIState.DEAD;
  letDown(c, now);
  world!.combat.removeUnit(creatureUnitId(c.id), now);
  world!.despawn(c.id, now);
  const owner = how && playerCache.get(c.owner!);
  if (owner) ended(owner, c, how);
}

export const dismissAll = (ownerId: string): void => { for (const c of [...(byOwner.get(ownerId) ?? [])]) dismiss(c); };

/** Uses a minion up: of those that do not hold creatures back, the one nearest to what the owner attacks. Where it was. */
export function burst(owner: any): { x: number; y: number } | null {
  const id = String(owner.id), all = standing(id);
  const small = all.filter((c) => !c.minion!.draws);
  const list = small.length ? small : all;
  if (!list.length) return null;
  const at = spotOf(targets.get(id) ?? "") ?? owner.location.position;
  const used = list.reduce((a, b) => (far(b, at) < far(a, at) ? b : a));
  const spot = { x: used.x, y: used.y };
  dismiss(used, Date.now(), "used");
  return spot;
}

/** Those that a spell for small minions can use: all that do not hold creatures back. */
export const smallOnes = (ownerId: string): CreatureInstance[] => standing(ownerId).filter((c) => !c.minion!.draws);

/** Uses up to `most` of them up at once, those with the least time left first. What they were. */
function takeUp(ownerId: string, most: number, now: number): CreatureInstance[] {
  const used = smallOnes(ownerId).sort((a, b) => a.minion!.until - b.minion!.until).slice(0, most);
  for (const c of used) dismiss(c, now);
  return used;
}

// ------------------------------------------------------- what spells and talents make of them

const sameSpell = (a: unknown, b: unknown): boolean => String(a ?? "").toLowerCase() === String(b ?? "").toLowerCase();
/** What talents give the minions of a spell ("minion_trait"). */
export const traitsOf = (owner: any, spell: string, does: string): any[] =>
  talentRules(owner).filter((r) => r.type === "minion_trait" && r.does === does && (!r.spell || sameSpell(r.spell, spell)));

/** Whether another minion of a spell can stand beside those that do. */
export const roomFor = (ownerId: string, spell: string, most: number): boolean => standing(ownerId).filter((c) => sameSpell(c.minion!.spell, spell)).length < most;

/** The minions of a spell stay so much longer. How many there are. */
export function stayLonger(ownerId: string, spell: string, ms: number): number {
  const all = standing(ownerId).filter((c) => sameSpell(c.minion!.spell, spell));
  for (const c of all) c.minion!.until += ms;
  return all.length;
}

/** All of them are beside a target at once. How many. */
export function leapTo(owner: any, target: string, now: number = Date.now()): number {
  const at = spotOf(target), all = at ? standing(String(owner.id)).filter((c) => !c.minion!.stays && !(c.minion!.ridden && c.minion!.ridden.until > now)) : [];
  for (const c of all) {
    const spot = groundFor(c.map, c.minion!.slot, at!, FOLLOW_PX);
    stop(c);
    registry.move(c, spot.x, spot.y);
    c.minion!.nextAttackAt = Math.min(c.minion!.nextAttackAt, now + 200);
  }
  return all.length;
}

/** How large a minion is drawn, next to its creature's own size. */
export const sizeOf = (c: CreatureInstance, now: number = Date.now()): number =>
  (c.minion?.grown ?? 1) * (c.minion?.leads && c.minion.leads.until > now ? c.minion.leads.size : 1);

/** Those who see it get it anew, as it looks now. */
function showAnew(c: CreatureInstance): void {
  world!.sync.onDespawn(c);
  world!.sync.onSpawn(c);
}

/** The minion nearest to its owner leads the others for a time: those near it deal more damage. */
export function promote(owner: any, effect: any, now: number = Date.now()): boolean {
  const at = owner.location?.position, all = smallOnes(String(owner.id));
  if (!at || !all.length) return false;
  const c = all.reduce((a, b) => (far(b, at) < far(a, at) ? b : a)), ms = (Number(effect.duration) || 0) * 1000;
  c.minion!.leads = { value: Number(effect.value) || 0, radius: Number(effect.radius) || 0, size: 1 + (Number(effect.size) || 0) / 100, until: now + ms };
  // (one that is about to go stays for it)
  c.minion!.until = Math.max(c.minion!.until, now + ms);
  showAnew(c);
  return true;
}

/** What those that lead add to the hit of one near them, in percent: the most of them. */
const ledBy = (c: CreatureInstance, all: CreatureInstance[], now: number): number =>
  all.reduce((most, o) => (o !== c && o.minion!.leads && o.minion!.leads.until > now && far(o, c) <= o.minion!.leads.radius ? Math.max(most, o.minion!.leads.value) : most), 0);

/** How much faster one hits for others that are near it, in percent. */
const hurriedBy = (owner: any, c: CreatureInstance, all: CreatureInstance[]): number =>
  talentRules(owner).reduce((sum, r) => {
    if (r.type !== "minion_trait" || r.does !== "near_speed" || !r.spell || sameSpell(r.spell, c.minion!.spell)) return sum;
    return all.some((o) => sameSpell(o.minion!.spell, r.spell) && far(o, c) <= (Number(r.radius) || 0)) ? sum + (Number(r.value) || 0) : sum;
  }, 0);

/** The owner climbs onto the minion of a spell: it is where they are for a time. `by`: the spell that did it, which ends with the minion. */
export function ride(owner: any, spell: string, by: string, seconds: number, now: number = Date.now()): boolean {
  const c = standing(String(owner.id)).find((o) => sameSpell(o.minion!.spell, spell));
  if (!c) return false;
  c.minion!.ridden = { by, until: now + seconds * 1000 };
  c.minion!.until = Math.max(c.minion!.until, c.minion!.ridden.until);
  return true;
}

/** Whoever rides a minion that is gone stands on the ground again. */
function letDown(c: CreatureInstance, now: number): void {
  const ridden = c.minion?.ridden, owner = ridden && ridden.until > now ? playerCache.get(c.owner!) : null;
  if (!owner) return;
  const [on] = modifiersOf(owner, now).filter((m) => sameSpell(m.spell, ridden!.by));
  if (on) endModifier(owner, on.id);
}

// ------------------------------------------------------- what others see in it

/** A minion as a creature sees who it fights. */
export function minionUnit(c: CreatureInstance): PlayerUnit {
  const owner = playerCache.get(c.owner!);
  return {
    id: creatureUnitId(c.id), username: owner?.username ?? "", map: c.map, layerId: c.layerId, x: c.x, y: c.y, dir: c.dir, level: c.level, alive: c.state !== AIState.DEAD,
    gmHidden: false, stealthed: false, casting: false, dodgePct: 0, critPct: 0, critDamagePct: 0, statDamage: 0, armorPct: Number(owner?.stats?.stat_armor) || 0, maxHealth: c.maxHealth,
  };
}

/** Whether players may be fought where a player stands, as it was a moment ago. */
const openFor = new Map<string, { at: number; asked: number; ok: boolean }>();
function standsOpen(p: any, now: number): boolean {
  const id = String(p.id);
  let known = openFor.get(id);
  if (!known) openFor.set(id, (known = { at: 0, asked: 0, ok: false }));
  if (now - known.asked > OPEN_CHECK_MS) {
    known.asked = now;
    if (openFor.size > 5000) for (const [key, k] of openFor) if (now - k.asked > OPEN_COUNTS_MS) openFor.delete(key);
    const entry = known;
    player.isInPvPZone(p.location.map, p.location.position, PVP_BODY).then((ok) => Object.assign(entry, { ok, at: Date.now() })).catch(() => {});
  }
  return known.ok && now - known.at < OPEN_COUNTS_MS;
}

/**
 * Whether a player may harm a minion: as they may harm its owner, where it stands. A duel goes first, as it does for
 * the owner (duels.ts): nobody outside it harms a duelist's minion and a duelist harms nobody else's, nothing is harmed
 * before the duel has begun or just after it, and the two of a running duel harm each other's wherever they stand and
 * though they are of one party.
 */
export function mayHarm(p: any, c: CreatureInstance, now: number = Date.now()): boolean {
  const owner = playerCache.get(c.owner!);
  if (!owner || String(p.id) === c.owner) return false;
  if (duelShields(p.id, c.owner)) return false;
  if (areDueling(String(p.id), c.owner!)) return true;
  return pvpEnabled(owner.username) && !inParty(p, owner.username) && !!c.minion?.open && standsOpen(p, now);
}

setGuarded((p) => standing(String(p.id)).some((c) => c.minion!.draws));
setMinionShield({
  count: (ownerId, of) => (of ? standing(ownerId).filter((c) => sameSpell(c.minion!.spell, of)) : standing(ownerId)).length,
  hurt: (ownerId, amount, from, of) => {
    const all = of ? standing(ownerId).filter((c) => sameSpell(c.minion!.spell, of)) : standing(ownerId);
    // Once the hit has landed: one that dies of it is gone by then.
    setImmediate(() => { for (const c of all) if (c.state !== AIState.DEAD) world?.combat.damageCreature(c, from?.id ?? ownerId, amount / all.length, Date.now(), 1, "spell"); });
  },
});

// ------------------------------------------------------- each tick

/** Where a target stands, while it can be attacked. */
function spotOf(key: string): Point | null {
  if (key.startsWith("c:")) {
    const c = registry.get(Number(key.slice(2)));
    return c && c.state !== AIState.DEAD && c.state !== AIState.EVADING ? c : null;
  }
  const p = playerCache.get(key);
  return p && !p.isDead && !p.isGhost && p.location?.position ? p.location.position : null;
}

function targetFor(owner: any, c: CreatureInstance): { key: string; at: Point } | null {
  const id = String(owner.id), key = targets.get(id);
  if (!key) return null;
  const at = spotOf(key);
  const foe = key.startsWith("c:") ? registry.get(Number(key.slice(2))) : playerCache.get(key);
  const map = normMap(key.startsWith("c:") ? foe?.map : foe?.location?.map);
  if (!at || map !== c.map || far(at, owner.location.position) > TARGET_REACH_PX) {
    targets.delete(id);
    return null;
  }
  return { key, at };
}

function setState(c: CreatureInstance, state: AIState): void {
  if (c.state !== state) c.state = state;
}

/** Walks a minion to a place. */
function goTo(c: CreatureInstance, template: CreatureTemplate, goal: Point, now: number, dtMs: number): void {
  const grid = world!.grid(c.map), speed = chaseSpeedOf(template.move_speed_run || 7);
  if (!grid) {
    // (a map without a grid: straight there)
    const d = far(c, goal), by = Math.min(1, (speed * dtMs) / 1000 / Math.max(1, d));
    c.dir = directionFor(goal.x - c.x, goal.y - c.y, c.dir);
    registry.move(c, c.x + (goal.x - c.x) * by, c.y + (goal.y - c.y) * by);
    c.move = d > 1 ? { path: [goal], index: 0, speed, stuckTicks: 0 } : null;
    return;
  }
  const m = c.minion!;
  const end = c.move?.path.at(-1);
  if (!end || (far(end, goal) > grid.tileW / 2 && now >= m.repathAt)) {
    m.repathAt = now + REPATH_MS;
    if (grid.canTraverse(c, goal)) c.move = { path: [{ x: goal.x, y: goal.y }], index: 0, speed, stuckTicks: 0 };
    else if (!setDestination(c, grid, goal, speed, 1500)) return;
  }
  if (!c.move) return;
  c.move.speed = speed * slowMultiplier(c.auras, now);
  advance(c, grid, dtMs, (x, y) => registry.move(c, x, y));
}

/** One tick of a minion. */
export function tickMinion(c: CreatureInstance, now: number, dtMs: number = TICK_MS): void {
  const m = c.minion!, owner = playerCache.get(c.owner!);
  const at = owner?.location?.position, template = world!.template(c.templateId);
  if (!at || !template || owner.isDead || owner.isGhost || normMap(owner.location.map) !== c.map) return dismiss(c, now);
  if (now >= m.until) return dismiss(c, now, "over");
  const layer = layerManager.getPlayerLayer(owner.id);
  if (layer !== c.layerId) {
    world!.sync.onDespawn(c);
    c.layerId = layer;
    world!.sync.onSpawn(c);
  }
  world!.combat.tickMinionAuras(c, now);
  if ((c.state as AIState) === AIState.DEAD) return;
  if (now - m.openAt > OPEN_CHECK_MS) {
    m.openAt = now;
    if (pvpEnabled(owner.username)) player.isInPvPZone(c.map, { x: c.x, y: c.y, direction: c.dir } as any, PVP_BODY).then((ok) => { m.open = ok && standsOpen(owner, Date.now()); }).catch(() => {});
  }
  if (m.leads && now >= m.leads.until) {
    m.leads = undefined;
    showAnew(c);
  }
  const ridden = !!m.ridden && m.ridden.until > now;
  if (ridden) {
    if (at.x !== c.x || at.y !== c.y) registry.move(c, at.x, at.y);
    c.dir = at.direction || c.dir;
    stop(c);
  }
  if (m.lures > 0 || m.body) {
    lure(c, now);
    return stop(c);
  }
  if (isStunned(c.auras, now)) return stop(c);

  if (!m.stays && far(c, at) > LOST_PX) {
    const spot = groundFor(c.map, m.slot, at, FOLLOW_PX);
    stop(c);
    registry.move(c, spot.x, spot.y);
  }
  const target = targetFor(owner, c);
  if (target) return fight(c, template, owner, target, now, dtMs, ridden || m.stays);
  setState(c, AIState.IDLE);
  if (m.stays || ridden) return stop(c);
  const place = groundFor(c.map, m.slot, at, FOLLOW_PX), away = far(c, place);
  if (away <= PLACED_PX || (!c.move && away <= LEFT_BEHIND_PX)) return stop(c);
  goTo(c, template, place, now, dtMs);
}

function fight(c: CreatureInstance, template: CreatureTemplate, owner: any, target: { key: string; at: Point }, now: number, dtMs: number, stands: boolean): void {
  const m = c.minion!, flies = m.reach > 0, reach = flies ? m.reach : meleeRangePx(template);
  setState(c, AIState.COMBAT);
  const grid = world!.grid(c.map);
  const sees = () => !flies || !grid || grid.lineOfSight(c, target.at);
  if (!stands) {
    const place = placeOf(m.slot, target.at, reach * STAND_SHARE);
    const goal = !grid || (grid.isWalkable(place.x, place.y) && grid.canTraverse(target.at, place)) ? place : target.at;
    // One that hits from afar stands where it is once it can.
    if (flies ? far(c, target.at) > reach * 0.9 || !sees() : far(c, goal) > PLACED_PX) goTo(c, template, goal, now, dtMs);
    else stop(c);
  }
  if (far(c, target.at) > reach || now < m.nextAttackAt || !sees()) return;
  if (!c.move) c.dir = directionFor(target.at.x - c.x, target.at.y - c.y, c.dir);
  const all = standing(c.owner!);
  m.nextAttackAt = now + Math.max(200, (Number(template.attack_speed_ms) || 2000) / Math.max(0.1, modifierFactor(owner, "minion_speed") + hurriedBy(owner, c, all) / 100));
  const order = m.order && m.order.target === target.key && m.order.until > now ? 1 + m.order.percent / 100 : 1;
  const share = m.share * m.strength * order * Math.max(0, 1 + (modifierPercent(owner, "minion_damage") + ledBy(c, all, now)) / 100);
  strike?.(owner, c, target.key, share, flies).then((dealt) => landed(c, owner, target.key, dealt)).catch((error) => log.error(`A hit of ${owner.username}'s minion failed: ${error}`));
}

/** What a hit of a minion brings: health for its owner, and its target's attention. */
function landed(c: CreatureInstance, owner: any, key: string, dealt: number): void {
  if (!(dealt > 0)) return;
  setPlayerCombat(owner, true);
  owner.last_attack = performance.now();
  let back = 0, shared = 0;
  for (const p of passivesOf(owner, "minion_leech")) if (p.who === "minions") shared += Number(p.value) || 0; else back += Number(p.value) || 0;
  if (back > 0) healPlayer(owner, (dealt * back) / 100, owner, subclasses.held(owner)?.passive_name || "minion_leech");
  if (shared > 0) for (const one of standing(c.owner!)) world!.combat.healMinion(one, (dealt * shared) / 100, c.owner!);
  const foe = c.minion!.draws && key.startsWith("c:") ? registry.get(Number(key.slice(2))) : undefined;
  if (!foe || c.state === AIState.DEAD) return;
  const boss = ((world!.template(foe.templateId)?.flags ?? 0) & CreatureFlags.NO_TAUNT) !== 0;
  world!.combat.drawnBy(foe, creatureUnitId(c.id), dealt, boss ? 0 : (Number(world!.template(c.templateId)?.attack_speed_ms) || 2000) + DRAW_MS, Date.now());
}
