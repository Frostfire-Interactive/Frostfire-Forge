import { onTheWay, particleNames } from "../../systems/spellparticles";
import { ghosts } from "../../cluster/ghosts";
import { readHeldList } from "../../systems/npcStreaming";
import cooldownManager from "../../services/cooldownmanager";
import log from "../../modules/logger";
import player, { hasLineOfSight } from "../../systems/player.ts";
import playerCache from "../../services/playermanager.ts";
import spellEffects, { spellHasHostileEffects, cancelEffect } from "../../systems/spelleffects";
import spells from "../../systems/spells";
import itemEffects from "../../systems/itemeffects";
import { Events, setPlayerCombat } from "../../systems/events";
import { matchIdOf } from "../../systems/battlegrounds/sides";
import { areaCastRefusal, PVP_BODY, type PvpAllowed } from "../../systems/pvpzone";
import { entityById } from "../../cluster/mirrors";
import { getIconUrl } from "../../modules/spriteSheetManager";
import { listener } from "../../modules/event_bus";
import { packetManager } from "../packet_manager";
import { asCastBy } from "../../systems/talents";
import { misses, refuses, restoredOf, takeHit } from "../../systems/hits";
import { againstPlayers, castSecondsAt, critChanceOn, critStats, effectOf, effectsOf, endedStates, fitted, rangeOf, reaches, resourceRefusal, stateFactor, type SpellCast } from "../../systems/spellpower";
import { stateOfPlayer } from "../../systems/targetstate";
import { dotsBy } from "../../systems/dots";
import { afterBlow, alsoHit, blowFrom, cameToNothing, closedOff, echoCast, echoHeal, endPlayerStates, heldInPlace, hitArea, holdOn, landAgain, leaveArea, onlyCasts, overheal, pastDefenses, releaseCast, rollDamage, runBreaks, setOffDots, setOffTraps, strikeInTurn, throwAll, worldRefusal } from "../spellhits";
import "../hurtnear";
import { canMoveArea, endGather, endsEarly, hasWayBack, moveArea, openForMove, readyAgain, takeWayBack } from "../wayback";
import { stepBack, wayOf } from "../displace";
import { channel } from "../channel";
import { followed } from "../spellthen";
import { takeSure } from "../../systems/ties";
import { modifierFlag } from "../../systems/modifiers";
import * as creatures from "../../systems/creatures";
import { cleanseFirst } from "../../systems/modifiereffects";
import { noteTarget } from "../../systems/creatures/minions";
import { rollHeal, spellManaCost } from "../../systems/spellmath";
import { forgetLook } from "../looks";
import { canSee, updatePlayerAOI, shouldUpdateAOI, broadcastToAOI, broadcastToAOIBestEffort, broadcastStatsUpdateToAOI, broadcastCastToAOI, showGroundPreview, clearGroundPreview, findPlayersWithTargetInAOI, relayToMirrorViewers } from "../aoi";
import { bumpStateRevision, castSpellOnCreature, despawnBatchQueue, directionToward, effectsChanged, faceToward, filterPlayersByMap, handlePlayerDeath, hitRemotePlayer, remoteHit, resolveSpellParticles, resumeWalkingFacing, sendPacket, sendPositionAnimation, sendStatsToPartyMembers, spawnBatchQueue, stateRevision, subscriptionLocked, withMirrors } from "../receiver";
import type { PacketContext } from "./context";
import { inParty as inPartyList } from "../partystate.ts";
import { sameName } from "../../modules/names";
import { areDueling, duelCastRefusal, inActiveDuel, noteDuelAttack } from "../../systems/duels";

// Packet handlers moved from receiver.ts's packetReceiver switch (phase 6, Task 1). The case bodies are unchanged.

export const handles: ReadonlySet<string> = new Set(["HOTBAR", "CANCEL_SPELL", "CANCEL_EFFECT"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "HOTBAR": {
        if (!currentPlayer) return;
        // Corpses and ghosts cannot cast.
        if (currentPlayer.isDead || currentPlayer.isGhost) return;
        if (currentPlayer.isStealth) return;
        if (currentPlayer.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({
              message: "Please create an account to use that feature.",
            })
          );
          return;
        }
        if (subscriptionLocked(wt, currentPlayer, "combat")) return;


        const casting = playerCache.get(currentPlayer.id)?.casting;
        if (casting) {
          return;
        }

        const freshPlayerForDelay = playerCache.get(currentPlayer.id);
        const lastCastTime = freshPlayerForDelay?.lastCastTime || 0;
        const timeSinceLastCast = performance.now() - lastCastTime;
        const globalCastDelay = 500;
        if (timeSinceLastCast < globalCastDelay) {
          return;
        }

        // Spell lockout (e.g. from an interrupt): all casting is blocked until it expires
        const spellLockoutUntil = freshPlayerForDelay?.spellLockoutUntil || 0;
        if (spellLockoutUntil > performance.now()) {
          return;
        }

        if (freshPlayerForDelay?.stunnedUntil && freshPlayerForDelay.stunnedUntil > Date.now()) {
          return;
        }
        if (modifierFlag(freshPlayerForDelay, "no_cast")) return;

        const spell_identifier = (data as any).spell;
        let targetId = (data as any).target?.id;
        log.debug(`[ATTACK] Spell cast request - spell=${spell_identifier}, targetId=${targetId}`);

        const asked = await spells.find(spell_identifier);
        if (!asked?.id) {
          sendPacket(
            wt,
            packetManager.notify({ message: "Invalid spell selected." })
          );
          break;
        }

        if (!spell_identifier) {
          sendPacket(
            wt,
            packetManager.notify({ message: "No spell selected." })
          );
          break;
        }

        // The highest rank they know of it is cast. All its ranks share one cooldown, under `spell_id`.
        const cast = await spells.castable(asked, currentPlayer.learnedSpells);
        if (!cast) {
          sendPacket(wt, packetManager.notify({ message: "You have not learned this spell." }));
          return;
        }
        const spell = asCastBy(currentPlayer, cast.spell.name, cast.spell), spell_id = cast.cooldownId;

        const kept = onlyCasts(currentPlayer, cast.spell.name);
        if (kept) {
          sendPacket(wt, packetManager.notify({ message: kept }));
          return;
        }

        // Another cast of a spell whose area can be moved: it goes there, and the cooldown runs on.
        if (canMoveArea(currentPlayer, spell, spell_id)) {
          const to = { x: Number((data as any).groundX), y: Number((data as any).groundY) }, from = currentPlayer.location.position;
          if (!Number.isFinite(to.x) || !Number.isFinite(to.y) || Math.hypot(to.x - from.x, to.y - from.y) > rangeOf(currentPlayer, spell)) return;
          currentPlayer.lastCastTime = performance.now();
          moveArea(currentPlayer, spell, to);
          return;
        }

        // The second cast of a spell that left a mark: back to it, whatever is left of the cooldown.
        if (hasWayBack(currentPlayer, spell)) {
          const held = heldInPlace(currentPlayer);
          if (held) return sendPacket(wt, packetManager.notify({ message: held }));
          const to = takeWayBack(currentPlayer, spell, spell_id);
          currentPlayer.lastCastTime = performance.now();
          if (to && (await stepBack(currentPlayer, to))) await runBreaks(currentPlayer, spell.name, spell, effectsOf(spell, "on_break"));
          return;
        }

        // The second cast of a spell that gathers strikes: they strike now.
        if (endsEarly(currentPlayer, spell)) {
          currentPlayer.lastCastTime = performance.now();
          endGather(currentPlayer, spell, spell_id);
          return;
        }

        // Where an area that goes out in a line is aimed: at who they have as a target, or the way they face.
        const aimedAt = (): { x: number; y: number } => {
          const from = currentPlayer.location.position, wanted = (data as any).target?.id;
          const other = (data as any).creature !== true && wanted && wanted !== currentPlayer.id ? entityById(wanted) : null;
          // (someone hidden from them is not turned to: that would show the way to them)
          const at = (data as any).creature === true ? creatures.getCreature(Number(wanted)) : other && canSee(currentPlayer, other) ? other.location?.position : null;
          if (at && Math.hypot(at.x - from.x, at.y - from.y) > 1) return { x: at.x, y: at.y };
          const way = wayOf(from.direction);
          return { x: from.x + way.x * 100, y: from.y + way.y * 100 };
        };

        if ((data as any).creature === true) {
          const creatureSpellValue = Number(spell.damage) || 0;
          const friendlySpell = creatureSpellValue < 0 ||
            (creatureSpellValue === 0 && Array.isArray(spell.effects) && spell.effects.length > 0 && !spellHasHostileEffects(spell));
          const casterCentredAoe = (Number(spell.aoe_radius) || 0) > 0 && spell.ground_aoe !== 1;
          if (!friendlySpell && !casterCentredAoe) {
            await castSpellOnCreature(wt, currentPlayer, spell, Number(targetId), spell_id);
            return;
          }
          targetId = currentPlayer.id;
        }

        log.debug(`[ATTACK] Looking for target ID: ${targetId}`);
        let target = null;

        // A mirror (a player of a neighbouring node) is found too; what a spell does to it goes to its owner.
        target = targetId ? entityById(targetId) : undefined;
        if (target) {
          log.debug(`[ATTACK] Found target as player: ${target.username}`);
        } else if (targetId) {
          log.debug(`[ATTACK] Player target not found in cache: ${targetId}`);
        }

        if (!target && !targetId) {
          // Only default to self if no target was specified
          target = currentPlayer;
          log.debug(`[ATTACK] No target specified, defaulting to self`);
        }

        // Someone hidden from the caster is not there to be cast at, whatever a client asks for.
        if (target && target.id !== currentPlayer.id && !canSee(currentPlayer, target)) target = undefined;

        // Ghosts cannot be targeted or damaged.
        if (target && target.isGhost) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You cannot attack ghosts." })
          );
          return;
        }

        // AoE spells don't need a valid target - they hit everything around the caster
        const isAoeSpell = spell?.aoe_radius && spell.aoe_radius > 0;
        const isGroundAoe = spell?.ground_aoe === 1 && (data as any).groundX !== undefined && (data as any).groundY !== undefined;

        if (!isAoeSpell && !isGroundAoe && !target?.id) {
          log.debug(`[ATTACK] Player ${currentPlayer.username} attempted attack with invalid target: ${targetId}`);
          sendPacket(
            wt,
            packetManager.notify({ message: "Target not found." })
          );
          return;
        }
        // (an area goes off without anyone they have as a target)
        if (!target?.id) target = currentPlayer;

        // Only guests check applies to players, not entities
        if (target.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You cannot attack guests." })
          );
          return;
        }

        const pvpAllowed: PvpAllowed = (position) => player.isInPvPZone(currentPlayer.location.map, position as PositionData, PVP_BODY);
        if ((isAoeSpell || isGroundAoe) && ((spell?.damage ?? 0) > 0 || spellHasHostileEffects(spell))) {
          // A duel that counts down: nothing harmful is cast yet, not even at the ground.
          const notYet = duelCastRefusal(String(currentPlayer.id), null, true);
          if (notYet) {
            sendPacket(wt, packetManager.notify({ message: notYet }));
            listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "duel" } as any);
            return;
          }
        }
        // A duelist casts their areas where the duel is, a no-PvP area too: only their opponent is harmed by them.
        if ((isAoeSpell || isGroundAoe) && !inActiveDuel(String(currentPlayer.id)) && ((spell?.damage ?? 0) > 0 || spellHasHostileEffects(spell))) {
          const aim = isGroundAoe ? { x: Number((data as any).groundX), y: Number((data as any).groundY) } : null;
          const refused = await areaCastRefusal(currentPlayer.location.position, aim, pvpAllowed);
          if (refused) {
            if (refused === "aim") sendPacket(wt, packetManager.notify({ message: "You cannot cast that into a no-PvP area" }));
            listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "nopvp" } as any);
            return;
          }
        }

        // These are re-evaluated later if the target changes (auto-self-cast)
        let isSelf = (target.id === currentPlayer.id) || sameName(currentPlayer.username, target.username);

        const freshPlayerForCooldown = playerCache.get(currentPlayer.id);
        if (!freshPlayerForCooldown) return;
        freshPlayerForCooldown.spellCooldowns = freshPlayerForCooldown.spellCooldowns || {};
        const spellCooldownEnd = freshPlayerForCooldown.spellCooldowns[spell_id] || 0;
        if (spellCooldownEnd > performance?.now()) {
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "cooldown" } as any);
          return;
        }

        const spell_range = rangeOf(currentPlayer, spell);
        const spell_damage = spell?.damage;
        const spell_mana = spell?.mana || 0;
        const hasEffects = Array.isArray(spell?.effects) && spell.effects.length > 0;
        const spellIsHostileEffect = spellHasHostileEffects(spell);

        if (currentPlayer.isVanished && spell_damage <= 0 && !spellIsHostileEffect) {
          const hasVanishEffect = Array.isArray(spell?.effects) && spell.effects.some((e: SpellEffect) => e.type === "vanish");
          if (!hasVanishEffect) {
            sendPacket(wt, packetManager.notify({ message: "You cannot cast beneficial spells while vanished." }));
            listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "vanished" } as any);
            return;
          }
        }

        currentPlayer.interruptableSpell = !spell?.can_move || false;

        if (!spell?.can_move && currentPlayer.moving) {

          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "moving" } as any);
          return;
        }

        const freshPlayerForMana = playerCache.get(currentPlayer.id);
        if (!freshPlayerForMana) return;

        // WoW-style: a percentage of base mana (level only, not gear).
        const actualManaCost = spellManaCost(spell_mana, freshPlayerForMana.stats);
        if ((freshPlayerForMana.stats.mana || 0) < actualManaCost) {
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "mana" } as any);
          return;
        }

        const groundAim = isGroundAoe ? { x: Number((data as any).groundX), y: Number((data as any).groundY) } : undefined;
        const short = resourceRefusal(freshPlayerForMana, spell) ?? worldRefusal(freshPlayerForMana, spell, groundAim);
        if (short) {
          sendPacket(wt, packetManager.notify({ message: short }));
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "resource" } as any);
          return;
        }
        const aimed = target && !isAoeSpell && !isGroundAoe ? target : null;
        const castSeconds = castSecondsAt(currentPlayer, spell, aimed && stateOfPlayer(aimed, String(currentPlayer.id)), aimed ? String(aimed.id) : undefined);

        if (!spell_damage && !hasEffects) {
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "no_effects" } as any);
          return;
        }

        freshPlayerForMana.spellCooldowns = freshPlayerForMana.spellCooldowns || {};
        const spellCooldownTime = spell.cooldown * 1000;
        freshPlayerForMana.spellCooldowns[spell_id] = performance.now() + spellCooldownTime;
        cooldownManager.setCooldown(freshPlayerForMana.username, spell_id, performance.now() + spellCooldownTime);
        freshPlayerForMana.lastCastTime = performance.now();
        freshPlayerForMana.castingSpellId = spell_id;
        freshPlayerForMana.castingSpell = spell.name;

        playerCache.set(freshPlayerForMana.id, freshPlayerForMana);

        currentPlayer.stats = freshPlayerForMana.stats;
        currentPlayer.lastCastTime = freshPlayerForMana.lastCastTime;
        currentPlayer.spellCooldowns = freshPlayerForMana.spellCooldowns;

        if (currentPlayer.isVanished && (spell_damage > 0 || spellIsHostileEffect)) {
          const vanishId = spellEffects.getVanishedEffectId(currentPlayer);
          if (vanishId) {
            cancelEffect(currentPlayer, vanishId);
            spellEffects.broadcastEffectsUpdate(currentPlayer);
          }
        }
        currentPlayer.lastCastTime = freshPlayerForMana.lastCastTime;
        currentPlayer.spellCooldowns = freshPlayerForMana.spellCooldowns;

        // Leaves the area of the spell on the ground. False when it could not: the mana and the cooldown are given back.
        const leaves = (cast: SpellCast, x: number, y: number): boolean => {
          try {
            leaveArea(currentPlayer, cast, x, y, Number(spell.aoe_radius) || 0, Number(spell.ground_duration) || 0);
            return true;
          } catch (error) {
            // No zone was made (the world has no id to give it): the cast did not happen.
            log.error(`Ground AoE ${spell.name} of ${currentPlayer.username} was not spawned: ${error}`);
            currentPlayer.stats.mana = Math.min((currentPlayer.stats.mana || 0) + actualManaCost, currentPlayer.stats.total_max_mana ?? Infinity);
            const failedCaster = playerCache.get(currentPlayer.id);
            if (failedCaster?.spellCooldowns) {
              delete failedCaster.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(failedCaster.username, spell_id);
              currentPlayer.spellCooldowns = failedCaster.spellCooldowns;
            }
            playerCache.set(currentPlayer.id, currentPlayer);
            broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));
            sendPacket(wt, packetManager.notify({ message: `${spell.name} failed. Try again.` }));
            return false;
          }
        };

        // What a spell needs of the world may be gone once it is cast: a minion, a corpse. The cooldown is given back.
        const lacks = (): boolean => {
          const why = worldRefusal(currentPlayer, spell, groundAim);
          if (!why) return false;
          const live = playerCache.get(currentPlayer.id);
          if (live?.spellCooldowns) {
            delete live.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(live.username, spell_id);
          }
          sendPacket(wt, packetManager.notify({ message: why }));
          return true;
        };

        // --- AoE branch: cast on self, hit everything around the caster ---
        if (isAoeSpell && !isGroundAoe) {
          currentPlayer.casting = true;
          currentPlayer.castOnSelf = true;
          currentPlayer.castId = (currentPlayer.castId || 0) + 1;
          if (spell.can_move) currentPlayer.walkingCastId = currentPlayer.castId;
          playerCache.set(currentPlayer.id, currentPlayer);
          const thisAoeCastId = currentPlayer.castId;
          const aoeSpellStartTime = performance.now();

          if (currentPlayer.mounted) {
            currentPlayer.mounted = false;
            playerCache.set(currentPlayer.id, currentPlayer);
          }

          bumpStateRevision();
          await sendPositionAnimation(wt, currentPlayer.location.position?.direction || "down", currentPlayer.moving || false, false, currentPlayer.mount_type || "unicorn", undefined, stateRevision(), true);

          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: spell.name, time: castSeconds })
          );

          await new Promise((resolve) => setTimeout(resolve, castSeconds * 1000));

          const aoeCheckPlayer = playerCache.get(currentPlayer.id);
          if (aoeCheckPlayer && aoeCheckPlayer.castId !== thisAoeCastId) return;

          const aoeUpdatedPlayer = playerCache.get(currentPlayer.id);
          if (aoeUpdatedPlayer && aoeUpdatedPlayer.manualSpellCancel && aoeUpdatedPlayer.manualSpellCancel >= aoeSpellStartTime) {
            if (aoeUpdatedPlayer.spellCooldowns) {
              delete aoeUpdatedPlayer.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(aoeUpdatedPlayer.username, spell_id);
            }
            delete aoeUpdatedPlayer.manualSpellCancel;
            aoeUpdatedPlayer.casting = false;
            playerCache.set(aoeUpdatedPlayer.id, aoeUpdatedPlayer);
            currentPlayer.spellCooldowns = aoeUpdatedPlayer.spellCooldowns;
            currentPlayer.manualSpellCancel = undefined;
            currentPlayer.casting = false;
            return;
          }

          if (!spell.can_move && !playerCache.get(currentPlayer.id)?.casting) {
            const resetPlayer = playerCache.get(currentPlayer.id);
            if (resetPlayer && resetPlayer.spellCooldowns) {
              delete resetPlayer.spellCooldowns[spell_id];
              playerCache.set(resetPlayer.id, resetPlayer);
            }
            return;
          }

          currentPlayer.casting = false;
          currentPlayer.mounted = false;
          playerCache.set(currentPlayer.id, currentPlayer);

          bumpStateRevision();
          await sendPositionAnimation(wt, currentPlayer.location.position?.direction || "down", currentPlayer.moving || false, false, currentPlayer.mount_type || "unicorn", undefined, stateRevision(), false);

          // Mana deduction
          const aoeManaCheck = playerCache.get(currentPlayer.id);
          if (!aoeManaCheck || (aoeManaCheck.stats.mana || 0) < actualManaCost) {
            if (aoeManaCheck && aoeManaCheck.spellCooldowns) {
              delete aoeManaCheck.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(aoeManaCheck.username, spell_id);
              playerCache.set(aoeManaCheck.id, aoeManaCheck);
            }
            return;
          }
          if (lacks()) return;
          currentPlayer.stats.mana = aoeManaCheck.stats.mana;
          currentPlayer.stats.mana -= actualManaCost;
          if (currentPlayer.stats.mana < 0) currentPlayer.stats.mana = 0;

          const cast = await releaseCast(currentPlayer, spell);
          // AoE splash from caster position
          const aoeX = cast.at?.x ?? currentPlayer.location.position.x;
          const aoeY = cast.at?.y ?? currentPlayer.location.position.y;
          const aoeRadius = spell.aoe_radius!;

          // Send a projectile packet from caster to self as a visual indicator
          broadcastToAOIBestEffort(currentPlayer, packetManager.projectile({
            id: currentPlayer.id, time: 0.3, target_id: currentPlayer.id,
            spell: spell.name, icon: getIconUrl(spell.icon), entity: false, particles: onTheWay(spell)
          }));

          if ((spell.ground_duration || 0) > 0) {
            if (!leaves(cast, aoeX, aoeY)) break;
          } else await hitArea(currentPlayer, cast, aoeX, aoeY, aoeRadius, { toward: cast.toward ?? aimedAt() });
          await echoCast(currentPlayer, cast);
          await setOffTraps(currentPlayer, spell, { x: aoeX, y: aoeY }, aoeRadius);
          void channel(currentPlayer, spell, async () => {
            const { x, y } = currentPlayer.location.position;
            await hitArea(currentPlayer, cast, x, y, aoeRadius, { toward: cast.toward ?? aimedAt() });
            return true;
          });

          if (currentPlayer.isVanished) {
            const cvId = spellEffects.getVanishedEffectId(currentPlayer);
            if (cvId) {
              cancelEffect(currentPlayer, cvId);
              spellEffects.broadcastEffectsUpdate(currentPlayer);
            }
          }

          // Sync caster stats
          const syncedStats = await player.synchronizeStats(currentPlayer.username);
          if (syncedStats) currentPlayer.stats = syncedStats;
          playerCache.set(currentPlayer.id, currentPlayer);
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));

          currentPlayer.last_attack = performance.now();
          listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target: currentPlayer, isEntityTarget: false });
          break;
        }

        // --- Ground-targeted AoE branch: click-to-place, with optional lingering zone ---
        if (isGroundAoe) {
          const groundX = Number((data as any).groundX);
          const groundY = Number((data as any).groundY);

          // Validate range
          const casterPos = currentPlayer.location.position;
          const casterX = typeof casterPos === 'string' ? Number(casterPos.split(',')[0]) : casterPos.x;
          const casterY = typeof casterPos === 'string' ? Number(casterPos.split(',')[1]) : casterPos.y;
          const distToTarget = Math.sqrt((groundX - casterX) ** 2 + (groundY - casterY) ** 2);
          const maxRange = spell_range;
          if (distToTarget > maxRange) {
            if (freshPlayerForMana.spellCooldowns) {
              delete freshPlayerForMana.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(freshPlayerForMana.username, spell_id);
            }
            playerCache.set(freshPlayerForMana.id, freshPlayerForMana);
            currentPlayer.spellCooldowns = freshPlayerForMana.spellCooldowns;
            return;
          }

          currentPlayer.casting = true;
          currentPlayer.castOnSelf = false;
          currentPlayer.castId = (currentPlayer.castId || 0) + 1;
          if (spell.can_move) currentPlayer.walkingCastId = currentPlayer.castId;
          playerCache.set(currentPlayer.id, currentPlayer);
          const thisGroundCastId = currentPlayer.castId;
          const groundCastStartTime = performance.now();

          if (currentPlayer.mounted) {
            currentPlayer.mounted = false;
            playerCache.set(currentPlayer.id, currentPlayer);
          }

          const groundAoERadius = spell.aoe_radius || 0;
          const groundDuration = spell.ground_duration || 0;

          bumpStateRevision();
          await sendPositionAnimation(wt, currentPlayer.location.position?.direction || "down", currentPlayer.moving || false, false, currentPlayer.mount_type || "unicorn", undefined, stateRevision(), true);

          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: spell.name, time: castSeconds })
          );
          showGroundPreview(
            currentPlayer,
            packetManager.groundAoeCasting({ id: currentPlayer.id, spell: spell.name, casterId: currentPlayer.id, x: groundX, y: groundY, radius: groundAoERadius, castTime: castSeconds })
          );

          await new Promise((resolve) => setTimeout(resolve, castSeconds * 1000));

          const groundCheckPlayer = playerCache.get(currentPlayer.id);
          if (groundCheckPlayer && groundCheckPlayer.castId !== thisGroundCastId) return;

          const groundUpdatedPlayer = playerCache.get(currentPlayer.id);
          if (groundUpdatedPlayer && groundUpdatedPlayer.manualSpellCancel && groundUpdatedPlayer.manualSpellCancel >= groundCastStartTime) {
            // Cancel: clear preview
            clearGroundPreview(currentPlayer, packetManager.groundAoeDespawn({ id: currentPlayer.id + "_casting" }));
            if (groundUpdatedPlayer.spellCooldowns) {
              delete groundUpdatedPlayer.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(groundUpdatedPlayer.username, spell_id);
            }
            delete groundUpdatedPlayer.manualSpellCancel;
            groundUpdatedPlayer.casting = false;
            playerCache.set(groundUpdatedPlayer.id, groundUpdatedPlayer);
            currentPlayer.spellCooldowns = groundUpdatedPlayer.spellCooldowns;
            currentPlayer.manualSpellCancel = undefined;
            currentPlayer.casting = false;
            return;
          }

          if (!spell.can_move && !playerCache.get(currentPlayer.id)?.casting) {
            clearGroundPreview(currentPlayer, packetManager.groundAoeDespawn({ id: currentPlayer.id + "_casting" }));
            const resetPlayer = playerCache.get(currentPlayer.id);
            if (resetPlayer && resetPlayer.spellCooldowns) {
              delete resetPlayer.spellCooldowns[spell_id];
              playerCache.set(resetPlayer.id, resetPlayer);
            }
            return;
          }

          // Clear casting preview
          clearGroundPreview(currentPlayer, packetManager.groundAoeDespawn({ id: currentPlayer.id + "_casting" }));

          currentPlayer.casting = false;
          currentPlayer.mounted = false;
          playerCache.set(currentPlayer.id, currentPlayer);

          bumpStateRevision();
          await sendPositionAnimation(wt, currentPlayer.location.position?.direction || "down", currentPlayer.moving || false, false, currentPlayer.mount_type || "unicorn", undefined, stateRevision(), false);

          // Mana deduction
          const groundManaCheck = playerCache.get(currentPlayer.id);
          if (!groundManaCheck || (groundManaCheck.stats.mana || 0) < actualManaCost) {
            if (groundManaCheck && groundManaCheck.spellCooldowns) {
              delete groundManaCheck.spellCooldowns[spell_id];
              cooldownManager.deleteCooldown(groundManaCheck.username, spell_id);
              playerCache.set(groundManaCheck.id, groundManaCheck);
            }
            return;
          }
          if (lacks()) return;
          currentPlayer.stats.mana = groundManaCheck.stats.mana;
          currentPlayer.stats.mana -= actualManaCost;
          if (currentPlayer.stats.mana < 0) currentPlayer.stats.mana = 0;

          const cast = await releaseCast(currentPlayer, spell, undefined, groundAim);
          const isThrown = spell?.is_thrown === 1;
          const resolvedParticles = particleNames(spell.particles);

          if (isThrown) {
            const casterPos = currentPlayer.location.position;
            const cx = typeof casterPos === 'string' ? Number(casterPos.split(',')[0]) : casterPos.x;
            const cy = typeof casterPos === 'string' ? Number(casterPos.split(',')[1]) : casterPos.y;
            const throwDist = Math.sqrt((groundX - cx) ** 2 + (groundY - cy) ** 2);
            const throwSpeed = 350;
            const travelTime = Math.max(0.4, Math.min(throwDist / throwSpeed, 2.5));

            broadcastToAOIBestEffort(currentPlayer, packetManager.projectile({
              id: currentPlayer.id,
              time: travelTime,
              target_id: currentPlayer.id,
              spell: spell.name,
              icon: getIconUrl(spell.icon),
              entity: false,
              isThrown: true,
              targetX: groundX,
              targetY: groundY,
              particles: resolvedParticles.length > 0 ? resolvedParticles : undefined,
            }));

            await new Promise((resolve) => setTimeout(resolve, travelTime * 1000));

            const thrownCheckPlayer = playerCache.get(currentPlayer.id);
            if (thrownCheckPlayer && thrownCheckPlayer.castId !== thisGroundCastId) return;
          }

          if (groundDuration > 0) {
            // Lingering zone
            if (!leaves(cast, groundX, groundY)) break;
            await openForMove(currentPlayer, spell);
          } else {
            // Instant burst at ground position (no lingering)
            await hitArea(currentPlayer, cast, groundX, groundY, groundAoERadius);
            await echoCast(currentPlayer, cast);
            await setOffTraps(currentPlayer, spell, { x: groundX, y: groundY }, groundAoERadius);
            void channel(currentPlayer, spell, async () => {
              await hitArea(currentPlayer, cast, groundX, groundY, groundAoERadius);
              return true;
            });

            if (currentPlayer.isVanished) {
              const cvId = spellEffects.getVanishedEffectId(currentPlayer);
              if (cvId) {
                cancelEffect(currentPlayer, cvId);
                spellEffects.broadcastEffectsUpdate(currentPlayer);
              }
            }

            // Visual projectile from caster to ground position
            broadcastToAOIBestEffort(currentPlayer, packetManager.projectile({
              id: currentPlayer.id, time: 0.3, target_id: currentPlayer.id,
              spell: spell.name, icon: getIconUrl(spell.icon), entity: false, particles: onTheWay(spell)
            }));
          }

          // Sync caster stats
          const syncedStats = await player.synchronizeStats(currentPlayer.username);
          if (syncedStats) currentPlayer.stats = syncedStats;
          playerCache.set(currentPlayer.id, currentPlayer);
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));

          currentPlayer.last_attack = performance.now();
          listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target: currentPlayer, isEntityTarget: false });
          break;
        }

        const isInParty = inPartyList(currentPlayer, target?.username);

        // Duels: a cast at one player answers to them before anything is spent on it. Nothing harmful between the two
        // before the duel has begun, nothing harmful between a duelist and anyone else, and no help from outside.
        if (!isAoeSpell && !isGroundAoe && target?.id !== currentPlayer.id) {
          const refused = duelCastRefusal(String(currentPlayer.id), String(target.id), spell_damage > 0 || spellIsHostileEffect);
          if (refused) {
            sendPacket(wt, packetManager.notify({ message: refused }));
            listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "duel" } as any);
            return;
          }
        }
        // The two of a duel fight each other though they are of one party.
        const duelFoe = areDueling(String(currentPlayer.id), String(target?.id));
        // Of one party and not against each other: what they cast on each other is no fight.
        const sideBySide = isInParty && !duelFoe;

        if (sideBySide && (spell_damage > 0 || spellIsHostileEffect)) {
          // (in a battle a spell that lands on one's own side does nothing, without a word)
          if (isSelf || matchIdOf(currentPlayer.username)) return;
          sendPacket(wt, packetManager.notify({ message: "You cannot attack your party members" }));
          return;
        }

        // (a helpful spell without a range is for its caster alone)
        if ((spell_damage < 0 || (spell_damage === 0 && hasEffects && !spellIsHostileEffect)) && target.id !== currentPlayer.id && (!isInParty || !spell.range)) {
          target = currentPlayer;
          isSelf = true;
        }

        const playersInAttackRange = withMirrors(
          wt,
          spell_range,
          currentPlayer.location.map
        );

        log.debug(`[ATTACK] Identified target as player. username=${target.username}`);

        if (target.id !== currentPlayer.id && target.location?.position) {
          faceToward(currentPlayer, Number(target.location.position.x), Number(target.location.position.y));
        }

        const canAttack: any = await player.canAttack(currentPlayer, target,
          {
            width: 24,
            height: 40,
          },
          spell_range,
          spell_damage > 0 || spellIsHostileEffect
        );
        log.debug(`[ATTACK] canAttack result: ${JSON.stringify(canAttack)}`);

        const targetX = target.location?.position?.x || 0;
        const targetY = target.location?.position?.y || 0;

        const distance = Math.sqrt(
          Math.pow(currentPlayer.location.position.x - targetX, 2) +
          Math.pow(currentPlayer.location.position.y - targetY, 2)
        );

        isSelf = (target.id === currentPlayer.id) || sameName(currentPlayer.username, target.username);
        
        // Prevent self-targeting for damaging/hostile spells, but allow self-targeting for healing/buff spells and AoE
        if (isSelf && (spell_damage > 0 || spellIsHostileEffect) && !isAoeSpell) return;

        if (!canAttack?.value) {
          // (a cast refused for a no-PvP area says nothing: see the area casts above)
          if (canAttack?.reason == "path_blocked") {
            sendPacket(
              wt,
              packetManager.notify({ message: "Target is not in line of sight" })
            );
          }
          if (canAttack?.reason == "range") {
            sendPacket(
              wt,
              packetManager.notify({ message: "Target is out of range" })
            );
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: canAttack?.reason || "unknown" } as any);
          return;
        } else if (!playersInAttackRange.includes(target)) {
          return;
        }
        // Going at the opponent counts against avoiding the fight, whether or not the blow lands.
        if (spell_damage > 0 || spellIsHostileEffect) noteDuelAttack(currentPlayer.id, target.id);
        if (!isSelf && (await closedOff(currentPlayer, target.location.position))) {
          sendPacket(wt, packetManager.notify({ message: "You cannot target anyone outside of this area." }));
          return;
        }

        const isChargeSpell = spell?.charge_distance && spell.charge_distance > 0;
        const isTeleportBehind = spell?.teleport_behind === 1;
        if (isChargeSpell && !isSelf) {
          const cPos = currentPlayer.location.position;
          const cx = typeof cPos === 'string' ? Number(cPos.split(',')[0]) : cPos.x;
          const cy = typeof cPos === 'string' ? Number(cPos.split(',')[1]) : cPos.y;
          const tPos = target.location.position;
          const tx = typeof tPos === 'string' ? Number(tPos.split(',')[0]) : tPos.x;
          const ty = typeof tPos === 'string' ? Number(tPos.split(',')[1]) : tPos.y;
          const dist = Math.sqrt((tx - cx) ** 2 + (ty - cy) ** 2);
          const chargeDist = Math.min(spell.charge_distance ?? 0, Math.max(0, dist - 40));
          const ratio = dist > 0 ? chargeDist / dist : 0;
          const landX = Math.round(cx + (tx - cx) * ratio);
          const landY = Math.round(cy + (ty - cy) * ratio);

          const losCharge = await hasLineOfSight(cx, cy, landX, landY, currentPlayer.location.map, (spell.charge_distance ?? 0) + 50);
          if (!losCharge) {
            sendPacket(wt, packetManager.notify({ message: "Cannot charge - path blocked." }));
            if (currentPlayer.spellCooldowns) {
              delete currentPlayer.spellCooldowns[spell_id];
            }
            return;
          }

          const newDir = directionToward(landX, landY, tx, ty);

          currentPlayer.location.position.x = landX;
          currentPlayer.location.position.y = landY;
          currentPlayer.location.position.direction = newDir;
          currentPlayer.moving = false;
          ghosts.touch("player", currentPlayer.id);
          playerCache.set(currentPlayer.id, currentPlayer);

          bumpStateRevision();
          if (shouldUpdateAOI(currentPlayer)) {
            await updatePlayerAOI(currentPlayer, spawnBatchQueue, despawnBatchQueue);
          }
          const chargeMoveData = {
            i: wt.data.id,
            d: { x: landX, y: landY, dr: newDir },
            r: stateRevision(),
            s: currentPlayer.isStealth ? 1 : 0,
          };
          broadcastToAOI(currentPlayer, packetManager.moveXY(chargeMoveData), true);

          await sendPositionAnimation(wt, newDir, false, false, "", undefined, stateRevision(), false);

          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: spell.name, time: 0 })
          );

          currentPlayer.last_attack = performance.now();
          if (currentPlayer.isVanished) {
            const vId = spellEffects.getVanishedEffectId(currentPlayer);
            if (vId) {
              cancelEffect(currentPlayer, vId);
              spellEffects.broadcastEffectsUpdate(currentPlayer);
            }
          }
          listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target, isEntityTarget: false });

          const cast = await releaseCast(currentPlayer, spell);
          if (target.remote) {
            await hitRemotePlayer(currentPlayer, target, remoteHit(currentPlayer, cast.spell, 0, false, { skipEffects: !hasEffects, showsDamage: false, harmful: true }));
          } else {
            if (Array.isArray(spell.effects) && spell.effects.length > 0) {
              await spellEffects.applySpellEffects(cast.spell, currentPlayer, target,
                (pp: any) => broadcastStatsUpdateToAOI(pp, currentPlayer, packetManager.updateStats({ id: pp.id, target: pp.id, stats: pp.stats })),
                (pp: any) => spellEffects.broadcastEffectsUpdate(pp)
              );
            }

            setPlayerCombat(currentPlayer, true);
            setPlayerCombat(target, true);
            target.last_attack = performance.now();
          }
          break;
        }

        if (isTeleportBehind && !isSelf) {
          const tPos = target.location.position;
          const tx = typeof tPos === 'string' ? Number(tPos.split(',')[0]) : tPos.x;
          const ty = typeof tPos === 'string' ? Number(tPos.split(',')[1]) : tPos.y;
          const tDir = typeof tPos === 'string' ? 'down' : (tPos.direction || 'down');

          const dirOffsets: Record<string, { dx: number; dy: number; face: string }> = {
            right:     { dx: -40, dy: 0,   face: 'right' },
            downright: { dx: -28, dy: -28, face: 'downright' },
            down:      { dx: 0,   dy: -40, face: 'down' },
            downleft:  { dx: 28,  dy: -28, face: 'downleft' },
            left:      { dx: 40,  dy: 0,   face: 'left' },
            upleft:    { dx: 28,  dy: 28,  face: 'upleft' },
            up:        { dx: 0,   dy: 40,  face: 'up' },
            upright:   { dx: -28, dy: 28,  face: 'upright' },
          };
          const offset = dirOffsets[tDir] || dirOffsets['down'];
          const landX = Math.round(tx + offset.dx);
          const landY = Math.round(ty + offset.dy);

          const losBehind = await hasLineOfSight(tx, ty, landX, landY, currentPlayer.location.map, 60);
          if (!losBehind) {
            sendPacket(wt, packetManager.notify({ message: "Cannot teleport behind target - path blocked." }));
            if (currentPlayer.spellCooldowns) {
              delete currentPlayer.spellCooldowns[spell_id];
            }
            return;
          }

          currentPlayer.location.position.x = landX;
          currentPlayer.location.position.y = landY;
          currentPlayer.location.position.direction = offset.face;
          currentPlayer.moving = false;
          ghosts.touch("player", currentPlayer.id);
          playerCache.set(currentPlayer.id, currentPlayer);

          bumpStateRevision();
          if (shouldUpdateAOI(currentPlayer)) {
            await updatePlayerAOI(currentPlayer, spawnBatchQueue, despawnBatchQueue);
          }
          const tpMoveData = {
            i: wt.data.id,
            d: { x: landX, y: landY, dr: offset.face },
            r: stateRevision(),
            s: currentPlayer.isStealth ? 1 : 0,
          };
          broadcastToAOI(currentPlayer, packetManager.moveXY(tpMoveData), true);

          await sendPositionAnimation(wt, offset.face, false, false, "", undefined, stateRevision(), false);

          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: spell.name, time: 0 })
          );

          currentPlayer.last_attack = performance.now();
          if (currentPlayer.isVanished) {
            const vId = spellEffects.getVanishedEffectId(currentPlayer);
            if (vId) {
              cancelEffect(currentPlayer, vId);
              spellEffects.broadcastEffectsUpdate(currentPlayer);
            }
          }
          listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target, isEntityTarget: false });

          const cast = await releaseCast(currentPlayer, spell);
          if (target.remote) {
            await hitRemotePlayer(currentPlayer, target, remoteHit(currentPlayer, cast.spell, 0, false, { skipEffects: !hasEffects, showsDamage: false, harmful: true }));
          } else {
            if (Array.isArray(spell.effects) && spell.effects.length > 0) {
              await spellEffects.applySpellEffects(cast.spell, currentPlayer, target,
                (pp: any) => broadcastStatsUpdateToAOI(pp, currentPlayer, packetManager.updateStats({ id: pp.id, target: pp.id, stats: pp.stats })),
                (pp: any) => spellEffects.broadcastEffectsUpdate(pp)
              );
            }

            setPlayerCombat(currentPlayer, true);
            setPlayerCombat(target, true);
            target.last_attack = performance.now();
          }
          break;
        }

        let delay = 0;
        if (target.id !== currentPlayer.id && spell_damage >= 0) {
          const maxTravelTime = 500;
          const speedMultiplier = 1000;

          const calculatedDelay = (distance / speedMultiplier) * 1000;

          delay = Math.min(calculatedDelay, maxTravelTime);
        }

        currentPlayer.casting = true;
        currentPlayer.castOnSelf = isSelf;
        currentPlayer.castId = (currentPlayer.castId || 0) + 1;
        if (spell.can_move) currentPlayer.walkingCastId = currentPlayer.castId;
        playerCache.set(currentPlayer.id, currentPlayer);
        const thisCastId = currentPlayer.castId;
        const spellStartTime = performance.now();

        // Dismount player if they're mounted
        if (currentPlayer.mounted) {
          currentPlayer.mounted = false;
          playerCache.set(currentPlayer.id, currentPlayer);
        }

        bumpStateRevision();
        await sendPositionAnimation(
          wt,
          currentPlayer.location.position?.direction || "down",
          currentPlayer.moving || false,
          false,
          currentPlayer.mount_type || "unicorn",
          undefined,
          stateRevision(),
          true
        );

        broadcastCastToAOI(
          currentPlayer,
          packetManager.castSpell({ id: currentPlayer.id, spell: spell.name, time: castSeconds })
        );
        await new Promise((resolve) => setTimeout(resolve, castSeconds * 1000));

        // Abort if this cast was superseded by a new cast (e.g. interrupted then recast)
        const castCheckPlayer = playerCache.get(currentPlayer.id);
        if (castCheckPlayer && castCheckPlayer.castId !== thisCastId) {
          return;
        }

        // Check if spell was manually cancelled via ESC during cast time
        const updatedPlayer = playerCache.get(currentPlayer.id);
        if (updatedPlayer && updatedPlayer.manualSpellCancel && updatedPlayer.manualSpellCancel >= spellStartTime) {
          if (updatedPlayer.spellCooldowns) {
            delete updatedPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(updatedPlayer.username, spell_id);
          }
          delete updatedPlayer.manualSpellCancel;
          updatedPlayer.casting = false;
          playerCache.set(updatedPlayer.id, updatedPlayer);
          // Sync back to currentPlayer so wt.data stays current
          currentPlayer.spellCooldowns = updatedPlayer.spellCooldowns;
          currentPlayer.manualSpellCancel = undefined;
          currentPlayer.casting = false;
          await resumeWalkingFacing(wt, updatedPlayer);
          return;
        }

        if (!spell.can_move && !playerCache.get(currentPlayer.id)?.casting) {

          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          return;
        }
        currentPlayer.casting = false;
        // After cast, mounted should always be false (player was dismounted at start of cast)
        currentPlayer.mounted = false;
        playerCache.set(currentPlayer.id, currentPlayer);

        const targetNow = entityById(target.id) ?? target;
        if (!isSelf && targetNow.location?.position) {
          faceToward(currentPlayer, Number(targetNow.location.position.x), Number(targetNow.location.position.y));
        }

        bumpStateRevision();
        await sendPositionAnimation(
          wt,
          currentPlayer.location.position?.direction || "down",
          currentPlayer.moving || false,
          false,
          currentPlayer.mount_type || "unicorn",
          undefined,
          stateRevision(),
          false
        );

        let canAttack2: any = { value: true };

        if (spell.cast_time > 0) {
          // A step taken since may have turned the caster to the way they walk.
          if (!isSelf && targetNow.location?.position) faceToward(currentPlayer, Number(targetNow.location.position.x), Number(targetNow.location.position.y));
          canAttack2 = await player.canAttack(currentPlayer, target,
            {
              width: 24,
              height: 40,
            },
            spell_range,
            spell_damage > 0 || spellIsHostileEffect
          );
        }

        // Facing only mattered for the check above; walk the way you are walking.
        await resumeWalkingFacing(wt, currentPlayer);

        if (canAttack2?.reason == "nopvp") {
          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: 'failed', time: 1 })
          );

          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "nopvp" } as any);
          return;
        }

        if (canAttack2?.reason == "path_blocked") {
          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: 'failed', time: 1 })
          );

          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "path_blocked" } as any);
          return;
        }

        if (canAttack2?.reason == "range") {
          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: 'failed', time: 1 })
          );

          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "range" } as any);
          return;
        }

        if (canAttack2?.reason == "direction") {
          broadcastCastToAOI(
            currentPlayer,
            packetManager.castSpell({ id: currentPlayer.id, spell: 'failed', time: 1 })
          );

          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "direction" } as any);
          return;
        }

        // If canAttack validation failed for any other reason, abort
        if (!canAttack2?.value) {
          const resetPlayer = playerCache.get(currentPlayer.id);
          if (resetPlayer && resetPlayer.spellCooldowns) {
            delete resetPlayer.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(resetPlayer.username, spell_id);
            playerCache.set(resetPlayer.id, resetPlayer);
          }
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "unknown" } as any);
          return;
        }

        if (target.id !== currentPlayer.id) {
          const liveParticleCache = await readHeldList<Particle>("particles"); // held list: only read
          const resolvedParticles = resolveSpellParticles(spell, liveParticleCache);
          // Anyone who sees the caster or the target gets the projectile.
          broadcastStatsUpdateToAOI(
            target,
            currentPlayer,
            packetManager.projectile({
              id: currentPlayer.id,
              time: delay / 1000,
              target_id: target.id,
              spell: spell.name,
              icon: getIconUrl(spell.icon),
              entity: false,
              particles: resolvedParticles,
            })
          );
        }
        await new Promise((resolve) => setTimeout(resolve, delay));

        const finalManaCheck = playerCache.get(currentPlayer.id);
        if (!finalManaCheck || (finalManaCheck.stats.mana || 0) < actualManaCost) {

          if (finalManaCheck && finalManaCheck.spellCooldowns) {
            delete finalManaCheck.spellCooldowns[spell_id];
            cooldownManager.deleteCooldown(finalManaCheck.username, spell_id);
            playerCache.set(finalManaCheck.id, finalManaCheck);
          }
          return;
        }

        if (lacks()) return;
        currentPlayer.stats.mana = finalManaCheck.stats.mana;
        currentPlayer.stats.mana -= actualManaCost;

        if (currentPlayer.stats.mana < 0) {
          currentPlayer.stats.mana = 0;
        }

        const released = await releaseCast(currentPlayer, spell, { player: target });

        // A spell that falls apart into strikes lands them one after another, on the target and those near it.
        if (spell_damage > 0 && effectOf(spell, "strikes") && !isSelf) {
          playerCache.set(currentPlayer.id, currentPlayer);
          await strikeInTurn(currentPlayer, released, { player: target });
          await echoCast(currentPlayer, released);
          await setOffTraps(currentPlayer, spell, target.location.position, 0);
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
          currentPlayer.last_attack = performance.now();
          listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target, isEntityTarget: false });
          break;
        }

        const targetState = { ...stateOfPlayer(target, String(currentPlayer.id)), alone: true };
        const harmful = spell_damage > 0 || spellIsHostileEffect;
        // A duel may have begun or ended while the spell was cast and on its way. What it may not do now it does not
        // do, and it leaves nothing on its target either: damage over time put on a loser who was left at 1 health
        // would kill them once the moment after the duel is over, and a stun from outside would decide a duel.
        const duelSays = isSelf ? null : duelCastRefusal(String(currentPlayer.id), String(target.id), harmful);
        if (duelSays) {
          sendPacket(wt, packetManager.notify({ message: duelSays }));
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
          listener.emit(Events.SPELL_FAILED, { player: currentPlayer, target, spellName: spell.name, reason: "duel" } as any);
          break;
        }
        if (harmful) noteTarget(String(currentPlayer.id), String(target.id), true);
        if (!reaches(spell, targetState)) {
          sendPacket(wt, packetManager.notify({ message: "That does nothing to your target now." }));
          break;
        }
        // It comes to nothing: whoever it was cast at refuses it, or its caster misses.
        if (harmful && !target.remote && (misses(currentPlayer) || refuses(target))) {
          cameToNothing(currentPlayer, target);
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
          currentPlayer.last_attack = performance.now();
          break;
        }
        // (a cleanse that its healing waits for)
        const first = harmful ? null : cleanseFirst(target, fitted(released.spell, targetState));
        const fits = first?.spell ?? fitted(released.spell, targetState);
        if (first) throwAll(currentPlayer, target, first.thrown);
        let finalDamage: number;
        let isCrit = false;
        // What the hit is worth before anything about its target: those it reaches from there go by it.
        let plainDamage = 0;
        if (spell_damage < 0) {
          const heal = rollHeal(spell_damage, critStats(currentPlayer), spell.cast_time);
          plainDamage = heal.amount * released.heal;
          finalDamage = -Math.round(plainDamage * stateFactor(currentPlayer, spell, targetState, true) * (first?.times ?? 1));
          isCrit = heal.isCrit;
        } else {
          // Utility/effect-only spells (base damage 0) never deal damage of their own and skip avoidance/armor
          if (spell_damage > 0) {
            plainDamage = rollDamage(currentPlayer, spell) * released.damage;
            isCrit = takeSure(String(target.id), String(currentPlayer.id)) || Math.random() * 100 < critChanceOn(currentPlayer, spell, targetState);
            if (isCrit) plainDamage *= 1 + (currentPlayer.stats.stat_critical_damage || 0) / 100;
          }
          for (const detonate of target.remote ? [] : effectsOf(spell, "detonate")) plainDamage += (setOffDots(target, String(currentPlayer.id), !!detonate.keeps) * (Number(detonate.value) || 0)) / 100;
          finalDamage = pastDefenses(target, Math.floor(plainDamage * stateFactor(currentPlayer, spell, targetState) * againstPlayers(spell)));
        }

        log.debug(`[ATTACK] Damage calculation: spell=${spell_damage}, power=${released.damage}, crit=${isCrit}, final=${finalDamage}`);

        // False only when a mirrored target's owner refused the hit or did not answer: nothing landed.
        let remoteLanded = true;
        // What it spreads, before it ends it.
        let dotsBefore: ReturnType<typeof dotsBy> | undefined;
        if (target.remote) {
          remoteLanded = await hitRemotePlayer(currentPlayer, target, remoteHit(currentPlayer, fits, finalDamage, isCrit, {
            skipEffects: spell_damage > 0 && finalDamage === 0,
            showsDamage: spell_damage !== 0,
            harmful: spell_damage > 0 || spellIsHostileEffect,
          }));
          // Always send caster's stats (mana change)
          broadcastToAOIBestEffort(currentPlayer, packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats }));
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
        } else {
          if (target.isDead) {
            return;
          }
          const avoided = spell_damage > 0 && finalDamage === 0;
          if (effectOf(spell, "spread_dots")) dotsBefore = dotsBy(target, String(currentPlayer.id)).map((d) => ({ ...d }));
          if (!avoided) endPlayerStates(target, String(currentPlayer.id), endedStates(spell, targetState));
          const taken = takeHit(target, finalDamage, blowFrom(currentPlayer, false, isCrit));
          finalDamage = taken.damage;
          const missing = target.stats.total_max_health - target.stats.health;
          target.stats.health = Math.round(target.stats.health - taken.toHealth);
          if (finalDamage < 0) {
            listener.emit(Events.PLAYER_HEALED, { caster: currentPlayer, target, amount: Math.abs(finalDamage), restored: restoredOf(-finalDamage, missing), source: spell.name } as any);
            echoHeal(currentPlayer, target, -finalDamage);
          }
          listener.emit(Events.PLAYER_DAMAGED, { attacker: currentPlayer, target, damage: finalDamage, isCrit });

          playerCache.set(currentPlayer.id, currentPlayer);

          if (target.stats.health > target.stats.total_max_health) {
            const over = target.stats.health - target.stats.total_max_health;
            target.stats.health = target.stats.total_max_health;
            if (spell_damage < 0) await overheal(currentPlayer, target, fits, over);
          }

          if (target.stats.health <= 0) {

          await handlePlayerDeath(target, currentPlayer, { damage: finalDamage, isCrit });
          if (effectOf(spell, "kill_resets")) void readyAgain(currentPlayer, spell.name);
          followed(currentPlayer, spell.name, "kill", targetState, released.gave, { target: String(target.id) });
        } else {

          const broadcastStats = (p: any) => {
            const pls = filterPlayersByMap(p.location.map).filter((pl: any) => {
              if (pl.id === p.id) return true;
              if (p.isVanished && !pl.isAdmin && !inPartyList(pl, p.username)) return false;
              return true;
            });
            const statsPacket = packetManager.updateStats({ id: p.id, target: p.id, stats: p.stats });
            pls.forEach((pl: any) => sendPacket(pl.wt, statsPacket));
            relayToMirrorViewers(p, statsPacket, false);
            sendStatsToPartyMembers(p.username, p.id, p.stats);
          };
          const broadcastEffects = (p: any) => {
            spellEffects.broadcastEffectsUpdate(p);
          };
          // If the attack was dodged (spell deals damage but 0 got through), skip effects
          let effectResult: any = {};
          if (!avoided) {
            effectResult = await spellEffects.applySpellEffects(fits, currentPlayer, target, broadcastStats, broadcastEffects);
          }

          // Vanish despawn - must happen in receiver, same pattern as admin stealth
          if (Array.isArray(spell.effects) && spell.effects.some((e: SpellEffect) => e.type === "vanish") && target.isVanished) {
            findPlayersWithTargetInAOI(target.id).forEach((player) => {
              if (player.id === target.id) return;
              if (player.isAdmin) return;
              if (inPartyList(player, target.username)) return;
              forgetLook(player.wt, String(target.id));
              sendPacket(player.wt, packetManager.despawnPlayer(target.id));
            });
          }

          // Utility spells (damage=0) don't show damage numbers
          if (spell_damage !== 0) {
          broadcastStatsUpdateToAOI(
            target,
            currentPlayer,
            packetManager.updateStats({
              id: wt.data.id,
              target: target.id,
              stats: target.stats,
              isCrit: isCrit,
              damage: finalDamage,
              absorb: effectResult.absorb || 0,
            })
          );
          }

          // Always send caster's stats (mana change)
          broadcastToAOIBestEffort(
            currentPlayer,
            packetManager.updateStats({
              id: currentPlayer.id,
              target: currentPlayer.id,
              stats: currentPlayer.stats,
            })
          );

          sendStatsToPartyMembers(target.username, target.id, target.stats);
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
        }
        }

        // Update attacker stats regardless of target type
        playerCache.set(currentPlayer.id, currentPlayer);

        // The owner of a mirrored target refused the hit or did not answer: no combat flag, cast event or splash.
        if (!remoteLanded) break;

        // Is not in the targets party and is not self, then set combat flag on both
        if (!sideBySide && !isSelf) {
          setPlayerCombat(currentPlayer, true);
          setPlayerCombat(target, true);
        }

        currentPlayer.last_attack = performance.now();
        // A mirror is never written here; its owner set its last attack when the hit landed.
        if (!target.remote) target.last_attack = performance.now();

        // Attacking breaks vanish (but not DoT ticks - this is a direct cast)
        if (currentPlayer.isVanished && !isSelf && !sideBySide) {
          const vanishId = spellEffects.getVanishedEffectId(currentPlayer);
          if (vanishId) {
            cancelEffect(currentPlayer, vanishId);
            spellEffects.broadcastEffectsUpdate(currentPlayer);
          }
        }
        listener.emit(Events.SPELL_CAST, { player: currentPlayer, spellName: spell.name, target, isEntityTarget: false });

        // What it adds of other spells, then those around the target. (a hit that was dodged brings nothing with it)
        if (spell_damage <= 0 || finalDamage > 0) {
          if (harmful) {
            followed(currentPlayer, spell.name, "hit", targetState, released.gave, { target: String(target.id) });
            if (isCrit) followed(currentPlayer, spell.name, "crit", targetState, released.gave, { target: String(target.id) });
          } else if (spell_damage < 0) followed(currentPlayer, spell.name, "heal", targetState, released.gave, { target: String(target.id) });
          const remoteHits: Promise<boolean>[] = [];
          const more = await alsoHit(currentPlayer, released, target, targetState, remoteHits);
          if (remoteHits.length) await Promise.allSettled(remoteHits);
          await afterBlow(currentPlayer, released, { player: target }, { dealt: Math.abs(finalDamage) + more, plain: plainDamage, isCrit, spell: fits, state: targetState, ...(dotsBefore ? { dots: dotsBefore } : {}) });
        }
        await echoCast(currentPlayer, released);
        if (harmful) await setOffTraps(currentPlayer, spell, target.location.position, 0);
        const struck = target;
        if (harmful) void channel(currentPlayer, spell, () => landAgain(currentPlayer, released, { player: struck }), holdOn(currentPlayer, spell, { player: struck }));

        break;
      }

      case "CANCEL_SPELL": {
        if (!currentPlayer) return;

        // Only process if actually casting
        if (!currentPlayer.casting) return;

        // Treat ESC cancel as spell interruption
        broadcastCastToAOI(
          currentPlayer,
          packetManager.castSpell({ id: currentPlayer.id, spell: 'interrupted', time: 1 })
        );
        clearGroundPreview(currentPlayer, packetManager.groundAoeDespawn({ id: currentPlayer.id + "_casting" }));

        bumpStateRevision();
        await sendPositionAnimation(
          wt,
          currentPlayer.location.position?.direction || "down",
          currentPlayer.moving || false,
          currentPlayer.mounted,
          currentPlayer.mount_type || "unicorn",
          undefined,
          stateRevision(),
          false
        );

        currentPlayer.casting = false;
        currentPlayer.castId = (currentPlayer.castId || 0) + 1;
        currentPlayer.manualSpellCancel = performance.now();

        if (currentPlayer.castingSpellId && currentPlayer.spellCooldowns) {
          delete currentPlayer.spellCooldowns[currentPlayer.castingSpellId];
          cooldownManager.deleteCooldown(currentPlayer.username, currentPlayer.castingSpellId);
          currentPlayer.castingSpellId = undefined;
        }

        // Also update in playerCache so spell execution can detect it
        const cachedPlayer = playerCache.get(currentPlayer.id);
        if (cachedPlayer) {
          cachedPlayer.casting = false;
          cachedPlayer.castId = currentPlayer.castId;
          cachedPlayer.manualSpellCancel = performance.now();
          if (cachedPlayer.castingSpellId && cachedPlayer.spellCooldowns) {
            delete cachedPlayer.spellCooldowns[cachedPlayer.castingSpellId];
            cachedPlayer.castingSpellId = undefined;
          }
          playerCache.set(cachedPlayer.id, cachedPlayer);
        }

        log.debug(`[SPELL] Player ${currentPlayer.username} cancelled spell via ESC`);
        listener.emit(Events.SPELL_INTERRUPTED, { player: currentPlayer });
        break;
      }

      case "CANCEL_EFFECT": {
        if (!currentPlayer) return;
        const effectId = (data as any)?.id;
        if (!effectId) return;
        // The effect of an item: its stats go with it.
        if (await itemEffects.end(currentPlayer, String(effectId))) await effectsChanged(currentPlayer);
        // Only what does them good: nobody shakes off a stun, a slow or a look by asking.
        else if (spellEffects.getEffectsPayload(currentPlayer).some((e: any) => String(e.id) === String(effectId) && (e.isDebuff || e.permanent))) return;
        else if (spellEffects.cancelEffect(currentPlayer, effectId)) {
          spellEffects.broadcastEffectsUpdate(currentPlayer);
          broadcastToAOIBestEffort(
            currentPlayer,
            packetManager.updateStats({ id: currentPlayer.id, target: currentPlayer.id, stats: currentPlayer.stats })
          );
          // A barrier taken off changes the party frame's shield too, for members out of view as well.
          sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);
        }
        break;
      }
  }
}
