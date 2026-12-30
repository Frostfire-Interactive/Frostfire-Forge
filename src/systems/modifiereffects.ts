import { listener } from "../modules/event_bus";
import { getSpriteUrl } from "../modules/spriteSheetManager";
import log from "../modules/logger";
import { Events } from "./events";
import { broadcastEffectsUpdate, cancelEffect, dropDebuff, getVanishedEffectId, hiddenWhileStunned, registerEffectsPayloadProvider, registerSpellEffect, resolveParticleNames } from "./spelleffects";
import playerCache from "../services/playermanager";
import { duelStriker, onDuelOver } from "./duels";
import { addGuard, addModifier, addReadied, endHarmBy, endModifier, isHarmfulModifier, modifierFlag, modifierLines, modifiersOf, setOnModifiersEnded, touchesSheet, type ModifierInstance } from "./modifiers";
import { rollHeal } from "./spellmath";
import { forTarget } from "./spellpower";
import { dotDebuffs, dropDot, type DotInstance } from "./dots";
import { endOwed } from "./aftermath";
import { untie } from "./ties";

// The spell effects that change a player for a time (modifier, heal_when_hit) or take such things off (cleanse).

/** Works a player's stats out anew; set by the receiver. */
let statsChanged: ((player: any) => void | Promise<void>) | null = null;
export const setOnModifierStats = (fn: typeof statsChanged): void => { statsChanged = fn; };

const restat = (player: any): void => {
  Promise.resolve(statsChanged?.(player)).catch((error) => log.error(`The stats of ${player?.username} could not be worked out after an effect: ${error}`));
};

setOnModifiersEnded((player, ended, sheet) => {
  for (const m of ended) {
    const harmful = isHarmfulModifier(m);
    listener.emit(harmful ? Events.PLAYER_DEBUFF_REMOVED : Events.PLAYER_BUFF_REMOVED, { player, effectId: m.id, effectType: "modifier", spellName: m.spell } as any);
  }
  if (sheet) restat(player);
  broadcastEffectsUpdate(player);
  endOwed(player, ended);
});

/** Stops a player who is held to the spot, and ends the cast of one who cannot cast; set by the receiver. */
let onHeld: ((player: any, stat: "no_move" | "no_cast") => void | Promise<void>) | null = null;
export const setOnHeld = (fn: typeof onHeld): void => { onHeld = fn; };

/** Puts one stat change of a spell on a player. `by`: the player whose cast at them put it there (modifiers.ts ModifierChange). */
export async function giveModifier(target: any, spell: SpellData, effect: any, by?: string): Promise<void> {
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  const m = addModifier(target, spell?.name || "modifier", { stat: String(effect.stat ?? ""), value: Number(effect.value) || 0, seconds: Number(effect.duration) || 0, most: Number(effect.most) || 0, by }, { icon: getSpriteUrl(spell?.icon), particles });
  if (!m) return;
  if (touchesSheet(m)) restat(target);
  // (who can no longer hide is seen at once)
  if (effect.stat === "no_hide") for (let id = getVanishedEffectId(target); id; id = getVanishedEffectId(target)) cancelEffect(target, id);
  broadcastEffectsUpdate(target);
  if ((effect.stat === "no_move" || effect.stat === "no_cast") && modifierFlag(target, effect.stat)) await onHeld?.(target, effect.stat);
}

registerSpellEffect("modifier", async ({ caster, target, spell, effect }) => {
  // (what is for the caster was given when the spell was let go: releaseCast in spellhits.ts, or is by groundaoe.ts)
  if (!target?.stats || !forTarget(spell, effect)) return;
  // Whose cast it was is kept with the change when it is somebody else's: the end of a duel goes by it.
  const by = caster?.id !== undefined && caster.id !== null && String(caster.id) !== String(target.id) ? String(caster.id) : undefined;
  await giveModifier(target, spell, effect, by);
});

// A duel is over: the harmful stat changes its two players put on each other go with it (less armor, more damage
// taken, less healing), as their damage over time, stuns and slows do. A stat change did not say who cast it, since a
// modifier is kept per spell: it does now (ModifierChange.by), and only what the opponent put on is taken off. So
// does what shows on them of the opponent's ties (a link, a debt, a strike that waits): the ties themselves are
// ended in aftermath.ts.
onDuelOver((aId, bId) => {
  for (const [targetId, casterId] of [[aId, bId], [bId, aId]]) {
    const target = playerCache.get(targetId);
    if (target) endHarmBy(target, (by) => duelStriker(by) === casterId);
  }
});

/** Makes the caster's next casts of a spell better. `targetId`: who the spell that does it was cast on. */
export async function giveReadied(caster: any, spell: SpellData, effect: any, targetId?: string): Promise<void> {
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  const count = Math.floor(Number(effect.count) || 0);
  const given = addReadied(caster, spell?.name || "ready_spell", {
    spell: String(effect.cast ?? ""), gives: effect.gives, value: Number(effect.value) || 0, radius: Number(effect.radius) || 0, alone: Number(effect.alone) || 0,
    targetId: effect.same_target ? targetId ?? null : null, left: count > 0 ? count : null, seconds: Number(effect.duration) || 0,
  }, { icon: getSpriteUrl(spell?.icon), particles });
  if (given) broadcastEffectsUpdate(caster);
}

registerSpellEffect("heal_when_hit", async ({ caster, target, spell, effect }) => {
  if (!target?.stats) return;
  const particles = effect.target_particles ? await resolveParticleNames(effect.target_particles) : null;
  const heal = Math.round(rollHeal(-(Number(effect.value) || 0), { ...caster?.stats, stat_critical_chance: 0 }, 0).amount * (effect.power ?? 1));
  addGuard(target, spell?.name || "heal_when_hit", { heal, hits: Number(effect.count) || 1, seconds: Number(effect.duration) || 0, casterId: String(caster?.id ?? target.id) }, { icon: getSpriteUrl(spell?.icon), particles });
  broadcastEffectsUpdate(target);
});

/** A harmful effect that was taken off a player: what it was, for who gets it instead. */
export type TakenOff =
  | { kind: "dot"; left: number; spell: string; dot: DotInstance }
  | { kind: "stun" | "slow"; left: number; spell: string; percent: number }
  | { kind: "modifier"; left: number; spell: string; modifier: ModifierInstance };

/** Takes up to `count` harmful effects off a player, those with the longest left first. `only`: of one kind. How many went. */
export const cleanse = (target: any, count: number, now: number = Date.now(), only = ""): number => takeOff(target, count, now, only).length;

/** The same; answers what they were. */
export function takeOff(target: any, count: number, now: number = Date.now(), only = ""): TakenOff[] {
  const wanted = (kind: string) => only === "" || only === kind;
  const found: { off: TakenOff; drop: () => unknown }[] = [
    ...(wanted("dot") ? dotDebuffs(target) : []).filter((d) => !((d.sealedUntil ?? 0) > now)).map((d) => ({ off: { kind: "dot" as const, left: d.expiresAt - now, spell: d.spell, dot: { ...d } }, drop: () => dropDot(target, d.id) })),
    ...(["stun", "slow"] as const).filter(wanted).flatMap((kind) => dropDebuff.list(target, kind).map((e) => ({
      off: { kind, left: e.expiresAt - now, spell: String((e as any).spell), percent: Number((e as any).slowPercent) || 0 }, drop: () => dropDebuff.one(target, kind, e.id),
    }))),
    ...(wanted("modifier") ? modifiersOf(target, now) : []).filter(isHarmfulModifier).map((m) => ({ off: { kind: "modifier" as const, left: m.expiresAt - now, spell: m.spell, modifier: { ...m } }, drop: () => endModifier(target, m.id) })),
  ];
  const taken = found.filter((e) => e.off.left > 0).sort((a, b) => b.off.left - a.off.left).slice(0, Math.max(0, Math.floor(count)));
  for (const e of taken) {
    e.drop();
    untie(String(target.id), e.off.spell);
  }
  if (taken.length) broadcastEffectsUpdate(target);
  return taken.map((e) => e.off);
}

/** Whether a cleanse has to come before the spell's healing: that is stronger with it, or what it takes off goes to an enemy. */
const comesFirst = (effect: any): boolean => effect?.type === "cleanse" && effect.who !== "caster" && (Number(effect.stronger) > 0 || Number(effect.throws) > 0);

/** The cleanses of a spell that its healing waits for. `spell`: what is left of it to do, `times`: what its healing is multiplied by. */
export function cleanseFirst(target: any, spell: SpellData): { spell: SpellData; times: number; thrown: { off: TakenOff; within: number }[] } {
  const first = (Array.isArray(spell?.effects) ? spell.effects : []).filter(comesFirst);
  if (!first.length || !target?.stats || target.remote) return { spell, times: 1, thrown: [] };
  let times = 1;
  const thrown: { off: TakenOff; within: number }[] = [];
  for (const effect of first) {
    const taken = takeOff(target, Number(effect.count) || 1, Date.now(), String(effect.only ?? ""));
    if (taken.length) times *= 1 + (Number(effect.stronger) || 0) / 100;
    if (Number(effect.throws) > 0) thrown.push(...taken.map((off) => ({ off, within: Number(effect.throws) })));
  }
  return { spell: { ...spell, effects: spell.effects!.filter((e) => !comesFirst(e)) }, times, thrown };
}

registerSpellEffect("cleanse", ({ target, effect }) => {
  // (what is for the caster was done when the spell was let go)
  if (target?.stats && effect.who !== "caster") cleanse(target, Number(effect.count) || 1, Date.now(), String(effect.only ?? ""));
});

registerEffectsPayloadProvider((player: any) => {
  const now = Date.now(), rooted = modifierFlag(player, "no_move", now);
  return modifiersOf(player, now).filter((m) => !hiddenWhileStunned(player, m.id, now)).map((m) => {
    const pace = m.changes.filter((c) => c.stat === "move_speed" && c.expiresAt > now).reduce((sum, c) => sum + c.value, 0);
    return {
      id: m.id,
      spell: m.spell,
      kind: "modifier",
      duration: m.duration,
      remaining: Math.max(0, Math.ceil((m.expiresAt - now) / 1000)),
      icon: m.icon || null,
      particles: m.particles || null,
      isDebuff: isHarmfulModifier(m),
      description: modifierLines(m, now),
      ...(pace ? { speed: Math.max(0.1, 1 + pace / 100) } : {}),
      ...(m.changes.some((c) => c.stat === "no_stop" && c.expiresAt > now) ? { charging: true } : {}),
      ...(rooted && m.changes.some((c) => c.stat === "no_move" && c.expiresAt > now) ? { rooted: true } : {}),
    };
  });
});
