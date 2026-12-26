import log from "../modules/logger";
import player from "../systems/player.ts";
import creatures from "../systems/creatures";
import playerCache from "../services/playermanager";
import { fencedSaves } from "../cluster/ownerepoch";
import { Events } from "../systems/events";
import { listener } from "../modules/event_bus";
import { setting } from "../systems/gamesettings/store";
import { readNpcList } from "../systems/npcStreaming";
import { nearInnkeeper, type LogoutMode } from "../systems/logout";
import { packetManager } from "./packet_manager";
import { forceStopPlayerMovement, releaseDraggedBy, sendPacket } from "./receiver";
import gameLoop from "../services/gameloop";
import { createLogoutFlow, releaseHeld } from "./logoutflow";

/** In combat as the engine counts it everywhere (receiver.ts activity hooks): flagged, or fought by a creature. */
export const inCombat = (p: any): boolean => !!p?.combat || creatures.combat.isInCombatWith(p?.id);

/** Inside an inn, as logout counts it: within the inn logout reach of a visible innkeeper. */
export const nearInn = async (p: any): Promise<boolean> =>
  nearInnkeeper(p, await readNpcList(), setting("logoutInnRange"));

/** Saves where the player stands, as LOGOUT and DISCONNECT always have. */
function saveLeaving(p: any): void {
  if (fencedSaves(p)) {
    void player.saveFenced(p, p.ownerEpoch, null, p.location)
      .catch((error) => log.error(`Fenced save of ${p.username} failed: ${error}`));
  } else {
    player.setLocation(p.id, p.location.map, p.location.position, p);
  }
}

/** The logout itself, once it may happen: the start page (LOGOUT) or the character list (DISCONNECT). */
export function finishLogout(p: any, mode: LogoutMode): void {
  const wt = p?.wt;
  // A connection this node closes after a logout is never held (server.ts onTransportClose).
  p.finishedLogout = true;
  saveLeaving(p);
  if (mode === "logout") {
    player.logout(p.id);
    listener.emit(Events.PLAYER_LOGOUT, { player: p });
  } else {
    player.clearSessionId(p.id);
    releaseDraggedBy(p.id);
  }
  if (wt?.readyState === 1) {
    // Closed only once the client has read it: a close drops what is still under way, and it would see a lost connection.
    wt.sendThenClose(packetManager.logoutDone(mode), 1000, mode === "logout" ? "Player logout" : "Change character")
      .catch((error: unknown) => log.error(`The connection of ${p.username} could not be closed after its logout: ${error}`));
  }
}

export const logoutFlow = createLogoutFlow({
  now: () => Date.now(),
  setting,
  isAdmin: (p) => !!p?.isAdmin,
  inCombat,
  nearInn,
  stop: async (p) => {
    if (p?.moving || gameLoop.isPlayerMoving(p?.id)) await forceStopPlayerMovement(p);
  },
  send: (p, packets) => { if (p?.wt?.readyState === 1) sendPacket(p.wt, packets); },
  notify: (p, message) => { if (p?.wt?.readyState === 1) sendPacket(p.wt, packetManager.notify({ message })); },
  finish: finishLogout,
  packets: { countdown: packetManager.logoutCountdown, cancelled: packetManager.logoutCancelled },
  players: () => Object.values(playerCache.list()),
});

listener.on(Events.SERVER_TICK, () => {
  logoutFlow.tick().catch((error) => log.error(`Logout countdowns could not be checked: ${error}`));
  // A held character leaves once its disconnect hold is over and it is out of combat (server.ts holdOrLeave).
  releaseHeld(Object.values(playerCache.list()), Date.now(), setting("disconnectHoldSeconds") * 1000, inCombat, (p) => {
    log.info(`[Hold] ${p.username} was not taken back and leaves the world`);
    listener.emit("onDisconnect", { id: p.id, reason: "player_left" });
  });
});
