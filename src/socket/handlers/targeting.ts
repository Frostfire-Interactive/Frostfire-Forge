import AOI_CONFIG from "../../config/aoi.json";
import creatures from "../../systems/creatures";
import player from "../../systems/player.ts";
import playerCache from "../../services/playermanager.ts";
import { bareMap, mirrorPlayers } from "../../cluster/mirrors";
import { packetManager } from "../packet_manager";
import { pickFromPartyFrame, pickPlayerAt } from "../../systems/playerpick";
import { fightablePlayers, PVP_BODY } from "../../systems/pvpzone";
import { PROFILE, currentTargetMap, getAnimationData, getAnimationNameForDirection, inspectOnOwner, inspectPlayerData, isQuestRateLimited, prof, sendPacket, withMirrors } from "../receiver";
import type { PacketContext } from "./context";

// Packet handlers moved from receiver.ts's packetReceiver switch (phase 6, Task 1). The case bodies are unchanged.

export const handles: ReadonlySet<string> = new Set(["SELECTPLAYER", "TARGETCLOSEST", "INSPECTPLAYER"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "SELECTPLAYER": {
        if (!currentPlayer) return;
        const location = data as unknown as LocationData;
        const cache = playerCache.list();

        // Players of neighbouring nodes (mirrors) on this map can be picked too.
        const players = Object.values(cache).filter(
          (p) => p.location.map === currentPlayer.location.map
        );
        for (const mirror of mirrorPlayers.values()) {
          if (bareMap(mirror.location?.map) === bareMap(currentPlayer.location.map)) players.push(mirror);
        }

        const pickRange = (data as any)?.touch === true ? 49 : 35;
        const pickX = Math.floor(Number(location.x));
        const pickY = Math.floor(Number(location.y));
        const visible = (p: any) => !p.isDead && !(p.isGhost && p.ghostTeleportPending) && !(p.isStealth && !currentPlayer.isAdmin);
        const shown = players.filter(visible);
        // A party frame clicked names its member: the clicker for their own frame, a player shown on this map, or one
        // in the clicker's party on any map at any distance; otherwise the selection is cleared.
        const byName = typeof (data as any)?.username === "string";
        const selectedPlayer: any = byName
          ? pickFromPartyFrame(shown, Object.values(cache).filter(visible), (data as any).username, currentPlayer)
          : pickPlayerAt(shown, pickX, pickY, pickRange, currentPlayer.id);

        if (!selectedPlayer) {
          if (byName) {
            currentPlayer.selectedPlayerId = null;
            sendPacket(wt, packetManager.selectPlayer({ id: wt.data.id, data: null }));
            break;
          }
          // Clicking only a corpse or a hidden player clears the selection.
          if (pickPlayerAt(players, pickX, pickY, pickRange, currentPlayer.id)) {
            currentPlayer.selectedPlayerId = null;
            sendPacket(wt, packetManager.selectPlayer({ id: wt.data.id, data: null }));
          }
          break;
        }
        // The AOI keeps the selected player visible past the visibility cap.
        currentPlayer.selectedPlayerId = selectedPlayer.id;
        const selectPlayerData: Record<string, unknown> = {
          id: selectedPlayer.id,
          username: selectedPlayer.username,
          stats: selectedPlayer.stats,
        };
        // Picked by name, they may not be loaded for the clicker: their sprites draw the target frame's portrait.
        if (byName) selectPlayerData.sprites = await getAnimationData(getAnimationNameForDirection("down", false), selectedPlayer.id);
        sendPacket(wt, packetManager.selectPlayer(selectPlayerData));
        break;
      }

      case "TARGETCLOSEST": {
        if (!currentPlayer) return;

        const TARGETING_RANGE = (AOI_CONFIG as any).DEFAULT_RADIUS ?? 1000;
        const CONE_ANGLE = 90; // 90 degree cone (45 degrees on each side of facing direction)

        const _tcT0 = PROFILE ? performance.now() : 0;

        const playersInRange = withMirrors(
          wt,
          TARGETING_RANGE,
          currentPlayer.location.map
        ).filter((p) => !p.isStealth && !p.isDead && !(p.isGhost && p.ghostTeleportPending) && p.id !== currentPlayer.id);

        const _tcT1 = PROFILE ? performance.now() : 0;

        // Tab cycles on from what the client has targeted (a click or Escape never reaches the server);
        // an older client that says nothing cycles from the last Tab pick.
        const told = (data as any)?.current;
        const clientSaid = typeof told === "string" && told.length <= 64;
        const currentTargetId = clientSaid ? told || null : currentTargetMap.get(currentPlayer.id) || null;

        // Find next player target using cone-based directional targeting with cycling
        // Players are a tab target only where they could be attacked: never with PvP off on this realm (PVP=false),
        // nor when either side stands in a no-PvP zone. Tab then cycles creatures only.
        const map = currentPlayer.location.map;
        const fightable = await fightablePlayers(currentPlayer.location.position, playersInRange, (position) => player.isInPvPZone(map, position as any, PVP_BODY));
        const nextPlayer = player.getNextTargetInCone(
          currentPlayer,
          fightable,
          TARGETING_RANGE,
          currentTargetId,
          CONE_ANGLE
        );

        const _tcT2 = PROFILE ? performance.now() : 0;

        // Closest creature in the facing cone, cycling like players do.
        const creatureCandidates = creatures.coneTargets(currentPlayer, TARGETING_RANGE, CONE_ANGLE);
        let nextCreature: { id: number; distance: number } | null = null;
        if (creatureCandidates.length > 0) {
          const currentIndex = creatureCandidates.findIndex((c) => `c:${c.id}` === currentTargetId);
          nextCreature = currentIndex === -1 || currentIndex === creatureCandidates.length - 1
            ? creatureCandidates[0]
            : creatureCandidates[currentIndex + 1];
        }

        // Pick whichever is closer: the next player or the next creature.
        let targetToSelect: any = null;
        if (nextPlayer && nextCreature) {
          const playerPos = nextPlayer?.location?.position as any;
          const playerDistance = Math.hypot(currentPlayer.location.position.x - playerPos.x, currentPlayer.location.position.y - playerPos.y);
          targetToSelect = playerDistance < nextCreature.distance ? nextPlayer : nextCreature;
        } else {
          targetToSelect = nextPlayer || nextCreature;
        }
        const targetKey = targetToSelect ? (targetToSelect.stats ? String(targetToSelect.id) : `c:${targetToSelect.id}`) : null;
        // The only one there is the one already targeted: it stays targeted, with nothing sent to retarget it.
        if (targetKey !== null && clientSaid && targetKey === currentTargetId) targetToSelect = null;
        if (targetToSelect) {
          // Update current target for cycling
          currentTargetMap.set(currentPlayer.id, targetKey!);
          // The AOI keeps the selected player visible past the visibility cap.
          currentPlayer.selectedPlayerId = targetToSelect.stats ? targetToSelect.id : null;

          if (targetToSelect.stats) {
            // It's a player
            const selectPlayerData = {
              id: targetToSelect.id || null,
              username: targetToSelect.username || null,
              stats: targetToSelect.stats || null,
            };
            sendPacket(wt, packetManager.selectPlayer(selectPlayerData));
          } else {
            sendPacket(wt, packetManager.creatureTargeted({ id: targetToSelect.id }));
          }
        }
        if (PROFILE) {
          const now = performance.now();
          prof.tcFilterMs += _tcT1 - _tcT0;
          prof.tcConeMs += _tcT2 - _tcT1;
          prof.tcCreatureMs += now - _tcT2;
          prof.tcCount++;
        }
        break;
      }

      case "INSPECTPLAYER": {
        if (currentPlayer) {
          const targetId = (data as any)?.id;

          if (targetId && !playerCache.get(targetId) && mirrorPlayers.has(String(targetId)) && isQuestRateLimited(`inspect:${currentPlayer.id}`)) break;
          if (await inspectOnOwner(currentPlayer, targetId)) break;
          const found = targetId
            ? playerCache.get(targetId)
            : currentPlayer;
          // A stealthed admin is not there to anyone but admins.
          const targetPlayer = found && found !== currentPlayer && found.isStealth && !currentPlayer.isAdmin ? null : found;

          if (targetPlayer) {
            const whole = targetPlayer === currentPlayer || targetPlayer.id === currentPlayer.id || currentPlayer.isAdmin;
            sendPacket(wt, packetManager.inspectPlayer(inspectPlayerData(targetPlayer, whole)));
          }
        }
        break;
      }
  }
}
