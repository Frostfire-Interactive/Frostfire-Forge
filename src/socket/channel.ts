import log from "../modules/logger";
import playerCache from "../services/playermanager";
import { modifierFlag } from "../systems/modifiers";
import { isStunned } from "../systems/spelleffects";
import { effectOf } from "../systems/spellpower";
import { broadcastCastToAOI } from "./aoi";
import { packetManager } from "./packet_manager";
import { bumpStateRevision, sendPositionAnimation, stateRevision } from "./receiver";

// A spell that lands again and again while its caster keeps casting it ("channel"). Its first hit came with the cast.

const SHORTEST_S = 0.2;
/** How often a caster who holds on to a target goes after it (ms). */
const ALONG_MS = 200;

/** How often such a spell lands after its first hit, and how far apart (ms). */
export function landings(effect: { duration?: unknown; interval?: unknown }): { times: number; every: number } {
  const every = Math.max(SHORTEST_S, Number(effect.interval) || 0.5);
  return { times: Math.floor((Number(effect.duration) || 0) / every + 1e-6), every: every * 1000 };
}

async function pose(caster: any, casting: boolean): Promise<void> {
  bumpStateRevision();
  await sendPositionAnimation(caster.wt, caster.location.position?.direction || "down", caster.moving || false, false, caster.mount_type || "unicorn", undefined, stateRevision(), casting);
}

/** Keeps casting. `land`: one more hit; false when there is nothing left to hit. `along`: goes with the target, several times between two hits. An interrupt, a stun or a step ends it, as it does a cast. */
export async function channel(caster: any, spell: SpellData, land: () => Promise<boolean>, along?: () => Promise<unknown>): Promise<void> {
  const effect = effectOf(spell, "channel");
  const live = playerCache.get(caster.id);
  if (!effect || !live || live.casting || live.isDead || live.isGhost || isStunned(live) || modifierFlag(live, "no_cast")) return;
  const { times, every } = landings(effect);
  if (times < 1) return;

  const castId = (live.castId || 0) + 1;
  const both = new Set([caster, live]);
  // (its cooldown runs already: an end before its time gives nothing back)
  for (const p of both) Object.assign(p, { casting: true, castId, interruptableSpell: !spell.can_move, castingSpellId: undefined, castingSpell: spell.name, walkingCastId: spell.can_move ? castId : undefined });
  const goesOn = (): boolean => {
    const now = playerCache.get(caster.id);
    return !!now?.casting && now.castId === castId && !now.isDead && !now.isGhost;
  };
  await pose(live, true);
  broadcastCastToAOI(live, packetManager.castSpell({ id: live.id, spell: spell.name, time: (times * every) / 1000 }));

  let done = true;
  for (let i = 0; i < times && done; i++) {
    const steps = along ? Math.max(1, Math.round(every / ALONG_MS)) : 1;
    for (let s = 0; s < steps; s++) {
      await new Promise((resolve) => setTimeout(resolve, every / steps));
      if (!goesOn()) return;
      await along?.();
    }
    if (!goesOn()) return;
    try { done = await land(); } catch (error) {
      log.error(`${spell.name} could not go on: ${error}`);
      done = false;
    }
  }
  if (!goesOn()) return;
  for (const p of new Set([caster, playerCache.get(caster.id)])) p.casting = false;
  if (!done) broadcastCastToAOI(live, packetManager.castSpell({ id: live.id, spell: "failed", time: 1 }));
  await pose(live, false);
}
