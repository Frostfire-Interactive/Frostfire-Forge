/** Health and mana go out by datagram, which can be lost, and whoever is at rest gets no later one to put it right.
 * So once a player's pools stand still, they are told once more, reliably. */

/** The pools last confirmed over each connection's player. Forgotten when they move again. */
const confirmed = new WeakMap<object, string>();

const poolsOf = (stats: any): string => `${stats.health}/${stats.total_max_health}/${stats.mana}/${stats.total_max_mana}`;

/** The player's pools changed, or were told by datagram: what was confirmed no longer counts. */
export function poolsMoved(player: any): void {
  if (player?.wt) confirmed.delete(player.wt);
}

/** At a tick in which the pools did not change: true, once, when they are still to be confirmed. */
export function poolsToConfirm(player: any): boolean {
  if (!player?.wt || player.wt.readyState !== 1 || !player.stats) return false;
  const pools = poolsOf(player.stats);
  if (confirmed.get(player.wt) === pools) return false;
  confirmed.set(player.wt, pools);
  return true;
}
