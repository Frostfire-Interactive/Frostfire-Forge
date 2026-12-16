// Experience a player gets outside of a quest: from a kill, an activity or a craft. Added on its own or in the batch of
// what earned it, then shown: the stats held and sent, and a level reached.
import log from "../modules/logger";
import { listener } from "../modules/event_bus";
import type { Batch } from "../services/batch";
import playerCache from "../services/playermanager";
import { broadcastToAOI } from "../socket/aoi";
import { packetManager } from "../socket/packet_manager";
import { STAT_INT_MAX } from "./creatures/remotereward";
import { Events } from "./events";
import playerSystem from "./player";

export interface XpOutcome {
  amount: number;
  /** The level they had. */
  before: number;
  result: { xp: number; level: number; max_xp: number };
}

/** Adds experience to a player of level `before`. Null when there was none to add, or no stats to add it to. */
export async function gainXp(username: string, amount: number, before: number, batch?: Batch): Promise<XpOutcome | null> {
  if (amount <= 0) return null;
  if (!Number.isFinite(amount) || amount > STAT_INT_MAX) {
    log.error(`XP award of ${amount} to ${username} refused: more than the stats table holds`);
    return null;
  }
  const result: any = await playerSystem.increaseXp(username, amount, batch);
  return result && !Array.isArray(result) ? { amount, before, result } : null;
}

function send(wt: any, packets: any[]): void {
  if (!wt?.send || wt.readyState !== 1) return;
  try {
    for (const packet of packets) wt.send(packet);
  } catch {
    // Connection closing.
  }
}

/** Once it is written: holds and sends the stats it made, says the level reached, and shows the amount over `from`, or the player. */
export async function showXp(player: any, gain: XpOutcome, from: { creatureId: number | null }): Promise<void> {
  const { amount, before, result } = gain;
  const fresh = playerCache.get(player.id);
  if (!fresh) return;
  fresh.stats.xp = result.xp;
  fresh.stats.max_xp = result.max_xp;
  const leveled = result.level > before;
  if (leveled) {
    fresh.stats.level = result.level;
    fresh.stats.max_health = playerSystem.getMaxHealthForLevel(result.level);
    fresh.stats.max_stamina = playerSystem.getMaxStaminaForLevel(result.level);
    const synced = await playerSystem.synchronizeStats(fresh.username);
    if (synced) fresh.stats = synced;
    fresh.stats.health = fresh.stats.total_max_health ?? fresh.stats.max_health;
    fresh.stats.stamina = fresh.stats.total_max_stamina ?? fresh.stats.max_stamina;
  }
  playerCache.set(fresh.id, fresh);

  const stats = packetManager.updateStats({ id: fresh.id, target: fresh.id, stats: fresh.stats });
  if (leveled) {
    broadcastToAOI(fresh, stats);
    listener.emit(Events.PLAYER_LEVEL_UP, { player: fresh, level: result.level });
  } else {
    send(fresh.wt, stats);
  }
  send(fresh.wt, packetManager.creatureXp({ creatureId: from.creatureId, amount }));
}
