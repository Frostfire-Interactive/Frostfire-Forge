import { shownSize } from "../../systems/bodysize";
import { poseOf } from "../../systems/activities/animations";
import { tableOf } from "../layerkey";
import AOI_CONFIG from "../../config/aoi.json";
import { AOI_UPDATE_MS } from "../../services/gameloop";
import playerCache from "../../services/playermanager";
import spatialGrid from "../../services/spatialgrid";
import * as aoiReverse from "../../services/aoiReverseIndex";
import { broadcastToAOI, broadcastToAOIBestEffort, canSee, dropMirrorViewers, queueSpawnPlayerPacket, updateMirrorViewers } from "../../socket/aoi";
import { getEffectsState } from "../../systems/spelleffects";
import type { GhostCandidate, GhostKind } from "../ghosts";
import { FLAG_MOVING, FLAG_STEALTH, directionCode, directionName } from "../linkproto";
import { mirrorPlayers } from "../mirrors";

export interface PlayerGhostDeps {
  queueMove(mirror: any, final: boolean): void;
  spawnQueue: Map<string, Map<string, any>>;
  despawnQueue: Map<string, Set<string>>;
}

const bare = (map: unknown) => {
  const name = String(map ?? "");
  return name.endsWith(".json") ? name.slice(0, -5) : name;
};

// Fields a GHOST_STATE may not touch: they are the mirror's own bookkeeping, or arrive by spawn and move only.
const KEPT = new Set(["id", "userid", "username", "location", "moving", "remote", "mirrorFrom", "aoi", "wt", "_viewersAt", "_stateStealth", "_moveStealth"]);
const VISIBILITY = ["isVanished", "isDead", "isGhost", "layerId"];

const stealthOf = (mirror: any) => !!(mirror._stateStealth || mirror._moveStealth);

function shown(player: any) {
  return {
    isAdmin: !!player.isAdmin, isGuest: !!player.isGuest, isStealth: !!player.isStealth, isVanished: !!player.isVanished,
    isNoclip: !!player.isNoclip, bodySize: shownSize(player) ?? null, isDead: !!player.isDead, isGhost: !!player.isGhost, ghostTeleportPending: !!player.ghostTeleportPending,
    stats: player.stats ?? null, mounted: !!player.mounted, mount_type: player.mount_type ?? null,
    guild: player.guild ?? null, guild_name: player.guild_name ?? null,
    equipment: player.equipment ?? null, equipmentRevision: player.equipmentRevision ?? 0,
    // party_id picks the corpse-loot owner for a tapper seen as a mirror (creatures/kill.ts), who has no party row here.
    // pose: how a player at work is drawn (systems/activities/animations.ts), which their cast alone does not say here
    casting: !!player.casting, pose: poseOf(player), party: [...(player.party ?? [])], party_id: player.party_id ?? null, combat: !!player.combat,
    effects: getEffectsState(player),
    // Their line as it stands (receiver.ts broadcastLine): a viewer who comes into view is sent it.
    line: player.line ?? null,
  };
}

export function playerGhostRecord(player: any): any {
  const pos = player.location.position;
  return {
    id: String(player.id), userid: player.userid, username: player.username,
    layerId: player.aoi?.layerId ?? null,
    location: { map: bare(player.location.map), position: { x: Number(pos.x), y: Number(pos.y), direction: pos.direction ?? "down" } },
    moving: !!player.moving,
    ...shown(player),
  };
}

function dropShadowed(id: string): void {
  if (!mirrorPlayers.delete(id)) return;
  // The grid entry is the mirror's only while the local player has not been filed under the id yet.
  if (spatialGrid.isRemote(id)) spatialGrid.removePlayer(id);
}

playerCache.onAdd((key) => dropShadowed(String(key)));

export function playerGhostKind(deps: PlayerGhostDeps): GhostKind {
  const local = (id: string | number) => playerCache.get(String(id));

  const queueSpawn = (viewerId: string, mirror: any, spawnData: any) => {
    deps.despawnQueue.get(viewerId)?.delete(mirror.id);
    let queued = deps.spawnQueue.get(viewerId);
    if (!queued) deps.spawnQueue.set(viewerId, (queued = new Map()));
    queued.set(mirror.id, spawnData);
  };

  type Hiding = { isStealth: boolean; isVanished: boolean };
  /** How a player is hidden: who still sees them is not the same in stealth and when vanished. */
  const hiding = (player: any): Hiding => ({ isStealth: !!player?.isStealth, isVanished: !!player?.isVanished });
  const hidingChanged = (was: Hiding, player: any) => was.isStealth !== !!player.isStealth || was.isVanished !== !!player.isVanished;

  /** Takes it from the viewers who no longer see it, and shows it to those who do now. */
  const hiddenChanged = (mirror: any, was: Hiding) => {
    const before = { id: mirror.id, username: mirror.username, ...was };
    let spawnData: any;
    for (const viewerId of aoiReverse.getViewers(mirror.id)) {
      const viewer = playerCache.get(viewerId);
      if (!viewer?.wt) continue;
      const sees = canSee(viewer, mirror);
      if (sees === canSee(viewer, before)) continue;
      if (!sees) {
        deps.spawnQueue.get(viewerId)?.delete(mirror.id);
        let queued = deps.despawnQueue.get(viewerId);
        if (!queued) deps.despawnQueue.set(viewerId, (queued = new Set()));
        queued.add(mirror.id);
      } else if ((spawnData ??= queueSpawnPlayerPacket(mirror))) {
        queueSpawn(viewerId, mirror, spawnData);
      }
    }
  };

  return {
    name: "player",
    // The movement writers report through Ghosts.touch (socket/handlers/movement.ts, socket/aoi.ts, relocate and the editor move in socket/receiver.ts); any other write shows at the keyframe.
    dirtyMarks: true,

    *candidates(band): Iterable<GhostCandidate> {
      for (const player of Object.values(playerCache.list()) as any[]) {
        const pos = player?.location?.position;
        if (!player?.aoi || !pos || player.remote) continue;
        const x = Number(pos.x);
        const y = Number(pos.y);
        if (band && !band.near(tableOf(String(player.location.map ?? ""), player.aoi.layerId), x, y)) continue;
        const map = bare(player.location.map);
        yield { id: String(player.id), num: Number(player.id), map, layerId: player.aoi.layerId ?? null, x, y };
      }
    },

    snapshot: (id) => {
      const player = local(id);
      return player?.location?.position ? playerGhostRecord(player) : null;
    },

    state: (id) => {
      const player = local(id);
      return player ? { layerId: player.aoi?.layerId ?? null, ...shown(player) } : null;
    },

    motion: (id) => {
      const player = local(id);
      const pos = player?.location?.position;
      if (!pos) return null;
      return { x: Number(pos.x), y: Number(pos.y), dir: directionCode(pos.direction), flags: (player.isStealth ? FLAG_STEALTH : 0) | (player.moving ? FLAG_MOVING : 0) };
    },

    spawn: (record, from) => {
      const id = String(record?.id ?? "");
      const pos = record?.location?.position;
      if (!id || !pos || !Number.isFinite(Number(pos.x)) || !Number.isFinite(Number(pos.y))) return false;
      // A local player is never shadowed; an older mirror of the id is dropped.
      if (local(id)) {
        dropShadowed(id);
        return false;
      }
      const map = bare(record.location.map);
      const old = mirrorPlayers.get(id);
      const layerId = record.layerId ?? null;
      const aoi = old?.aoi ?? { playersInAOI: new Set<string>(), aoiRadius: AOI_CONFIG.DEFAULT_RADIUS, revision: 0 };
      aoi.layerId = layerId;
      const mirror = {
        ...record,
        id,
        location: { map, position: { x: Number(pos.x), y: Number(pos.y), direction: pos.direction ?? "down" } },
        remote: true,
        mirrorFrom: from,
        aoi,
        _viewersAt: Date.now(),
        // The record is the owner's view at one moment, so the move input starts from it too.
        _stateStealth: !!record.isStealth,
        _moveStealth: !!record.isStealth,
        isStealth: !!record.isStealth,
      };
      mirrorPlayers.set(id, mirror);
      spatialGrid.addPlayer(id, mirror.location.position.x, mirror.location.position.y, map, true);
      if (old) {
        if (hidingChanged(hiding(old), mirror)) hiddenChanged(mirror, hiding(old));
        const spawnData = queueSpawnPlayerPacket(mirror);
        for (const viewerId of spawnData ? aoiReverse.getViewers(id) : []) {
          const viewer = playerCache.get(viewerId);
          if (viewer?.wt && canSee(viewer, mirror)) queueSpawn(viewerId, mirror, spawnData);
        }
      }
      updateMirrorViewers(mirror, deps.spawnQueue, deps.despawnQueue);
    },

    // A handoff moved the player to another node: its mirror here now answers to that node.
    rehome: (id, owner) => {
      const mirror = mirrorPlayers.get(String(id));
      if (mirror) mirror.mirrorFrom = owner;
    },

    move: (id, x, y, dir, flags) => {
      const key = String(id);
      if (local(key)) return dropShadowed(key);
      const mirror = mirrorPlayers.get(key);
      if (!mirror) return;
      const pos = mirror.location.position;
      const direction = directionName(dir);
      const moving = (flags & FLAG_MOVING) !== 0;
      const moveStealth = (flags & FLAG_STEALTH) !== 0;
      if (moveStealth !== !!mirror._moveStealth) {
        const was = hiding(mirror);
        mirror._moveStealth = moveStealth;
        mirror.isStealth = stealthOf(mirror);
        if (hidingChanged(was, mirror)) {
          hiddenChanged(mirror, was);
          mirror._viewersAt = Date.now();
          updateMirrorViewers(mirror, deps.spawnQueue, deps.despawnQueue);
        }
      }
      // A keyframe: nothing changed.
      if (pos.x === x && pos.y === y && pos.direction === direction && !!mirror.moving === moving) return;
      pos.x = x;
      pos.y = y;
      pos.direction = direction;
      mirror.moving = moving;
      spatialGrid.updatePlayer(key, x, y, mirror.location.map);
      deps.queueMove(mirror, !moving);
      const now = Date.now();
      if (!moving || now - (mirror._viewersAt ?? 0) >= AOI_UPDATE_MS) {
        mirror._viewersAt = now;
        updateMirrorViewers(mirror, deps.spawnQueue, deps.despawnQueue);
      }
    },

    update: (id, changes) => {
      const key = String(id);
      if (local(key)) return dropShadowed(key);
      const mirror = mirrorPlayers.get(key);
      if (!mirror) return;
      const was = hiding(mirror);
      let visibility = false;
      for (const [field, value] of Object.entries(changes)) {
        if (KEPT.has(field)) continue;
        if (field === "isStealth") {
          mirror._stateStealth = !!value;
          continue;
        }
        if (VISIBILITY.includes(field) && (value ?? null) !== (mirror[field] ?? null)) visibility = true;
        // The owner sends a field whole (stats included); null is a field it dropped.
        if (value === null) delete mirror[field];
        else mirror[field] = value;
      }
      mirror.isStealth = stealthOf(mirror);
      if ("layerId" in changes) mirror.aoi.layerId = mirror.layerId ?? null;
      const rehidden = hidingChanged(was, mirror);
      if (rehidden) visibility = true;
      if (!visibility) return;
      // Before the viewer update: a viewer it adds below is sent the right thing by it already.
      if (rehidden) hiddenChanged(mirror, was);
      updateMirrorViewers(mirror, deps.spawnQueue, deps.despawnQueue);
    },

    relay: (id, packets, bestEffort) => {
      const key = String(id);
      if (local(key)) return dropShadowed(key);
      const mirror = mirrorPlayers.get(key);
      if (!mirror) return;
      // The stealth filter applies as for a local player.
      if (bestEffort) broadcastToAOIBestEffort(mirror, packets, false);
      else broadcastToAOI(mirror, packets, false);
    },

    despawn: (id) => {
      const key = String(id);
      if (local(key)) return dropShadowed(key);
      if (!mirrorPlayers.has(key)) return;
      if (spatialGrid.isRemote(key)) spatialGrid.removePlayer(key);
      dropMirrorViewers(key, deps.spawnQueue);
      aoiReverse.clearViewed(key);
      mirrorPlayers.delete(key);
    },
  };
}
