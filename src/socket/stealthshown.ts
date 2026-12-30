import { getMountSpriteUrl, getPlayerSpriteSheetData } from "../modules/spriteSheetManager";
import { ghosts } from "../cluster/ghosts";
import { poseOf } from "../systems/activities/animations";
import { Events, listener } from "../systems/events";
import { greetContacts, tellContactsOffline } from "./contacts";
import { forgetLook } from "./looks";
import { packetManager } from "./packet_manager";
import { bumpStateRevision, filterPlayersByMap, getAnimationNameForDirection, queueSpawnForReceivers, sendPacket, stateRevision } from "./receiver";

/** Shows everyone that a player went into stealth or came out of it: `isStealth` is set by the caller, before. */
export async function showStealth(currentPlayer: any): Promise<void> {
  ghosts.touch("player", currentPlayer.id);
  const playersInMap = filterPlayersByMap(currentPlayer.location.map);
  const stealthData = {
    id: currentPlayer.id,
    isStealth: currentPlayer.isStealth,
  };
  sendPacket(currentPlayer.wt, packetManager.stealth(stealthData));
  playersInMap.forEach((player) => {
    const stealthData = {
      id: currentPlayer.id,
      isStealth: currentPlayer.isStealth,
    };
    sendPacket(player.wt, packetManager.stealth(stealthData));
  });
  ghosts.relay("player", String(currentPlayer.id), packetManager.stealth(stealthData), false);
  if (currentPlayer.isStealth) {
    // When stealthing, despawn from other players (admins can still see stealthed players)
    playersInMap.forEach((player) => {
      if (player.id === currentPlayer.id) return;
      if (player.isAdmin) return;
      forgetLook(player.wt, String(currentPlayer.id));
      sendPacket(player.wt, packetManager.despawnPlayer(currentPlayer.id as string));
    });
  } else {
    bumpStateRevision();
    const animationName = getAnimationNameForDirection(
      currentPlayer.location.position?.direction || "down",
      !!currentPlayer.moving,
      !!currentPlayer.mounted,
      currentPlayer.mount_type,
      poseOf(currentPlayer)
    );
    const playerSpriteData = await getPlayerSpriteSheetData(animationName, currentPlayer.equipment || null);
    const mountSpriteForBatch = currentPlayer.mount_type ? getMountSpriteUrl(currentPlayer.mount_type) : null;

    let spriteData = null;
    if (playerSpriteData?.bodySprite || playerSpriteData?.headSprite || mountSpriteForBatch) {
      spriteData = {
        mountSprite: mountSpriteForBatch,
        bodySprite: playerSpriteData.bodySprite || null,
        headSprite: playerSpriteData.headSprite || null,
        armorHelmetSprite: playerSpriteData.armorHelmetSprite || null,
        armorShoulderguardsSprite: playerSpriteData.armorShoulderguardsSprite || null,
        armorNeckSprite: playerSpriteData.armorNeckSprite || null,
        armorHandsSprite: playerSpriteData.armorHandsSprite || null,
        armorChestSprite: playerSpriteData.armorChestSprite || null,
        armorFeetSprite: playerSpriteData.armorFeetSprite || null,
        armorLegsSprite: playerSpriteData.armorLegsSprite || null,
        armorWeaponSprite: playerSpriteData.armorWeaponSprite || null, armorOffHandWeaponSprite: playerSpriteData.armorOffHandWeaponSprite || null, armorBeltSprite: playerSpriteData.armorBeltSprite || null, armorCapeSprite: playerSpriteData.armorCapeSprite || null, armorWristguardsSprite: playerSpriteData.armorWristguardsSprite || null,
        animationState: playerSpriteData.animationState,
      };
    }

    const nonAdminPlayers = playersInMap.filter((player) => {
      if (player.id === currentPlayer.id) return false;
      if (player.isAdmin) return false;
      return true;
    });

    queueSpawnForReceivers(currentPlayer, nonAdminPlayers, spriteData);

    for (const player of nonAdminPlayers) {
      const moveXYData = {
        i: currentPlayer.id,
        d: {
          x: Number(currentPlayer.location.position.x),
          y: Number(currentPlayer.location.position.y),
          dr: currentPlayer.location.position.direction
        },
        r: stateRevision(),
        s: currentPlayer.isStealth ? 1 : 0
      };

      if (currentPlayer.location.position?.direction) {
        sendPacket(player.wt, packetManager.moveXY(moveXYData));
      }
    }
  }
  await (currentPlayer.isStealth ? tellContactsOffline(currentPlayer) : greetContacts(currentPlayer));
  listener.emit(Events.PLAYER_STEALTH_CHANGE, { player: currentPlayer, isStealth: currentPlayer.isStealth });
}
