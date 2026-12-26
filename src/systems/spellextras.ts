import { getSpriteUrl } from "../modules/spriteSheetManager";
import playerCache from "../services/playermanager";
import { creatureKey, helpInNeed } from "./aftermath";
import { combat } from "./creatures";
import type { CreatureInstance } from "./creatures/types";
import { copyDot, dotsBy, dropDot, extendDots, extendHots, getPlayerDots, removeDot } from "./dots";
import { healPlayer, joinShare } from "./hits";
import { giveModifier, takeOff } from "./modifiereffects";
import { addCarried, addReadied, carriedBy, endModifier, extendModifier, holdModifier, isHarmfulModifier, modifiersOf } from "./modifiers";
import { setOnResource } from "./resources";
import { damageTaken } from "./selfstate";
import { applySpellEffects, broadcastEffectsUpdate, cancelEffect, extendSlows, isHostileEffect, registerHostileEffectType, registerSpellEffect, resolveParticleNames, setOnPutOn } from "./spelleffects";
import { rollHeal } from "./spellmath";
import { effectsOf, passivesOf } from "./spellpower";
import { spellsOn } from "./targetstate";
import { extendLinks, extendTies, leftFor, tie, type TieKind } from "./ties";

// The spell effects that work by themselves once they are on somebody (carried by a player, or a tie to who cast them).

const number = (value: unknown): number => Number(value) || 0;

/** Puts what works by itself on a player, with the look of its spell. */
async function carry(target: any, spell: SpellData, effect: any, given: { type: string; value: number; casterId: string; text: string; harms?: boolean; more?: any }): Promise<void> {
  if (!target?.stats) return;
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  if (addCarried(target, spell?.name || given.type, { ...given, seconds: number(effect.duration) }, { icon: getSpriteUrl(spell?.icon), particles })) broadcastEffectsUpdate(target);
}

const casterOf = (caster: any, target: any): string => String(caster?.id ?? target.id);

registerSpellEffect("heal_percent", ({ caster, target, spell, effect }) => {
  healPlayer(target, ((number(target?.stats?.total_max_health) * number(effect.value)) / 100) * (effect.power ?? 1), caster, spell.name);
});

registerSpellEffect("heal_from_damage", ({ caster, target, spell, effect }) => {
  healPlayer(target, ((damageTaken(target, number(effect.duration)) * number(effect.value)) / 100) * (effect.power ?? 1), caster, spell.name);
});

registerSpellEffect("delay_damage", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "delay_damage", value: number(effect.value), casterId: casterOf(caster, target), text: `${number(effect.value)}% of the damage you take comes later`, more: { gone: number(effect.gone), over: number(effect.over) || 1 } }));

registerSpellEffect("share_damage", async ({ caster, target, spell, effect }) => {
  if (effect.with === "party" && target?.stats) joinShare(target, spell.name, casterOf(caster, target));
  await carry(target, spell, effect, { type: "share_damage", value: number(effect.value), casterId: casterOf(caster, target), text: effect.with === "party" ? "Damage taken is shared equally" : effect.with === "caster" ? (number(effect.count) > 0 ? "The next hits land on someone else" : "Hits land on someone else") : `${number(effect.value)}% of the damage you take goes to others`, more: { with: effect.with, ...(effect.of ? { of: String(effect.of) } : {}), ...(number(effect.count) > 0 ? { left: number(effect.count) } : {}) } });
});

registerSpellEffect("rides", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "rides", value: 0, casterId: casterOf(caster, target), text: "You ride your minion" }));

registerSpellEffect("refuse_spell", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "refuse_spell", value: 0, casterId: casterOf(caster, target), text: "The next harmful spell has no effect" }));

registerSpellEffect("saves", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "saves", value: number(effect.value), casterId: casterOf(caster, target), text: `Healed to ${number(effect.value)}% health instead of dying` }));

registerSpellEffect("shares_healing", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "shares_healing", value: number(effect.value), casterId: casterOf(caster, target), text: `${number(effect.value)}% of the healing from the caster also heals party members near you`, more: { radius: number(effect.radius), count: number(effect.count), drained: !!effect.drained } }));

registerSpellEffect("stores_damage", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "stores_damage", value: number(effect.value), casterId: casterOf(caster, target), text: "Stores the damage you take", more: { since: Date.now(), most: number(effect.most), radius: number(effect.radius) } }));

registerSpellEffect("shorter_next", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "shorter_next", value: number(effect.value), casterId: casterOf(caster, target), text: `The next harmful effect is ${number(effect.value)}% shorter` }));

registerSpellEffect("struck", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "struck", value: number(effect.value) * (effect.power ?? 1), casterId: casterOf(caster, target), text: "Whoever strikes gets it back", more: { cast: effect.cast, every: number(effect.every), left: number(effect.count) } }));

registerSpellEffect("mirrors", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "mirrors", value: number(effect.value), casterId: casterOf(caster, target), text: `Attackers take ${number(effect.value)}% of the damage they deal to you`, more: { players: Number(effect.players ?? 100) } }));

registerSpellEffect("binds", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "binds", value: number(effect.value), casterId: casterOf(caster, target), text: `Enemies linked to you take ${number(effect.value)}% of the damage the others take` }));

registerSpellEffect("ticks_sooner", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "ticks_sooner", value: number(effect.value), casterId: casterOf(caster, target), text: "Your damage over time reduces your cooldowns" }));

registerSpellEffect("keeps_going", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "keeps_going", value: number(effect.value), casterId: casterOf(caster, target), text: `Damage taken increases by ${number(effect.value)}% each second`, more: { spell: String(effect.spell ?? ""), since: Date.now() } }));

/** Every harmful effect on the target goes to the caster, who is healed for each. */
registerSpellEffect("takes_over", async ({ caster, target, spell, effect, broadcastStats, broadcastEffects }) => {
  if (!caster?.stats || !target?.stats || target.remote || String(target.id) === String(caster.id)) return;
  const taken = takeOff(target, 100);
  for (const off of taken) {
    const seconds = off.left / 1000;
    if (off.kind === "dot") copyDot(off.dot, caster);
    else if (off.kind === "modifier") for (const c of off.modifier.changes) await giveModifier(caster, { name: off.spell, icon: null } as unknown as SpellData, { stat: c.stat, value: c.value, duration: seconds });
    else await applySpellEffects({ id: null, name: off.spell, icon: null, damage: 0, effects: [{ type: off.kind, value: off.percent, duration: seconds }] } as unknown as SpellData, null, caster, broadcastStats, broadcastEffects);
  }
  if (taken.length) healPlayer(caster, (number(caster.stats.total_max_health) * number(effect.value) * taken.length) / 100, caster, spell.name);
});

registerSpellEffect("heal_below", async ({ caster, target, spell, effect }) => {
  if (!target?.stats) return;
  const heal = Math.round(rollHeal(-number(effect.value), { ...caster?.stats, stat_critical_chance: 0 }, 0).amount * (effect.power ?? 1));
  const before = carriedBy(target, "heal_below").find(({ on }) => on.spell === spell.name)?.carried;
  const second = Math.round((heal * number(effect.second)) / 100);
  const heals = second > 0 && before ? [heal, second] : [heal], hops = number(effect.hops);
  const below = number(effect.below);
  await carry(target, spell, effect, {
    type: "heal_below", value: heal, casterId: casterOf(caster, target), more: { heals, below, splash: effectsOf(spell, "splash"), ...(number(effect.unused) > 0 ? { unused: number(effect.unused) } : {}), ...(hops > 0 ? { hops, reach: number(effect.reach) } : {}) },
    text: heals.length > 1 ? `Heals ${heal} below ${below}% health, and ${second} the next time` : `Heals ${heal} below ${below}% health`,
  });
  helpInNeed(target);
});

registerSpellEffect("afterwards", ({ caster, target, spell, effect }) =>
  carry(target, spell, effect, { type: "afterwards", value: number(effect.value), casterId: casterOf(caster, target), text: "", more: { stat: String(effect.stat), lasts: number(effect.lasts), icon: spell?.icon ?? null } }));

/** Takes up to `count` helpful effects off a player: shields, healing over time, changed stats. `only`: "shield" for those alone. How many went. */
export function dispel(target: any, count: number, now: number = Date.now(), only = ""): number {
  const found = [
    ...(target.barriers ?? []).filter((b: any) => b.amount > 0).map((b: any) => ({ left: b.expiresAt > 0 ? b.expiresAt - now : Infinity, drop: () => cancelEffect(target, b.id) })),
    ...(only ? [] : getPlayerDots(String(target.id)) ?? []).filter((d) => d.damagePerTick < 0 && d.expiresAt > now).map((d) => ({ left: d.expiresAt - now, drop: () => removeDot(target, d.id) })),
    ...(only ? [] : modifiersOf(target, now)).filter((m) => !isHarmfulModifier(m)).map((m) => ({ left: m.expiresAt - now, drop: () => endModifier(target, m.id) })),
  ].sort((a, b) => b.left - a.left).slice(0, Math.max(0, Math.floor(count)));
  for (const e of found) e.drop();
  if (found.length) broadcastEffectsUpdate(target);
  return found.length;
}

registerSpellEffect("dispel", ({ target, effect }) => {
  if (target?.stats) dispel(target, number(effect.count) || 1, Date.now(), String(effect.only ?? ""));
});

/** The caster holds damage over time that was taken off somebody: their next cast of its spell has all of it. */
function bottle(caster: any, spell: SpellData, effect: any, stacks: number): void {
  if (!(stacks > 0)) return;
  addReadied(caster, spell.name, { spell: String(effect.cast), gives: "stacks", value: stacks, most: number(effect.most), radius: 0, alone: 0, targetId: null, left: 1, seconds: number(effect.duration) }, { icon: getSpriteUrl(spell.icon), particles: null });
  broadcastEffectsUpdate(caster);
}

registerSpellEffect("bottles_dots", ({ caster, target, spell, effect }) => {
  if (!caster?.stats || !target?.stats) return;
  const dot = dotsBy(target, String(caster.id)).find((d) => d.id.toLowerCase() === String(effect.cast).toLowerCase());
  if (!dot || !dropDot(target, dot.id)) return;
  broadcastEffectsUpdate(target);
  bottle(caster, spell, effect, dot.stacks);
});

/** The spells a spell's target is under: itself, and what it counts as. */
function putUnder(casterId: string, target: string, spell: SpellData): void {
  const now = Date.now(), under = (name: string, seconds: number) => { if (seconds > 0) tie({ kind: "under", spell: name, casterId, target, value: 0, expiresAt: now + seconds * 1000 }); };
  under(spell.name, leftFor(spell));
  for (const effect of effectsOf(spell, "counts_as")) under(String(effect.cast), number(effect.duration));
}

// ------------------------------------------------------- ties

/** The effects that tie their target to who cast them, and how a tie of each kind reads on it. */
const TIES: Record<string, { kind: TieKind | null; text: (value: number) => string }> = {
  link: { kind: "link", text: (v) => `Takes ${v}% of the damage taken by the caster` },
  debt: { kind: "debt", text: (v) => `Stores ${v}% of the damage taken from the caster` },
  carrier: { kind: "carrier", text: () => "Spreads damage over time" },
  hasten_dots: { kind: "haste", text: (v) => `Damage over time speed increased by ${v}%` },
  mark: { kind: null, text: () => "Marked" },
  sure_crits: { kind: "sure", text: (v) => `The next ${v} hits of the caster are critical` },
  strikes_with: { kind: "cloud", text: () => "Struck when the caster deals damage to it" },
  later: { kind: "later", text: () => "The caster strikes when the time is over" },
  keeps_dots: { kind: "keeps", text: () => "Damage over time does not run out while its caster is near" },
  doll: { kind: "doll", text: (v) => `Takes ${v}% of the damage the caster deals to others` },
};
export const TIE_EFFECTS = Object.keys(TIES);

function tieTo(casterId: string, target: string, spell: SpellData, effect: any): void {
  const { kind } = TIES[effect.type]!;
  if (!kind || !(number(effect.duration) > 0)) return;
  tie({
    kind, spell: spell.name, casterId, target, value: effect.type === "sure_crits" ? number(effect.count) : number(effect.value) * (effect.power ?? 1), expiresAt: Date.now() + number(effect.duration) * 1000,
    more: { spell, ...(kind === "later" ? { cast: String(effect.cast ?? ""), behind: !!effect.behind } : {}), ...(kind === "debt" ? { pot: 0 } : {}), ...(kind === "carrier" || kind === "keeps" ? { radius: number(effect.radius) } : {}), ...(kind === "cloud" ? { cast: String(effect.cast ?? ""), every: number(effect.every) || 1 } : {}) },
  });
}

for (const type of TIE_EFFECTS) {
  // (a mark is as good on a friend)
  if (type !== "mark") registerHostileEffectType(type);
  registerSpellEffect(type, async ({ caster, target, spell, effect }) => {
    if (!caster?.stats || !target?.stats) return;
    tieTo(String(caster.id), String(target.id), spell, effect);
    const value = type === "sure_crits" ? number(effect.count) : Math.round(number(effect.value) * (effect.power ?? 1));
    await carry(target, spell, effect, { type, value, casterId: String(caster.id), harms: type !== "mark" || spell.effects.some((e: any) => e !== effect && isHostileEffect(e)) || number(spell.damage) > 0, text: TIES[type]!.text(value) });
  });
}
registerHostileEffectType("dispel");
registerHostileEffectType("flee");
registerHostileEffectType("bottles_dots");
registerHostileEffectType("command_minions");
registerHostileEffectType("minions_leap");
registerHostileEffectType("extend");

/** What the caster's spells left on a player lasts longer. */
registerSpellEffect("extend", ({ caster, target, effect }) => {
  if (!caster?.stats || !target?.stats) return;
  const casterId = String(caster.id), now = Date.now(), ms = number(effect.value) * 1000;
  if (effect.what === "hot") {
    if (extendHots(target, casterId, ms, !!effect.restart, String(effect.cast ?? ""), now)) broadcastEffectsUpdate(target);
    return;
  }
  if (effect.what === "link") {
    for (const { spell, left } of extendLinks(String(target.id), casterId, ms, !!effect.restart, now)) holdModifier(target, spell, left, now);
    broadcastEffectsUpdate(target);
    return;
  }
  const spells = spellsOn(String(target.id), casterId, dotsBy(target, casterId, now), now);
  if (effect.what !== "slow") extendDots(target, casterId, ms, !!effect.restart, undefined, now);
  if (effect.what !== "dot") extendSlows(target, spells, ms, now);
  if (effect.what === "all") for (const m of modifiersOf(target, now)) if (isHarmfulModifier(m) && spells.has(m.spell.toLowerCase())) extendModifier(target, m.spell, ms, Infinity, now);
  extendTies(String(target.id), casterId, spells, ms, now);
  broadcastEffectsUpdate(target);
});

/** How long the stat of a full resource is given for, and when it is given anew (ms). */
const FULL_S = 15, FULL_AGAIN_MS = 5000;
// What changes while a player holds all of their resource.
setOnResource((player, resource, full) => {
  const has = modifiersOf(player).find((m) => m.spell === resource);
  if (!full) return void (has && endModifier(player, has.id));
  if (has && has.expiresAt - Date.now() > FULL_AGAIN_MS) return;
  for (const rule of passivesOf(player, "full_resource")) void giveModifier(player, { name: resource, icon: null } as unknown as SpellData, { stat: rule.stat, value: rule.value, duration: FULL_S });
});

/** What a player's spell leaves on a creature besides what its auras hold: that it is under the spell, and what ties it. */
export function tieCreature(caster: any, creature: CreatureInstance, spell: SpellData): void {
  if (creature.remote || creature.state === "dead" || creature.state === "evading") return;
  const casterId = String(caster.id), target = creatureKey(creature.id);
  putUnder(casterId, target, spell);
  for (const effect of spell.effects ?? []) {
    if (effect?.type === "bottles_dots") bottle(caster, spell, effect, combat.takeDots(creature, casterId, String(effect.cast)).reduce((sum, d) => sum + d.stacks, 0));
    // (creatures have no shields)
    if (effect?.type === "dispel" && !effect.only) combat.dispel(creature, number(effect.count) || 1);
    if (effect?.type === "extend" && effect.what === "link") {
      for (const { spell: linked, left } of extendLinks(target, casterId, number(effect.value) * 1000, !!effect.restart)) combat.showTie(creature, linked, left, Date.now());
    } else if (effect?.type === "extend") {
      const now = Date.now(), ms = number(effect.value) * 1000;
      const spells = spellsOn(target, casterId, creature.auras.dots.filter((d) => d.casterId === casterId && d.amountPerTick > 0), now);
      combat.extend(creature, casterId, String(effect.what), spells, ms, !!effect.restart, now);
      extendTies(target, casterId, spells, ms, now);
    }
    if (!TIES[effect?.type]) continue;
    tieTo(casterId, target, spell, effect);
    combat.showTie(creature, spell.name, number(effect.duration) * 1000, Date.now());
  }
}

// A player is under a spell of a caster's while something of it lasts.
setOnPutOn((caster, target, spell) => {
  if (!caster?.stats || !target?.stats || caster.isCreature || !playerCache.get(String(caster.id))) return;
  putUnder(String(caster.id), String(target.id), spell);
});
