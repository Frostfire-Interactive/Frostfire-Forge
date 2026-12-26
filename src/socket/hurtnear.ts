import log from "../modules/logger";
import playerCache from "../services/playermanager";
import { Events, listener } from "../systems/events";
import { giveModifier } from "../systems/modifiereffects";
import { passivesOf } from "../systems/spellpower";
import { enemiesNear, foeHealth } from "./spellhits";

// What changes while an enemy low on health is near a player ("hurt_near").

/** How long the stat stays once no such enemy is near (seconds): looked at every second, it does not blink. */
const STAYS_S = 1.6;

export async function lookNear(player: any): Promise<void> {
  const at = player.location?.position;
  if (!at || player.isDead || player.isGhost) return;
  for (const rule of passivesOf(player, "hurt_near")) {
    const near = await enemiesNear(player, at, Number(rule.radius) || 0, String(player.id));
    if (!near.some((foe) => foeHealth(foe) < (Number(rule.threshold) || 0))) continue;
    await giveModifier(player, { name: "Hurt enemy near", icon: null } as unknown as SpellData, { stat: rule.stat, value: rule.value, duration: STAYS_S });
  }
}

listener.on(Events.SERVER_TICK, () => {
  for (const player of Object.values(playerCache.list()) as any[]) {
    if (!passivesOf(player, "hurt_near").length) continue;
    lookNear(player).catch((error) => log.error(`Hurt enemies near ${player.username} were not found: ${error}`));
  }
});
