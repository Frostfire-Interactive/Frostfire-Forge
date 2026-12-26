import assetCache from "../services/assetCache";
import gameLoop from "../services/gameloop";
import layerManager from "../services/layermanager";
import playerCache from "../services/playermanager";
import { getIconUrl } from "../modules/spriteSheetManager";
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import { forgetCasts, noteWalk } from "../systems/castmemory";
import { combat, getCreature, setOnInterrupted } from "../systems/creatures";
import { callBy, landBy, lastLonger, setOnOver, setOnReadied, spreadBy } from "../systems/aftermath";
import { stayLonger } from "../systems/creatures/minions";
import { copyDot, extendDots, hasHotOf, setOnDotNews, setOnHotOver, type DotInstance } from "../systems/dots";
import { Events } from "../systems/events";
import { setZoneNews } from "../systems/groundaoe";
import { healPlayer } from "../systems/hits";
import { giveModifier } from "../systems/modifiereffects";
import { addReadied, addStacked, carriedBy, extendModifier, hasOf, leftOf, modifiersOf } from "../systems/modifiers";
import { gainResource, spendResource } from "../systems/resources";
import { applyBarrier, broadcastEffectsUpdate, extendVisual } from "../systems/spelleffects";
import { isWhen, type TargetState } from "../systems/spellpower";
import { firstRank } from "../systems/spellranks";
import subclasses from "../systems/subclasses";
import { talentRules } from "../systems/talents";
import { forgetCount } from "../systems/targetstate";
import { broadcastToAOIBestEffort, getPlayersNearPoint } from "./aoi";
import { packetManager } from "./packet_manager";
import { inParty } from "./partystate";
import { readyAgain, sooner } from "./wayback";

// What talents make follow a spell ("spell_then"): on its cast, its hits, its damage over time, an interrupt.

export type Follows = "cast" | "hit" | "crit" | "tick" | "expires" | "interrupts" | "heal" | "several" | "kill" | "ends" | "helps";

/** What some of what follows needs: who it is about, as ties.ts names them, how many were hit, and a heal over time that ran out. */
export interface About { target?: string; count?: number; over?: DotInstance; /** How much of the resource the cast used up. */ used?: number; /** How much a heal in need healed. */ healed?: number; /** Where the minion was that it used up. */ at?: { x: number; y: number } }

/** `state`: of who was hit. `gave`: what this cast gave already, for what is limited for each cast. */
export function followed(caster: any, spell: string, on: Follows, state?: TargetState, gave?: Map<string, number>, about: About = {}): void {
  if (!caster?.stats || caster.isDead || caster.isGhost) return;
  const name = spell.toLowerCase();
  for (const rule of talentRules(caster)) {
    if (rule.type !== "spell_then" || rule.on !== on || String(rule.spell).toLowerCase() !== name) continue;
    if (on === "several" && (about.count ?? 0) < (Number(rule.least) || 1)) continue;
    if (on === "cast" && (about.used ?? 0) < (Number(rule.used) || 0)) continue;
    if (rule.when && !(state && isWhen(state, rule))) continue;
    if (rule.during && !hasOf(caster, String(rule.during))) continue;
    if (Math.random() * 100 >= (Number(rule.chance) || 100)) continue;
    give(caster, rule, gave, about);
  }
}

const quietly = (work: Promise<unknown>): void => { work.catch((error) => log.error(`What follows a spell failed: ${error}`)); };

/** What is left of `value` when a cast gives no more than `most` in all. 0: no limit. */
function within(gave: Map<string, number> | undefined, key: string, value: number, most: number): number {
  if (!(most > 0) || !gave) return value;
  const had = gave.get(key) ?? 0, now = Math.max(0, Math.min(value, most - had));
  gave.set(key, had + now);
  return now;
}

function give(caster: any, rule: any, gave: Map<string, number> | undefined, about: About): void {
  const cast = String(rule.cast ?? ""), most = Number(rule.most) || 0;
  let value = (Number(rule.value) || 0) * (rule.each ? about.used ?? 0 : 1);
  switch (rule.does) {
    case "cooldown": {
      value = within(gave, `cooldown:${cast.toLowerCase()}`, value, most);
      return value > 0 ? quietly(sooner(caster, cast, value)) : undefined;
    }
    case "reset": return quietly(readyAgain(caster, cast));
    case "resource": return gainResource(caster, within(gave, `resource:${String(rule.spell).toLowerCase()}`, value, most));
    case "empties": return void spendResource(caster);
    case "heal": return void healPlayer(caster, ((Number(caster.stats.total_max_health) || 0) * value) / 100, caster, String(rule.spell));
    case "at_least": {
      // (only while it runs)
      const ends = Math.max(0, ...modifiersOf(caster).filter((m) => m.spell.toLowerCase() === cast.toLowerCase()).map((m) => m.expiresAt)), more = extendModifier(caster, cast, ends > 0 ? Date.now() + value * 1000 - ends : 0);
      if (!(more > 0)) return;
      extendVisual(caster, cast, more);
      return broadcastEffectsUpdate(caster);
    }
    case "raises": return callBy(String(caster.id), cast, about.at);
    case "spreads": return spreadBy(String(caster.id), Number(rule.radius) || 0);
    case "longer": {
      if (stayLonger(String(caster.id), cast, value * 1000)) return;
      return lastLonger(caster, cast, value, most > 0 ? most : Infinity);
    }
    case "shield": {
      const on = playerCache.get(String(about.target));
      if (!on || !(Number(about.healed) > 0)) return;
      return quietly(applyBarrier(on, { name: String(rule.spell), icon: iconOf(String(rule.spell)) } as SpellData, Math.round((about.healed! * value) / 100), Number(rule.duration) || 10,
        (p: any) => broadcastToAOIBestEffort(p, packetManager.updateStats({ id: p.id, target: p.id, stats: p.stats })), broadcastEffectsUpdate, caster));
    }
    case "strikes": return landBy(String(caster.id), rule, value / 100, about);
    case "extends": return extendsDot(caster, about.target ?? "", cast, value * 1000);
    case "stat": {
      const duration = rule.ends_with && rule.during ? Math.min(Number(rule.duration) || 0, leftOf(caster, String(rule.during)) / 1000) : rule.duration;
      return quietly(giveModifier(caster, { name: String(rule.spell), icon: iconOf(String(rule.spell)) } as SpellData, { stat: rule.stat, value, duration, most }));
    }
    case "passes": return about.over ? passOnHeal(caster, about.over, about.target!, value / 100, Number(rule.radius) || 0) : undefined;
    case "power": case "cast_time": case "walk": {
      const ready = { spell: cast, gives: rule.does, value: rule.does === "walk" ? 1 : value, radius: 0, alone: 0, targetId: null, left: 1, seconds: Number(rule.duration) || 10, ...(rule.keeps ? { keeps: true } : {}) };
      const look = { icon: getIconUrl(iconOf(String(rule.spell))), particles: null };
      if (rule.does === "power") addStacked(caster, String(rule.spell), ready, most, look);
      else addReadied(caster, String(rule.spell), ready, look);
      return broadcastEffectsUpdate(caster);
    }
  }
}

/** The caster's damage over time of a spell on somebody lasts longer. */
function extendsDot(caster: any, target: string, spell: string, ms: number): void {
  const casterId = String(caster.id), now = Date.now();
  if (target.startsWith("c:")) {
    const creature = getCreature(Number(target.slice(2)));
    if (creature) combat.extend(creature, casterId, "dot", new Set(), ms, false, now, spell);
    return;
  }
  const player = playerCache.get(target);
  if (player && extendDots(player, casterId, ms, false, new Set([spell.toLowerCase()]), now)) broadcastEffectsUpdate(player);
}

/** A caster's damage over time hit: what runs on them may bring their subclass's other spells nearer. */
async function ticksSooner(caster: any): Promise<void> {
  const running = caster ? carriedBy(caster, "ticks_sooner") : [];
  if (!running.length) return;
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  for (const { on, carried } of running) {
    const sub = subclasses.held(caster);
    const theirs = [...(sub?.spells ?? []), ...(sub?.talents?.nodes ?? []).flatMap((n) => n.options.flatMap((o) => o.spells))].map((s) => firstRank(list, s.spell)?.name);
    for (const spell of new Set(theirs)) if (spell && spell !== on.spell) await sooner(caster, spell, carried.value);
  }
}

/** A heal over time that ran its whole time goes on, once, on the one of the caster's party near them who is hurt most. */
function passOnHeal(caster: any, over: DotInstance, from: string, share: number, radius: number): void {
  const at = playerCache.get(from)?.location;
  if (over.passed || !at?.position || !(share > 0)) return;
  const health = (p: any) => (Number(p.stats.health) || 0) / Math.max(1, Number(p.stats.total_max_health) || 1);
  const [next] = getPlayersNearPoint(at.position.x, at.position.y, String(at.map).replaceAll(".json", ""), radius, layerManager.getPlayerLayer(String(caster.id)))
    .filter((p: any) => String(p.id) !== from && (p.id === caster.id || inParty(caster, p.username)) && !p.isDead && !p.isGhost && p.stats && !hasHotOf(p, String(caster.id), over.id))
    .sort((a: any, b: any) => health(a) - health(b));
  if (!next) return;
  const now = Date.now(), damagePerTick = Math.round(over.damagePerTick * share);
  if (damagePerTick < 0) copyDot({ ...over, damagePerTick, nextTickAt: now + over.interval * 1000, expiresAt: now + over.duration * 1000, passed: true }, next);
}

const iconOf = (spell: string): string | null => icons.get(spell.toLowerCase()) ?? null;
/** The icons of spells by name, as they are cast. */
const icons = new Map<string, string | null>();
export const rememberIcon = (spell: SpellData): void => { icons.set(String(spell.name).toLowerCase(), spell.icon ?? null); };

setOnReadied((player, spell) => quietly(readyAgain(player, spell)));
setOnOver((player, spell) => followed(player, spell, "ends"));
setOnDotNews((casterId, spell, news, target) => {
  const caster = playerCache.get(casterId);
  followed(caster, spell, news, undefined, undefined, { target });
  if (news === "tick") quietly(ticksSooner(caster));
});
setOnHotOver((over, target) => followed(playerCache.get(over.casterId), over.spell, "expires", undefined, undefined, { target, over }));
setOnInterrupted((casterId, spell, target) => followed(playerCache.get(casterId), spell, "interrupts", undefined, undefined, { target }));
setZoneNews((zone, caster, state) => followed(caster, zone.spellName, "hit", state, zone.gave));

let walkedAt = performance.now();
const WALK_MS = 250;
gameLoop.addAfterTickHook(() => {
  const now = performance.now(), ms = now - walkedAt;
  if (ms < WALK_MS) return;
  walkedAt = now;
  noteWalk(gameLoop.movingIds(), Math.min(ms, WALK_MS * 4));
});

const forget = ({ player }: any): void => {
  if (!player?.id) return;
  forgetCasts(String(player.id));
  forgetCount(String(player.id));
};
listener.on(Events.PLAYER_LOGOUT, forget);
listener.on(Events.PLAYER_DISCONNECT, forget);
