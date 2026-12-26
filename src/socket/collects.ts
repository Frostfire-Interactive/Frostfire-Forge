import { getIconUrl } from "../modules/spriteSheetManager";
import playerCache from "../services/playermanager";
import { hurtPlayer, setOnDealt } from "../systems/aftermath";
import { getCreature } from "../systems/creatures";
import { setBodies } from "../systems/creatures/minions";
import { getZonesOnMap, inZone, removeZone, type GroundAoeZone } from "../systems/groundaoe";
import { addCarried, endModifier, modifiersOf } from "../systems/modifiers";
import { gainResource } from "../systems/resources";
import { broadcastEffectsUpdate } from "../systems/spelleffects";
import log from "../modules/logger";
import { goTo } from "./displace";

// Areas that hold the resource their caster gathers in them, and the body a player leaves behind for a time.

const spotOf = (target: string): { x: number; y: number } | undefined =>
  target.startsWith("c:") ? getCreature(Number(target.slice(2))) : playerCache.get(target)?.location?.position;

/** Shows the caster how much an area of theirs holds. */
function show(caster: any, zone: GroundAoeZone): void {
  const { held, most } = zone.collects!;
  addCarried(caster, zone.spellName, {
    type: "collects", value: held, casterId: String(caster.id), seconds: Math.max(0, zone.expiresAt - Date.now()) / 1000, text: `${held} of ${most} gathered`, more: {},
  }, { icon: getIconUrl(zone.spell?.icon ?? null), particles: null });
  broadcastEffectsUpdate(caster);
}

setOnDealt((caster, target) => {
  for (const zone of getZonesOnMap(String(caster.location?.map ?? ""))) {
    const holds = zone.collects;
    if (!holds || zone.casterId !== caster.id || holds.held >= holds.most || zone.expiresAt <= Date.now()) continue;
    const at = spotOf(target);
    if (!at || !inZone(zone, at)) continue;
    holds.held++;
    show(caster, zone);
  }
});

/** What a player's spell gave them ends. */
function endSpell(player: any, spell: string): void {
  for (const m of modifiersOf(player).filter((one) => one.spell === spell)) endModifier(player, m.id);
  broadcastEffectsUpdate(player);
}

/** The caster who touches the middle of an area takes what it holds. */
export async function takeFrom(zone: GroundAoeZone): Promise<void> {
  const caster = playerCache.get(zone.casterId), { held, near } = zone.collects!, at = caster?.location?.position;
  if (!(held > 0) || !at || caster.isDead || Math.hypot(at.x - zone.position.x, at.y - zone.position.y) > near || !removeZone(zone.id)) return;
  gainResource(caster, held);
  endSpell(caster, zone.spellName);
}

const plain = (map: unknown): string => String(map ?? "").replaceAll(".json", "");
setBodies({
  hurt: (owner, amount, from, spell) => void hurtPlayer(owner, amount, { id: from, body: true }, spell).catch((error) => log.error(`The body of ${owner.username} could not be hurt: ${error}`)),
  back: (owner, spell, at) => {
    endSpell(owner, spell);
    if (owner.isDead || owner.isGhost || plain(owner.location?.map) !== plain(at.map)) return;
    goTo(owner, at).catch((error) => log.error(`${owner.username} could not go back to their body: ${error}`));
  },
});
