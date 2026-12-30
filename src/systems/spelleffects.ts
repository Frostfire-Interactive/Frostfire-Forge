import playerCache from "../services/playermanager";
import { byAnyCase } from "../modules/lookup";
import * as aoiReverse from "../services/aoiReverseIndex";
import { packetManager } from "../socket/packet_manager";
import assetCache from "../services/assetCache";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { Events, PlayerEffectRemovedEvent, PlayerVanishEvent, PlayerAbsorbtionEvent, PlayerEffectEvent } from "./events";
import { ghosts } from "../cluster/ghosts";
import { inParty as inPartyList } from "../socket/partystate.ts";
import { bodyOfEffect, type Body } from "./bodylook";
import { modifierHarms } from "./modifierstats";
import { addModifier, carriedBy, clearModifiers, endModifier, modifierFactor, modifierFlag } from "./modifiers";
import { setting } from "./gamesettings/store";
import { duelShields, duelStriker, onDuelOver } from "./duels";

type BroadcastStatsFn = (player: any) => void;
type BroadcastEffectsFn = (player: any) => void;

/** `blocked`: the target was immune, so nothing happened to them. */
type SpellEffectResult = { absorb?: number; blocked?: boolean };

type SpellEffectHandler = (params: {
  caster: any;
  target: any;
  spell: SpellData;
  effect: SpellEffect;
  broadcastStats: BroadcastStatsFn;
  broadcastEffects: BroadcastEffectsFn;
}) => SpellEffectResult | void | Promise<SpellEffectResult | void>;

interface BarrierInstance {
  id: string;
  spell: string;
  amount: number;
  duration: number;
  expiresAt: number;
  token: number;
  particles: Particle[] | null;
  icon: string | null;
  /** What happens once damage has used it up ("on_break" effects). */
  breaks?: SpellEffect[];
  /** The share of what it takes that goes back to the attacker, in percent. */
  returns?: number;
}

// Lightweight visual-only effect (no gameplay impact, just particles and a changed body)
interface VisualEffectInstance {
  body: Body | null;
  id: string;
  spell: string;
  duration: number;
  expiresAt: number;
  token: number;
  particles: Particle[] | null;
  icon: string | null;
}

const handlers: Record<string, SpellEffectHandler> = Object.create(null);

export function registerSpellEffect(type: string, handler: SpellEffectHandler) {
  handlers[type] = handler;
}

// Effect types that are harmful and may only be cast on hostile targets
const hostileEffectTypes = new Set<string>([
  "damage_over_time", "interrupt", "stun", "slow", "chain", "strikes", "spread_dots", "detonate", "echo", "push",
]);

export function registerHostileEffectType(type: string) {
  hostileEffectTypes.add(type);
}

export function spellHasHostileEffects(spell: SpellData): boolean {
  if (!spell || !Array.isArray(spell.effects)) return false;
  // (the strikes of a spell that heals are heals)
  const heals = Number(spell.damage) < 0;
  return spell.effects.some((e) => isHostileEffect(e) && !(heals && e.type === "strikes"));
}

/** Whether an effect harms who it is put on: by its type, and a change of a stat by which way it goes. */
export const isHostileEffect = (effect: any): boolean =>
  !!effect && (effect.type === "modifier" ? !effect.who && modifierHarms(effect.stat, effect.value)
    // (made ready against one target: the spell marks an enemy)
    : effect.type === "ready_spell" ? effect.same_target === true
    // (nobody steps behind a friend, or into their place)
    // (what lasts longer for the good of its target)
    : effect.type === "extend" ? effect.what !== "hot"
    : effect.type === "step" ? effect.to === "behind" || effect.to === "swap" : hostileEffectTypes.has(effect.type));

// Additional buff/debuff bar payload sources (e.g. DoTs) merged into getEffectsPayload
type EffectsPayloadProvider = (player: any) => any[];
const effectsPayloadProviders: EffectsPayloadProvider[] = [];

export function registerEffectsPayloadProvider(provider: EffectsPayloadProvider) {
  effectsPayloadProviders.push(provider);
}

function getBarriers(player: any): BarrierInstance[] {
  if (!Array.isArray(player.barriers)) player.barriers = [];
  return player.barriers;
}

function getVisuals(player: any): VisualEffectInstance[] {
  if (!Array.isArray(player.visualEffects)) player.visualEffects = [];
  return player.visualEffects;
}

function recomputeAbsorbtion(player: any) {
  if (!player?.stats) return;
  const total = getBarriers(player).reduce((sum, b) => sum + Math.max(0, b.amount), 0);
  player.stats.absorbtion = total;
}

// Resolve comma-separated particle names against the particle cache
async function resolveParticleNames(targetParticles: string | undefined): Promise<Particle[] | null> {
  if (!targetParticles) return null;
  const particleCache = await assetCache.get("particles") as Particle[] | null;
  if (!particleCache || particleCache.length === 0) return null;
  const names = targetParticles.split(",").map((n) => n.trim()).filter(Boolean);
  if (names.length === 0) return null;
  const resolved = names
    .map((name) => byAnyCase(particleCache, name))
    .filter((p): p is Particle => p != null);
  return resolved.length > 0 ? resolved : null;
}

export { resolveParticleNames };

// Client buff-bar payload: only timed barriers (with an active timer) are shown.
export function getEffectsPayload(player: any) {
  const now = Date.now();
  const payload = getBarriers(player)
    .filter((b) => b.amount > 0 && b.expiresAt > 0)
    .map((b) => ({
      id: b.id,
      spell: b.spell,
      kind: "barrier",
      duration: b.duration,
      remaining: Math.max(0, Math.ceil((b.expiresAt - now) / 1000)),
      amount: Math.max(0, Math.floor(b.amount)),
      icon: b.icon || null,
      particles: b.particles || null,
    })) as any[];
  for (const provider of effectsPayloadProviders) {
    try {
      const extra = provider(player);
      if (Array.isArray(extra) && extra.length > 0) payload.push(...extra);
    } catch (e) {
      log.error(`Effects payload provider failed: ${e}`);
    }
  }
  return payload;
}

const effectExpiries = new WeakMap<object, Map<string, number>>();

export function getEffectsState(player: any, now: number = Date.now()): any[] {
  const known = effectExpiries.get(player);
  const kept = new Map<string, number>();
  const state = getEffectsPayload(player).map((effect) => {
    if (typeof effect?.remaining !== "number") return effect;
    const key = `${effect.kind ?? ""}:${effect.id}`;
    const seen = known?.get(key);
    const reading = now + effect.remaining * 1000;
    // An effect run out but not yet removed reads 0 on every scan: keep its time rather than follow the clock.
    const expiresAt = seen !== undefined && (effect.remaining <= 0 || Math.abs(reading - seen) < 1000) ? seen : reading;
    kept.set(key, expiresAt);
    const { remaining: _remaining, ...rest } = effect;
    return { ...rest, expiresAt };
  });
  effectExpiries.set(player, kept);
  return state;
}

// Cluster mode: a mirror's effects (from getEffectsState) as the client payload, counted down on this node's clock.
export function mirrorEffectsPayload(effects: any, now: number = Date.now()): any[] {
  if (!Array.isArray(effects)) return [];
  return effects.map((effect) => {
    if (typeof effect?.expiresAt !== "number") return effect;
    const { expiresAt, ...rest } = effect;
    return { ...rest, remaining: Math.max(0, Math.ceil((expiresAt - now) / 1000)) };
  });
}

export function broadcastEffectsUpdate(player: any) {
  if (!player?.id) return;
  const packets = packetManager.effects({ id: player.id, effects: getEffectsPayload(player) });
  for (const playerId of aoiReverse.getViewers(player.id)) {
    const p = playerCache.get(playerId);
    if (!p || p.id === player.id) continue;
    // Vanished players' effects are only visible to admins and party
    if (player.isVanished && !p.isAdmin && !inPartyList(p, player.username)) continue;
    if (p?.wt?.readyState === 1) {
      try {
        packets.forEach((pk: any) => p.wt.send(pk));
      } catch (e) {
        log.error(`Failed to send effects update: ${e}`);
      }
    }
  }
  // Always send to the player themselves
  if (player.wt?.readyState === 1) {
    try { packets.forEach((pk: any) => player.wt.send(pk)); } catch (e) { log.error(`Failed to send effects update: ${e}`); }
  }
  if (!player.remote && !player.isVanished) ghosts.relay("player", String(player.id), packets, false);
}

/** Told of a shield that damage used up and that something was to come of; set by the socket side. */
let onBarrierBroken: ((player: any, barrier: { spell: string; breaks: SpellEffect[] }) => void) | null = null;
export const setOnBarrierBroken = (fn: typeof onBarrierBroken): void => { onBarrierBroken = fn; };

export function consumeBarrier(player: any, damage: number, onReturn?: (amount: number, spell: string) => void): number {
  if (!player?.stats || damage <= 0) return 0;
  const list = getBarriers(player);
  if (list.length === 0) {
    const legacy = Math.min(player.stats.absorbtion || 0, damage);
    player.stats.absorbtion = (player.stats.absorbtion || 0) - legacy;
    return legacy;
  }
  list.sort((a, b) => (a.expiresAt || Infinity) - (b.expiresAt || Infinity));
  let remaining = damage;
  let absorbed = 0;
  for (const b of list) {
    if (remaining <= 0) break;
    const take = Math.min(b.amount, remaining);
    b.amount -= take;
    remaining -= take;
    absorbed += take;
    if (b.returns && take > 0) onReturn?.((take * b.returns) / 100, b.spell);
  }
  player.barriers = list.filter((b) => b.amount > 0);
  for (const b of list) {
    if (b.amount > 0 || !b.breaks?.length) continue;
    // Once the hit that broke it has landed.
    const { spell, breaks } = b;
    setImmediate(() => onBarrierBroken?.(player, { spell, breaks }));
  }
  recomputeAbsorbtion(player);
  return absorbed;
}

export function clearBarriers(player: any) {
  player.barriers = [];
  if (player.stats) player.stats.absorbtion = 0;
}

let visualToken = 0;

async function applyVisualEffect(
  player: any,
  spellName: string,
  durationSec: number,
  resolveParticles: SpellEffect | null,
  broadcastEffects: BroadcastEffectsFn,
  iconUrl: string | null = null
) {
  if (!player?.stats) return;
  const durationMs = durationSec > 0 ? durationSec * 1000 : 0;
  if (durationMs <= 0) return;
  const expiresAt = Date.now() + durationMs;
  const token = ++visualToken;

  const particles = resolveParticles?.target_particles
    ? await resolveParticleNames(resolveParticles.target_particles)
    : null;

  const list = getVisuals(player);
  const existing = list.find((v) => v.id === `visual:${spellName}`);
  if (existing) {
    existing.duration = durationSec;
    existing.expiresAt = expiresAt;
    existing.token = token;
    existing.particles = particles;
    existing.body = bodyOfEffect(resolveParticles);
    existing.icon = iconUrl;
  } else {
    list.push({
      body: bodyOfEffect(resolveParticles),
      id: `visual:${spellName}`,
      spell: spellName,
      duration: durationSec,
      expiresAt,
      token,
      particles,
      icon: iconUrl,
    });
  }

  broadcastEffects(player);

  setTimeout(() => {
    const fresh = playerCache.get(player.id);
    if (!fresh) return;
    const arr = getVisuals(fresh);
    const idx = arr.findIndex((v) => v.id === `visual:${spellName}` && v.token === token);
    if (idx === -1) return;
    arr.splice(idx, 1);
    broadcastEffects(fresh);
  }, durationMs);
}

registerSpellEffect("visual", async ({ target, spell, effect, broadcastEffects }) => {
  if (!target?.stats) return;
  const durationSec = effect.duration && effect.duration > 0 ? effect.duration : 0;
  if (durationSec <= 0) return;
  await applyVisualEffect(target, spell?.name || "visual", durationSec, effect, broadcastEffects, getSpriteUrl(spell.icon));
});

/** `by`: who put it on them (a player's id), where that is known. */
const playerStuns = new Map<string, Array<{ id: string; spell: string; duration: number; expiresAt: number; token: number; particles: Particle[] | null; icon: string | null; by?: string }>>();
let stunToken = 0;

function getStuns(player: any) {
  const key = String(player.id);
  if (!playerStuns.has(key)) playerStuns.set(key, []);
  return playerStuns.get(key)!;
}

export function isStunned(player: any, now: number = Date.now()): boolean {
  return !!player?.stunnedUntil && player.stunnedUntil > now;
}

/** What a stun leaves on a player, under the changed stats: it is saved, handed over and ended with them. */
const STUN_IMMUNITY = "stun_immunity";
/** The buff bar shows it once the stun is over. */
export const hiddenWhileStunned = (player: any, id: string, now: number): boolean => id === `modifier:${STUN_IMMUNITY}` && isStunned(player, now);

/** "Immune" over a player, for them and for whoever tried. */
function showImmune(caster: any, target: any): void {
  const packets = packetManager.creatureCombatText({ creatureId: 0, targetId: target.id, sourceId: caster?.id ?? "", kind: "immune", amount: 0 });
  for (const who of new Set([caster, target])) {
    if (who?.wt?.readyState !== 1) continue;
    try { packets.forEach((pk: any) => who.wt.send(pk)); } catch (e) { log.error(`Failed to show an immunity: ${e}`); }
  }
}

type StunMovementHandler = (target: any) => void | Promise<void>;
let stunMovementHandler: StunMovementHandler | null = null;
export function setStunMovementHandler(fn: StunMovementHandler) {
  stunMovementHandler = fn;
}

registerSpellEffect("stun", async ({ caster, target, spell, effect, broadcastEffects }) => {
  if (!target?.stats) return;
  const durationSec = effect.duration && effect.duration > 0 ? effect.duration : 0;
  if (durationSec <= 0) return;
  if (modifierFlag(target, "no_stun")) {
    showImmune(caster, target);
    return { blocked: true };
  }
  // From the first moment of a stun on, so that no other one can make it longer or follow at once.
  const immuneSec = setting("stunImmunitySeconds");
  if (immuneSec > 0) addModifier(target, STUN_IMMUNITY, { stat: "no_stun", value: 1, seconds: durationSec + immuneSec }, { icon: getSpriteUrl(spell?.icon), particles: null });

  const spellName = spell?.name || "stun";
  const id = `stun:${spellName}`;
  const token = ++stunToken;
  const expiresAt = Date.now() + durationSec * 1000;
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  // (the duel may have been decided or have ended while that was looked up: what it took off must not come back)
  if (duelShields(caster?.id, target.id)) return { blocked: true };

  const list = getStuns(target);
  const existing = list.find((s) => s.id === id);
  if (existing) {
    existing.duration = durationSec;
    existing.expiresAt = expiresAt;
    existing.token = token;
    if (particles) existing.particles = particles;
    existing.icon = getSpriteUrl(spell.icon);
  } else {
    list.push({ id, spell: spellName, duration: durationSec, expiresAt, token, particles, icon: getSpriteUrl(spell.icon) });
  }
  list.find((s) => s.id === id)!.by = casterIdOf(caster);

  // Update the hard-CC flag on the player; the longest stun wins
  const maxExpiry = Math.max(...list.map((s) => s.expiresAt));
  target.stunnedUntil = Math.max(target.stunnedUntil || 0, maxExpiry);

  broadcastEffects(target);

  // Force in-progress movement to stop server-side (don't wait for a client ABORT)
  if (stunMovementHandler) {
    try {
      await stunMovementHandler(target);
    } catch (e) {
      log.error(`stunMovementHandler failed: ${e}`);
    }
  }

  listener.emit(Events.PLAYER_STUNNED, { caster: caster || target, target, spellName, duration: durationSec });

  if (canInterrupt(target)) {
    listener.emit(Events.SPELL_INTERRUPTED, { player: target });
  }

  // Grey out the hotbar while stunned (same visual as interrupt lockout)
  if (target.wt?.readyState === 1) {
    try {
      packetManager.spellLockout({ duration: durationSec }).forEach((pk: any) => target.wt.send(pk));
    } catch (e) { /* ignore */ }
  }

  setTimeout(() => {
    const fresh = playerCache.get(target.id);
    if (fresh && dropStun(fresh, id, token)) broadcastEffects(fresh);
  }, durationSec * 1000);
});

/** Takes a stun off (the one `token` started, when given), and what it held with it. */
function dropStun(player: any, id: string, token?: number): boolean {
  const arr = getStuns(player);
  const idx = arr.findIndex((s) => s.id === id && (token === undefined || s.token === token));
  if (idx === -1) return false;
  const [gone] = arr.splice(idx, 1);
  player.stunnedUntil = arr.length > 0 ? Math.max(...arr.map((s) => s.expiresAt)) : 0;
  listener.emit(Events.PLAYER_DEBUFF_REMOVED, { player, effectId: id, effectType: "stun", spellName: gone!.spell } as PlayerEffectRemovedEvent);
  // Update lockout to match remaining stun time, or clear it
  if (player.wt?.readyState === 1) {
    try {
      const remaining = player.stunnedUntil ? Math.max(0, Math.ceil((player.stunnedUntil - Date.now()) / 1000)) : 0;
      packetManager.spellLockout({ duration: remaining }).forEach((pk: any) => player.wt.send(pk));
    } catch (e) { /* ignore */ }
  }
  return true;
}

function dropSlow(player: any, id: string, token?: number): boolean {
  const arr = getSlows(player);
  const idx = arr.findIndex((s) => s.id === id && (token === undefined || s.token === token));
  if (idx === -1) return false;
  const [gone] = arr.splice(idx, 1);
  const strongest = arr.length > 0 ? Math.max(...arr.map((s) => s.slowPercent)) : 0;
  player.slowPercent = strongest;
  player.slowMultiplier = 1 - strongest / 100;
  listener.emit(Events.PLAYER_DEBUFF_REMOVED, { player, effectId: id, effectType: "slow", spellName: gone!.spell } as PlayerEffectRemovedEvent);
  return true;
}

/** Harmful effects taken off before their time. Whoever calls shows the change. */
export const dropDebuff = {
  list: (player: any, kind: "stun" | "slow"): { id: string; expiresAt: number }[] => [...(kind === "stun" ? getStuns(player) : getSlows(player))],
  one: (player: any, kind: "stun" | "slow", id: string): boolean => (kind === "stun" ? dropStun(player, id) : dropSlow(player, id)),
  all: (player: any, kind: "stun" | "slow"): boolean => dropDebuff.list(player, kind).filter((e) => dropDebuff.one(player, kind, e.id)).length > 0,
};

/** Who put an effect on somebody, as it is kept with the effect: nobody when a player did it to themselves or it has no caster. */
const casterIdOf = (caster: any): string | undefined => (caster?.id === undefined || caster.id === null ? undefined : String(caster.id));

// A duel is over: the stuns and slows its two players left on each other go with it, as their damage over time does
// (dots.ts). The winner is not held where they stand, and the loser does not limp away from a fight that is done.
onDuelOver((aId, bId) => {
  for (const [targetId, casterId] of [[aId, bId], [bId, aId]]) {
    const target = playerCache.get(targetId);
    if (!target) continue;
    let changed = false;
    for (const kind of ["stun", "slow"] as const) {
      const theirs = (kind === "stun" ? getStuns(target) : getSlows(target)).filter((e) => e.by !== undefined && duelStriker(e.by) === casterId);
      for (const e of theirs) if (dropDebuff.one(target, kind, e.id)) changed = true;
    }
    if (changed) broadcastEffectsUpdate(target);
  }
});

/** Slows of these spells on a player last `ms` longer. Whoever calls shows the change. */
export function extendSlows(player: any, spells: ReadonlySet<string>, ms: number, now: number = Date.now()): boolean {
  const theirs = getSlows(player).filter((s) => s.expiresAt > now && spells.has(String(s.spell).toLowerCase()));
  for (const s of theirs) Object.assign(s, { expiresAt: s.expiresAt + ms, token: ++slowToken });
  endLater(String(player.id), theirs.map((s) => ({ ...s })), dropSlow);
  return theirs.length > 0;
}

/** The look a spell gives a player lasts `ms` longer. Whoever calls shows the change. */
export function extendVisual(player: any, spell: string, ms: number, now: number = Date.now()): void {
  const look = getVisuals(player).find((v) => v.expiresAt > now && String(v.spell).toLowerCase() === spell.toLowerCase());
  if (!look) return;
  look.expiresAt += ms;
  look.token = ++visualToken;
  endLater(String(player.id), [{ ...look }], (fresh, id, token) => {
    const at = getVisuals(fresh).findIndex((v) => v.id === id && v.token === token);
    if (at !== -1) getVisuals(fresh).splice(at, 1);
    return at !== -1;
  });
}

/** Effects brought back at a login or taken over from another node have no timer of their own: this ends them. */
function endLater(playerId: string, entries: Array<any>, drop: (player: any, id: string, token?: number) => boolean): void {
  for (const e of entries) {
    setTimeout(() => {
      const fresh = playerCache.get(playerId);
      if (fresh && drop(fresh, e.id, e.token)) broadcastEffectsUpdate(fresh);
    }, Math.max(0, e.expiresAt - Date.now()));
  }
}

// Stun payload provider: shows active stuns as debuffs in the EFFECTS packet
registerEffectsPayloadProvider((player: any) => {
  const now = Date.now();
  return getStuns(player)
    .filter((s) => s.expiresAt > 0 && s.expiresAt > now)
    .map((s) => ({
      id: s.id,
      spell: s.spell,
      duration: s.duration,
      remaining: Math.max(0, Math.ceil((s.expiresAt - now) / 1000)),
      icon: s.icon || null,
      particles: s.particles || null,
      isDebuff: true,
    }));
});

// Export for clearing stuns on death/disconnect
export function clearStuns(playerId: string | number) {
  playerStuns.delete(String(playerId));
}

export function getStunsForPlayer(playerId: string): Array<any> | undefined {
  return playerStuns.get(playerId);
}

export function setStunsForPlayer(playerId: string, stuns: Array<any>) {
  if (stuns.length === 0) {
    playerStuns.delete(playerId);
  } else {
    for (const s of stuns) s.token = ++stunToken;
    playerStuns.set(playerId, stuns);
    endLater(playerId, stuns, dropStun);
  }
}

const playerVanishes = new Map<string, Array<{ id: string; spell: string; duration: number; expiresAt: number; token: number; particles: Particle[] | null; icon: string | null }>>();
let vanishToken = 0;

function getVanishes(player: any) {
  const key = String(player.id);
  if (!playerVanishes.has(key)) playerVanishes.set(key, []);
  return playerVanishes.get(key)!;
}

registerSpellEffect("vanish", async ({ target, spell, effect, broadcastEffects }) => {
  if (!target?.stats || modifierFlag(target, "no_hide")) return;
  const durationSec = effect.duration ? Number(effect.duration) : 0;
  const isPermanent = durationSec <= 0;

  const spellName = spell?.name || "vanish";
  const id = `vanish:${spellName}`;
  const token = ++vanishToken;
  const expiresAt = isPermanent ? Number.MAX_SAFE_INTEGER : Date.now() + durationSec * 1000;
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;

  const list = getVanishes(target);
  const existing = list.find((v) => v.id === id);
  if (existing) {
    existing.duration = durationSec;
    existing.expiresAt = expiresAt;
    existing.token = token;
    if (particles) existing.particles = particles;
    existing.icon = getSpriteUrl(spell.icon);
  } else {
    list.push({ id, spell: spellName, duration: durationSec, expiresAt, token, particles, icon: getSpriteUrl(spell.icon) });
  }

  target.isVanished = true;

  broadcastEffects(target);

  listener.emit(Events.PLAYER_VANISH, { player: target, vanished: true, spellName } as PlayerVanishEvent);

  if (!isPermanent) {
    setTimeout(() => {
      const fresh = playerCache.get(target.id);
      if (!fresh) return;
      const arr = getVanishes(fresh);
      const idx = arr.findIndex((v) => v.id === id && v.token === token);
      if (idx === -1) return;
      arr.splice(idx, 1);
      fresh.isVanished = arr.length > 0;
      if (!fresh.isVanished) {
        listener.emit(Events.PLAYER_VANISH, { player: fresh, vanished: false, spellName } as PlayerVanishEvent);
        if (onVanishRemoved) onVanishRemoved(fresh);
      }
      broadcastEffects(fresh);
    }, durationSec * 1000);
  }
});

registerEffectsPayloadProvider((player: any) => {
  const now = Date.now();
  return getVanishes(player)
    .filter((v) => v.expiresAt > 0 && v.expiresAt > now)
    .map((v) => ({
      id: v.id,
      spell: v.spell,
      duration: v.duration,
      remaining: Math.max(0, Math.ceil((v.expiresAt - now) / 1000)),
      icon: v.icon || null,
      particles: v.particles || null,
      isDebuff: false,
    }));
});

export function clearVanishes(playerId: string | number) {
  playerVanishes.delete(String(playerId));
}

export function getVanishedEffectId(player: any): string | null {
  const vanishes = getVanishes(player);
  return vanishes.length > 0 ? vanishes[0].id : null;
}

let onVanishRemoved: ((player: any) => void | Promise<void>) | null = null;
export function setVanishRemovedHandler(fn: (player: any) => void | Promise<void>) {
  onVanishRemoved = fn;
}

// Remove a buff from all effect stores by ID. Used for right-click buff removal.
export function cancelEffect(player: any, effectId: string): boolean {
  if (!player) return false;
  let removed = false;

  // Barriers
  const barriers = getBarriers(player);
  const bIdx = barriers.findIndex((b) => b.id === effectId);
  if (bIdx !== -1) {
    barriers.splice(bIdx, 1);
    recomputeAbsorbtion(player);
    removed = true;
  }

  // Visual effects
  const visuals = getVisuals(player);
  const vIdx = visuals.findIndex((v) => v.id === effectId);
  if (vIdx !== -1) { visuals.splice(vIdx, 1); removed = true; }

  if (dropStun(player, effectId) || dropSlow(player, effectId) || endModifier(player, effectId)) removed = true;

  // Vanishes
  const vanishes = getVanishes(player);
  const vaIdx = vanishes.findIndex((v) => v.id === effectId);
  if (vaIdx !== -1) {
    vanishes.splice(vaIdx, 1);
    const wasVanished = player.isVanished;
    player.isVanished = vanishes.length > 0;
    if (wasVanished && !player.isVanished) {
      listener.emit(Events.PLAYER_VANISH, { player, vanished: false, spellName: effectId } as PlayerVanishEvent);
      if (onVanishRemoved) onVanishRemoved(player);
    }
    removed = true;
  }

  // What the spell only showed goes with what it did.
  if (removed) {
    const spell = effectId.slice(effectId.indexOf(":") + 1);
    player.visualEffects = visuals.filter((v) => v.spell !== spell);
  }
  return removed;
}

const playerSlows = new Map<string, Array<{ id: string; spell: string; duration: number; slowPercent: number; expiresAt: number; token: number; particles: Particle[] | null; icon: string | null; by?: string }>>();
let slowToken = 0;

function getSlows(player: any) {
  const key = String(player.id);
  if (!playerSlows.has(key)) playerSlows.set(key, []);
  return playerSlows.get(key)!;
}

registerSpellEffect("slow", async ({ caster, target, spell, effect, broadcastEffects }) => {
  if (!target?.stats || modifierFlag(target, "no_slow")) return;
  const durationSec = effect.duration && effect.duration > 0 ? effect.duration : 0;
  const slowPercent = Math.min(99, Math.floor((Number(effect.value) || 1) * modifierFactor(target, "slow_taken")));
  if (slowPercent < 1) return;
  if (durationSec <= 0) return;

  const spellName = spell?.name || "slow";
  const id = `slow:${spellName}`;
  // (one that adds up starts from what is there)
  const had = Number(effect.most) > 0 ? getSlows(target).find((s) => s.id === id && s.expiresAt > Date.now())?.slowPercent ?? 0 : 0;
  const token = ++slowToken;
  const expiresAt = Date.now() + durationSec * 1000;
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  // (the duel may have been decided or have ended while that was looked up: what it took off must not come back)
  if (duelShields(caster?.id, target.id)) return { blocked: true };

  const list = getSlows(target);
  const existing = list.find((s) => s.id === id);
  if (existing) {
    existing.duration = durationSec;
    existing.slowPercent = had > 0 ? Math.max(had, Math.min(Number(effect.most), had + slowPercent)) : slowPercent;
    existing.expiresAt = expiresAt;
    existing.token = token;
    if (particles) existing.particles = particles;
    existing.icon = getSpriteUrl(spell.icon);
  } else {
    list.push({ id, spell: spellName, duration: durationSec, slowPercent, expiresAt, token, particles, icon: getSpriteUrl(spell.icon) });
  }
  list.find((s) => s.id === id)!.by = casterIdOf(caster);

  // Strongest slow wins for the movement multiplier
  const strongest = Math.max(...list.map((s) => s.slowPercent));
  target.slowPercent = strongest;
  target.slowMultiplier = 1 - strongest / 100;

  broadcastEffects(target);

  setTimeout(() => {
    const fresh = playerCache.get(target.id);
    if (fresh && dropSlow(fresh, id, token)) broadcastEffects(fresh);
  }, durationSec * 1000);
});

registerEffectsPayloadProvider((player: any) => {
  const now = Date.now();
  return getSlows(player)
    .filter((s) => s.expiresAt > 0 && s.expiresAt > now)
    .map((s) => ({
      id: s.id,
      spell: s.spell,
      kind: "slow",
      duration: s.duration,
      remaining: Math.max(0, Math.ceil((s.expiresAt - now) / 1000)),
      value: s.slowPercent,
      icon: s.icon || null,
      particles: s.particles || null,
      isDebuff: true,
    }));
});

export function clearSlows(playerId: string | number) {
  playerSlows.delete(String(playerId));
}

export function getSlowsForPlayer(playerId: string): Array<any> | undefined {
  return playerSlows.get(playerId);
}

export function setSlowsForPlayer(playerId: string, slows: Array<any>) {
  if (slows.length === 0) {
    playerSlows.delete(playerId);
  } else {
    for (const s of slows) s.token = ++slowToken;
    playerSlows.set(playerId, slows);
    endLater(playerId, slows, dropSlow);
  }
}

registerEffectsPayloadProvider((player: any) => {
  const now = Date.now();
  return getVisuals(player)
    .filter((v) => v.expiresAt > 0 && v.expiresAt > now)
    .map((v) => ({
      id: v.id,
      spell: v.spell,
      duration: v.duration,
      remaining: Math.max(0, Math.ceil((v.expiresAt - now) / 1000)),
      icon: v.icon || null,
      particles: v.particles || null,
      ...(v.body ? { body: v.body } : {}),
      isVisual: true,
      // (another one each time the spell lands, so that each hit is seen)
      hit: v.expiresAt,
    }));
});

let barrierToken = 0;

export async function applyBarrier(
  player: any,
  spell: SpellData,
  amount: number,
  durationSec: number,
  broadcastStats: BroadcastStatsFn,
  broadcastEffects: BroadcastEffectsFn,
  caster: any,
) {
  if (!player?.stats) return;
  const cap = player.stats.total_max_health || player.stats.max_health || amount;
  const cappedAmount = Math.min(cap, amount);

  const spellName = spell?.name || "absorbtion";
  const effect = Array.isArray(spell?.effects)
    ? spell.effects.find((e: SpellEffect) => e.type === "absorbtion")
    : null;
  const resolvedParticles = await resolveParticleNames(effect?.target_particles);
  const broken = (Array.isArray(spell?.effects) ? spell.effects : []).filter((e) => e?.type === "on_break");
  const breaks = broken.length ? broken : undefined;
  const returns = (Array.isArray(spell?.effects) ? spell.effects : []).reduce((sum, e) => sum + (e?.type === "returns" ? Number(e.value) || 0 : 0), 0) || undefined;

  const list = getBarriers(player);
  const token = ++barrierToken;
  const durationMs = durationSec > 0 ? durationSec * 1000 : 0;
  const expiresAt = durationMs > 0 ? Date.now() + durationMs : 0;

  const existing = list.find((b) => b.id === spellName);
  if (existing) {
    existing.amount = cappedAmount;
    existing.duration = durationSec;
    existing.expiresAt = expiresAt;
    existing.token = token;
    existing.particles = resolvedParticles;
    existing.icon = getSpriteUrl(spell.icon);
    existing.breaks = breaks;
    existing.returns = returns;
  } else {
    list.push({ id: spellName, spell: spellName, amount: cappedAmount, duration: durationSec, expiresAt, token, particles: resolvedParticles, icon: getSpriteUrl(spell.icon), ...(breaks ? { breaks } : {}), ...(returns ? { returns } : {}) });
  }

  recomputeAbsorbtion(player);
  broadcastEffects(player);
  // The new total in the stats too: party frames and other players' bars read it from there, not from the effects.
  broadcastStats(player);

  listener.emit(Events.PLAYER_ABSORBTION, { caster: caster || player, target: player, spellName, amount: cappedAmount, duration: durationSec } as PlayerAbsorbtionEvent);

  if (durationMs > 0) {
    setTimeout(() => {
      const fresh = playerCache.get(player.id);
      if (!fresh) return;
      const arr = getBarriers(fresh);
      // A recast bumps the token; a consumed barrier is already gone.
      const idx = arr.findIndex((b) => b.id === spellName && b.token === token);
      if (idx === -1) return;
      arr.splice(idx, 1);
      recomputeAbsorbtion(fresh);
      broadcastEffects(fresh);
      broadcastStats(fresh);
      listener.emit(Events.PLAYER_BUFF_REMOVED, { player: fresh, effectId: spellName, effectType: "absorbtion", spellName } as PlayerEffectRemovedEvent);
    }, durationMs);
  }
}

/** Told of a spell whose effects are put on a player; set by spellextras.ts. */
let onPutOn: ((caster: any, target: any, spell: SpellData) => void) | null = null;
export const setOnPutOn = (fn: typeof onPutOn): void => { onPutOn = fn; };

/** Whether a stun or an interrupt ends what a player is casting: a spell they walk with as well, though no step ends that one. */
export const canInterrupt = (player: any): boolean => !!player?.casting && (!!player.interruptableSpell || (player.walkingCastId !== undefined && player.walkingCastId === player.castId));

export async function applySpellEffects(
  spell: SpellData,
  caster: any,
  target: any,
  broadcastStats: BroadcastStatsFn,
  broadcastEffects: BroadcastEffectsFn
): Promise<SpellEffectResult> {
  const result: SpellEffectResult = {};
  if (!spell || !Array.isArray(spell.effects) || spell.effects.length === 0) return result;
  // A duel keeps out what has no part in it, whichever way the spell came (a cast that was on its way when the duel
  // began or ended, another server node, an area): what its hit may not do, what it would leave may not either (duels.ts).
  if (caster && target && duelShields(caster.id, target.id, Number(spell.damage) > 0 || spellHasHostileEffects(spell))) return result;
  onPutOn?.(caster, target, spell);
  // The next harm on who is ready for it is shorter: once, whatever the spell leaves.
  const ready = spellHasHostileEffects(spell) ? carriedBy(target, "shorter_next")[0] : undefined;
  if (ready) endModifier(target, ready.on.id);
  const lasts = ready ? Math.max(0, 1 - ready.carried.value / 100) : 1;
  // (a heal in need may be used up at once, and ends what the spell gives for carrying it: that has to be there)
  const inTurn = [...spell.effects].sort((a, b) => Number(a?.type === "heal_below") - Number(b?.type === "heal_below"));
  for (const given of inTurn) {
    if (!given || !given.type) continue;
    const effect = lasts !== 1 && Number(given.duration) > 0 && isHostileEffect(given) ? { ...given, duration: Number(given.duration) * lasts } : given;
    const handler = handlers[effect.type];
    if (!handler) continue;
    try {
      const r = await handler({ caster, target, spell, effect, broadcastStats, broadcastEffects });
      if (r && typeof r.absorb === "number") {
        result.absorb = (result.absorb || 0) + r.absorb;
      }
      // (what an immune target shrugged off was never put on them)
      if (r?.blocked) continue;
      if (isHostileEffect(effect)) {
        listener.emit(Events.PLAYER_DEBUFF_ADDED, { caster: caster || target, target, spellName: spell?.name || "", effectType: effect.type, effect } as PlayerEffectEvent);
      } else {
        listener.emit(Events.PLAYER_BUFF_ADDED, { caster: caster || target, target, spellName: spell?.name || "", effectType: effect.type, effect } as PlayerEffectEvent);
      }
    } catch (e) {
      log.error(`Spell effect handler '${effect.type}' failed: ${e}`);
    }
  }
  return result;
}

registerSpellEffect("absorbtion", ({ caster, target, spell, effect, broadcastStats, broadcastEffects }) => {
  if (!target?.stats) return;
  const value = Math.floor((Number(effect.value) || 0) * (effect.power ?? 1));
  if (value <= 0) return;

  const durationSec = effect.duration && effect.duration > 0 ? effect.duration : 0;
  applyBarrier(target, spell, value, durationSec, broadcastStats, broadcastEffects, caster);

  return { absorb: value };
});

export default { canInterrupt, clearModifiers, registerSpellEffect, applySpellEffects, consumeBarrier, clearBarriers, clearStuns, clearSlows, clearVanishes, cancelEffect, setVanishRemovedHandler, getVanishedEffectId, getEffectsPayload, registerEffectsPayloadProvider, registerHostileEffectType, spellHasHostileEffects, broadcastEffectsUpdate, isStunned, setStunMovementHandler };
