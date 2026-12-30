import AOI_CONFIG from "../../config/aoi.json";
import { areDueling } from "../../systems/duels";
import creatures from "../../systems/creatures";
import player from "../../systems/player.ts";
import playerCache from "../../services/playermanager.ts";
import { bareMap, mirrorPlayers } from "../../cluster/mirrors";
import { packetManager } from "../packet_manager";
import { pickFromPartyFrame, pickPlayerAt } from "../../systems/playerpick";
import { inParty as inPartyList } from "../partystate";
import { fightablePlayers, PVP_BODY, pvpEnabled } from "../../systems/pvpzone";
import { attackedBy } from "../../systems/selfstate";
import { roleOfCharacter } from "../../systems/subclasschoice";
import { nextTabTarget, readTabView, type TabCandidate } from "../../systems/tabtargets";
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

        const _tcT0 = PROFILE ? performance.now() : 0;

        const playersInRange = withMirrors(
          wt,
          TARGETING_RANGE,
          currentPlayer.location.map
        ).filter((p) => !p.isStealth && !p.isDead && !(p.isGhost && p.ghostTeleportPending) && p.id !== currentPlayer.id && !inPartyList(currentPlayer, p.username));

        const _tcT1 = PROFILE ? performance.now() : 0;

        // Tab cycles on from what the client has targeted (a click or Escape never reaches the server);
        // an older client that says nothing cycles from the last Tab pick.
        const told = (data as any)?.current;
        const clientSaid = typeof told === "string" && told.length <= 64;
        const currentTargetId = clientSaid ? told || null : currentTargetMap.get(currentPlayer.id) || null;

        // Players are a tab target only where they could be attacked: never with PvP off on this realm (PVP=false),
        // nor when either side stands in a no-PvP zone. Never those of one's own party or side of a battle (above). Tab then cycles creatures only.
        const map = currentPlayer.location.map;
        const fightable = await fightablePlayers(currentPlayer.location.position, playersInRange, (position) => player.isInPvPZone(map, position as any, PVP_BODY), pvpEnabled(currentPlayer.username));
        // The opponent of a running duel is a tab target wherever the two stand (duels.ts).
        const duelFoe = (playersInRange as any[]).find((p) => areDueling(String(currentPlayer.id), String(p.id)));
        if (duelFoe && !(fightable as any[]).includes(duelFoe)) (fightable as any[]).push(duelFoe);

        const _tcT2 = PROFILE ? performance.now() : 0;

        const candidates: TabCandidate[] = creatures.tabTargets(currentPlayer, TARGETING_RANGE);
        for (const p of fightable as any[]) candidates.push({ key: String(p.id), x: p.location.position.x, y: p.location.position.y, fighting: attackedBy(currentPlayer, String(p.id)) });
        // Null when the only one there is the one already targeted: it stays targeted, with nothing sent to retarget it.
        const next = nextTabTarget(String(currentPlayer.id), currentPlayer.location.position as any, candidates, currentTargetId, TARGETING_RANGE, readTabView((data as any)?.view));
        if (next !== null) {
          currentTargetMap.set(currentPlayer.id, next);
          const picked: any = next.startsWith("c:") ? null : fightable.find((p: any) => String(p.id) === next);
          // The AOI keeps the selected player visible past the visibility cap.
          currentPlayer.selectedPlayerId = picked ? picked.id : null;
          if (picked) sendPacket(wt, packetManager.selectPlayer({ id: picked.id || null, username: picked.username || null, stats: picked.stats || null }));
          else sendPacket(wt, packetManager.creatureTargeted({ id: Number(next.slice(2)) }));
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
            sendPacket(wt, packetManager.inspectPlayer(inspectPlayerData(targetPlayer, whole, await roleOfCharacter(targetPlayer.username))));
          }
        }
        break;
      }
  }
}
