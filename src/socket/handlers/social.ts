import { poseOf } from "../../systems/activities/animations";
import * as moderation from "../../systems/moderation";
import friends from "../../systems/friends";
import guilds from "../../systems/guild.ts";
import log from "../../modules/logger";
import parties from "../../systems/parties.ts";
import player from "../../systems/player.ts";
import playerCache from "../../services/playermanager.ts";
import spellEffects from "../../systems/spelleffects";
import trades from "../../systems/trades";
import { Events } from "../../systems/events";
import { GuildPermission, refusalText } from "../../systems/guildranks";
import { canInvite, capital, joinOutcome, newLeaderNotice, RAID_CONVERT_MS } from "../../systems/partyrules";
import { clusterEnabled } from "../../cluster/config";
import { deliverToPlayer, isOnline, runOnPlayer } from "../../cluster/deliver";
import { greetContacts, sendFriends } from "../contacts";
import { entityById } from "../../cluster/mirrors";
import { getPlayerSpriteSheetData, getMountSpriteUrl } from "../../modules/spriteSheetManager";
import { invitations } from "../../cluster/invitations";
import { listener } from "../../modules/event_bus";
import { packetManager } from "../packet_manager";
import { clearParty } from "../partystate";
import { isHeld } from "../../systems/cutsceneheld";
import { summonClaims, stoneKey } from "../../cluster/summonclaims";
import { summonMove } from "../summonmove";
import { summonSpot, targetProblem, touchStone } from "../summonstones";
import { randomBytes } from "../../modules/hash";
import { forgetLook } from "../looks";
import { syncPartyLayers, queueSpawnPlayerPacket, broadcastPlayerUpdate } from "../aoi";
import { answerDuelAcross, answerTradeIfAcross, channelLineOk, chatHearing, chatLinksOf, duelPlaceRefusal, duelRefusal, getAnimationNameForDirection, guildDone, guildEditOk, isQuestRateLimited, kickedFromGuild, offerInvitation, officerChat, pushGuild, partyViewChanged, queueSpawnForReceivers, sendAnimationTo, sendIgnoreAnswer, sendPacket, sendReport, sendTradeState, shownName, subscriptionLocked, tradeRefusal, withSender } from "../receiver";
import { startDuel as beginDuel } from "../../systems/duels";
import type { PacketContext } from "./context";

/** The sixth player has accepted: the leader is asked to turn the full party into a raid group, and the joiner is told it is full if the leader does not agree. */
async function offerRaidConvert(joiner: any, leaderUsername: string, partyId: number): Promise<void> {
  const authorization = randomBytes(16).toString();
  const offered = await offerInvitation(joiner, leaderUsername, {
    action: "RAID_CONVERT",
    message: "Your party is full. Convert this party into a raid group?",
    originator: String(joiner.id),
    authorization,
  }, partyId);
  if (!offered) {
    sendPacket(joiner.wt, packetManager.notify({ message: "The party is full" }));
    return;
  }
  setTimeout(async () => {
    try {
      // Still there: the leader did not answer in time.
      if (await invitations.take(authorization)) sendPacket(joiner.wt, packetManager.notify({ message: "The party is full" }));
    } catch (error) {
      log.error(`The raid conversion offer could not be closed: ${error}`);
    }
  }, RAID_CONVERT_MS);
}

/** The joiner is in the party (at the leader's word): everyone is shown the new list, and the layers and vanished members are brought in sync. */
async function announceJoin(joinerName: string, leaderName: string, partyId: number, members: string[], joinerHere?: any): Promise<void> {
  const view = { leader: await parties.getPartyLeader(partyId), raid: await parties.isRaid(partyId) };
  await deliverToPlayer(leaderName, packetManager.notify({ message: `${capital(joinerName)} has joined your party` }));
  for (const member of members) {
    await runOnPlayer(member, "party-update", { members, notice: null, ...view });
  }
  const joinerSession = await player.getSessionIdByUsername(joinerName);
  const joiner = joinerHere || (joinerSession && playerCache.get(joinerSession));
  if (joiner) await greetContacts(joiner, members);
  if (view.leader) await syncPartyLayers(view.leader, members, playerCache, sendAnimationTo);
  for (const memberUsername of members) {
    const memberSessionId = await player.getSessionIdByUsername(memberUsername);
    const memberPlayer = memberSessionId && playerCache.get(memberSessionId);
    if (!memberPlayer || !memberPlayer.isVanished) continue;
    const sd = queueSpawnPlayerPacket(memberPlayer);
    if (!sd) continue;
    const an = getAnimationNameForDirection(memberPlayer.location.position?.direction || "down", !!memberPlayer.moving, !!memberPlayer.mounted, memberPlayer.mount_type, poseOf(memberPlayer));
    const ss = await getPlayerSpriteSheetData(an, memberPlayer.equipment || null);
    const ms = memberPlayer.mount_type ? getMountSpriteUrl(memberPlayer.mount_type) : null;
    if (ss?.bodySprite || ss?.headSprite || ms) {
      (sd as any).spriteData = { mountSprite: ms, bodySprite: ss.bodySprite || null, headSprite: ss.headSprite || null, armorHelmetSprite: ss.armorHelmetSprite || null, armorShoulderguardsSprite: ss.armorShoulderguardsSprite || null, armorNeckSprite: ss.armorNeckSprite || null, armorHandsSprite: ss.armorHandsSprite || null, armorChestSprite: ss.armorChestSprite || null, armorFeetSprite: ss.armorFeetSprite || null, armorLegsSprite: ss.armorLegsSprite || null, armorWeaponSprite: ss.armorWeaponSprite || null, armorOffHandWeaponSprite: ss.armorOffHandWeaponSprite || null, armorBeltSprite: ss.armorBeltSprite || null, armorCapeSprite: ss.armorCapeSprite || null, armorWristguardsSprite: ss.armorWristguardsSprite || null, animationState: ss.animationState };
    }
    const fx = spellEffects.getEffectsPayload(memberPlayer);
    if (fx.length > 0) (sd as any).effects = fx;
    const receivers: any[] = [];
    for (const otherUsername of members) {
      if (otherUsername.toLowerCase() === memberUsername.toLowerCase()) continue;
      const otherSessionId = await player.getSessionIdByUsername(otherUsername);
      const otherPlayer = otherSessionId && playerCache.get(otherSessionId);
      if (otherPlayer && otherPlayer.wt) receivers.push(otherPlayer);
    }
    queueSpawnForReceivers(memberPlayer, receivers, (sd as any).spriteData);
  }
}

// Packet handlers moved from receiver.ts's packetReceiver switch (phase 6, Task 1). The case bodies are unchanged.

export const handles: ReadonlySet<string> = new Set(["KICK_PARTY_MEMBER", "LEAVE_PARTY", "DISBAND_GUILD", "LEAVE_GUILD", "KICK_GUILD_MEMBER", "GUILD_PROMOTE", "GUILD_DEMOTE", "GUILD_SET_MOTD", "GUILD_SET_NOTE", "GUILD_ADD_RANK", "GUILD_EDIT_RANK", "GUILD_DELETE_RANK", "GUILD_TRANSFER_LEADER", "CREATE_GUILD", "INVITE_GUILD", "GUILD_CHAT", "OFFICER_CHAT", "INVITE_PARTY", "IGNORE_PLAYER", "UNIGNORE_PLAYER", "REPORT_PLAYER", "ADD_FRIEND", "INVITATION_RESPONSE", "REMOVE_FRIEND", "SUMMON_STONE_TOUCH"]);

export async function handle(ctx: PacketContext): Promise<unknown> {
  const { currentPlayer, data, type, wt } = ctx;
  switch (type) {

      case "KICK_PARTY_MEMBER": {
        if (!currentPlayer) return;

        const partyId = await parties.getPartyId(currentPlayer.username);
        if (!partyId) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You are not in a party" })
          );
          return;
        }

        const isLeader = await parties.isPartyLeader(currentPlayer.username);
        if (!isLeader) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You are not the party leader" })
          );
          return;
        }

        const member = (data as any)?.username;
        if (!member) {
          sendPacket(
            wt,
            packetManager.notify({ message: "Please provide a username" })
          );
          return;
        }

        const members = await parties.getPartyMembers(partyId);
        if (!members || members?.length === 0) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You are not in a party" })
          );
          return;
        }

        if (!members.includes(member)) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${member.charAt(0).toUpperCase() + member.slice(1)
                } is not in your party`,
            })
          );
          return;
        }

        const result = await parties.remove(member);

        // An empty list is the party system's answer when nobody was removed.
        if (result === false || (Array.isArray(result) && result.length === 0)) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `Failed to kick ${member.charAt(0).toUpperCase() + member.slice(1)
                } from the party`,
            })
          );
          return;
        }

        if (typeof result === "boolean" && result) {

          members.forEach(async (m: string) => {
            await runOnPlayer(m, "party-cleared", { message: "The party has been disbanded" });
          });
          listener.emit(Events.PARTY_CHANGED, { type: "disband", members });
          return;
        }

        if (Array.isArray(result) && result.length > 0) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${member.charAt(0).toUpperCase() + member.slice(1)
                } has been kicked from the party`,
            })
          );
          // Those still in the party, the leader among them, get the list as it now is.
          const kickedNotice = `${currentPlayer.username.charAt(0).toUpperCase() +
            currentPlayer.username.slice(1)
            } has kicked ${member.charAt(0).toUpperCase() + member.slice(1)
            } from the party`;
          const view = { leader: await parties.getPartyLeader(partyId), raid: await parties.isRaid(partyId) };
          result.forEach(async (m: string) => {
            const isKicker = m.toLowerCase() === currentPlayer.username.toLowerCase();
            await runOnPlayer(m, "party-update", { members: result, notice: isKicker ? null : kickedNotice, ...view });
          });

          const partyLeader = await parties.getPartyLeader(partyId);
          if (partyLeader && result.length > 0) {
            await syncPartyLayers(partyLeader, result, playerCache, sendAnimationTo);
          }

          // The kicked player is not on that list: they are told they have no party.
          if (await runOnPlayer(member, "party-cleared", { message: `You have been kicked from the party` })) {
            listener.emit(Events.PARTY_CHANGED, { type: "kick", username: currentPlayer.username, kickedUsername: member, members: [member] });
          }
        }

        break;
      }

      case "LEAVE_PARTY": {
        if (!currentPlayer) return;

        const partyId = await parties.getPartyId(currentPlayer.username);
        if (!partyId) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You are not in a party" })
          );
          return;
        }

        const members = await parties.getPartyMembers(partyId);
        if (!members || members?.length === 0) {
          sendPacket(
            wt,
            packetManager.notify({ message: "You are not in a party" })
          );
          return;
        }

        const leaderBefore = await parties.getPartyLeader(partyId);
        const result = await parties.leave(currentPlayer.username);

        const type = typeof result;
        // An empty list is the party system's answer when nobody was removed.
        if (result === false || (Array.isArray(result) && result.length === 0)) {
          sendPacket(
            wt,
            packetManager.notify({ message: "Failed to leave party" })
          );
          return;
        }

        if (type === "boolean" && result) {
          members.forEach(async (member: string) => {
            await runOnPlayer(member, "party-cleared", { message: "The party has been disbanded" });
          });
          listener.emit(Events.PARTY_CHANGED, { type: "disband", members });
          // Local: a vanished player is only ever spawned for the party members on this node (INVITATION_RESPONSE).
          if (currentPlayer.isVanished) {
            for (const member of members) {
              const session_id = await player.getSessionIdByUsername(member);
              const pm = session_id && playerCache.get(session_id);
              if (pm && pm.wt && pm.id !== currentPlayer.id) {
                forgetLook(pm.wt, String(currentPlayer.id));
                sendPacket(pm.wt, packetManager.despawnPlayer(currentPlayer.id));
              }
            }
          }
          return;
        }

        if (type === "object" && (result as string[]).length > 0) {
          // and the hidden members of another node in view are no longer shown (cluster mode)
          await partyViewChanged(currentPlayer, () => {
            clearParty(currentPlayer);
            playerCache.set(currentPlayer.id, currentPlayer);
          });
          sendPacket(wt, packetManager.updateParty({ members: [] }));
          listener.emit(Events.PARTY_CHANGED, { type: "leave", username: currentPlayer.username, members: [currentPlayer.username] });

          const leftNotice = `${currentPlayer.username.charAt(0).toUpperCase() +
            currentPlayer.username.slice(1)
            } has left the party`;
          const view = { leader: await parties.getPartyLeader(partyId), raid: await parties.isRaid(partyId) };
          (result as string[]).forEach(async (member: string) => {
            await runOnPlayer(member, "party-update", { members: result, notice: leftNotice, ...view });
          });
          // The leader left and the lead went to the next member.
          if (view.leader && leaderBefore && view.leader.toLowerCase() !== leaderBefore.toLowerCase()) {
            const message = newLeaderNotice(view.leader);
            for (const member of (result as string[])) {
              await deliverToPlayer(member, packetManager.notify({ message }));
            }
          }

          if ((result as string[]).length > 0) {
            const remainingPartyId = await parties.getPartyId((result as string[])[0]);
            if (remainingPartyId) {
              const partyLeader = await parties.getPartyLeader(remainingPartyId);
              if (partyLeader) {
                await syncPartyLayers(partyLeader, result as string[], playerCache, sendAnimationTo);
              }
            }
          }
          if (currentPlayer.isVanished) {
            for (const member of (result as string[])) {
              const session_id = await player.getSessionIdByUsername(member);
              const pm = session_id && playerCache.get(session_id);
              if (pm && pm.wt && pm.id !== currentPlayer.id) {
                forgetLook(pm.wt, String(currentPlayer.id));
                sendPacket(pm.wt, packetManager.despawnPlayer(currentPlayer.id));
              }
            }
          }
        }
        break;
      }

      case "DISBAND_GUILD": {
        if (!currentPlayer) return;

        const guildId = currentPlayer.guild_id;
        if (!guildId) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        const isLeader = await guilds.isGuildLeader(currentPlayer.username);
        if (!isLeader) {
          sendPacket(wt, packetManager.notify({ message: "You are not the guild leader" }));
          return;
        }

        const members = await guilds.getGuildMembers(guildId);
        if (!members || members.length === 0) {
          sendPacket(wt, packetManager.notify({ message: "Your guild has no members" }));
          return;
        }

        // First, so nobody is told of a disband the guild refused (a transfer got there first).
        if (!(await guilds.disband(currentPlayer.username))) {
          sendPacket(wt, packetManager.notify({ message: "Failed to disband guild" }));
          return;
        }

        for (const member of members) {
          await runOnPlayer(member, "guild-disbanded", { notice: member.toLowerCase() !== currentPlayer.username.toLowerCase() });
        }

        listener.emit(Events.GUILD_CHANGED, { type: "disband", guildId, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username });

        break;
      }

      case "LEAVE_GUILD": {
        if (!currentPlayer) return;

        const guildId = currentPlayer.guild_id;
        if (!guildId) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        const isLeader = await guilds.isGuildLeader(currentPlayer.username);
        if (isLeader) {
          sendPacket(wt, packetManager.notify({ message: "You cannot leave your own guild." }));
          return;
        }

        const members = await guilds.getGuildMembers(guildId);
        if (!members || members.length === 0) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        const result = await guilds.leave(currentPlayer.username);

        // No one left is a leave refused (the Guild Master never leaves) or not written.
        if (!result || (Array.isArray(result) && result.length === 0)) {
          sendPacket(wt, packetManager.notify({ message: "Failed to leave guild" }));
          return;
        }

        listener.emit(Events.GUILD_CHANGED, { type: "leave", guildId, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username });

        currentPlayer.guild_id = null;
        currentPlayer.guild = [];
        currentPlayer.guild_name = null;
        playerCache.set(currentPlayer.id, currentPlayer);

        broadcastPlayerUpdate(currentPlayer);
        sendPacket(wt, packetManager.updateGuild({ members: [] }));
        await pushGuild(guildId);

        break;
      }

      case "KICK_GUILD_MEMBER": {
        if (!currentPlayer) return;

        const guildId = currentPlayer.guild_id;
        if (!guildId) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        const memberUsername = (data as any)?.username;
        if (!memberUsername || typeof memberUsername !== "string") {
          sendPacket(wt, packetManager.notify({ message: "Please provide a username" }));
          return;
        }
        if (!guildEditOk(wt, type)) return;
        const kicked = await guilds.kick(currentPlayer.username, memberUsername);
        if (!guildDone(wt, kicked)) return;
        sendPacket(wt, packetManager.notify({ message: `${memberUsername} has been kicked from the guild` }));
        await pushGuild(guildId);
        await kickedFromGuild(currentPlayer, guildId, memberUsername);

        break;
      }

      case "GUILD_PROMOTE":
      case "GUILD_DEMOTE": {
        if (!currentPlayer) return;
        const target = (data as any)?.username;
        if (typeof target !== "string" || !target) return;
        if (!guildEditOk(wt, type)) return;
        const up = type === "GUILD_PROMOTE";
        const result = up ? await guilds.promote(currentPlayer.username, target) : await guilds.demote(currentPlayer.username, target);
        if (!guildDone(wt, result)) return;
        await pushGuild(currentPlayer.guild_id);
        listener.emit(Events.GUILD_CHANGED, { type: up ? "promote" : "demote", guildId: currentPlayer.guild_id, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username, targetUsername: target });
        break;
      }

      case "GUILD_SET_MOTD": {
        if (!currentPlayer) return;
        if (!guildEditOk(wt, type)) return;
        const result = await guilds.setMotd(currentPlayer.username, (data as any)?.motd);
        if (!guildDone(wt, result) || result.changed === false) return;
        await pushGuild(currentPlayer.guild_id);
        listener.emit(Events.GUILD_CHANGED, { type: "motd", guildId: currentPlayer.guild_id, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username });
        break;
      }

      case "GUILD_SET_NOTE": {
        if (!currentPlayer) return;
        const { username: target, note, officer } = (data as any) || {};
        if (typeof target !== "string" || !target) return;
        if (!guildEditOk(wt, officer === true ? "GUILD_SET_OFFICER_NOTE" : type)) return;
        const result = await guilds.setNote(currentPlayer.username, target, note, officer === true);
        if (!guildDone(wt, result) || result.changed === false) return;
        await pushGuild(currentPlayer.guild_id);
        listener.emit(Events.GUILD_CHANGED, { type: "note", guildId: currentPlayer.guild_id, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username, targetUsername: target });
        break;
      }

      case "GUILD_ADD_RANK":
      case "GUILD_EDIT_RANK":
      case "GUILD_DELETE_RANK": {
        if (!currentPlayer) return;
        if (!guildEditOk(wt, type)) return;
        const body = (data as any) || {};
        const result = type === "GUILD_ADD_RANK" ? await guilds.addRank(currentPlayer.username, body.name)
          : type === "GUILD_EDIT_RANK" ? await guilds.editRank(currentPlayer.username, Number(body.index), { name: body.name, permissions: body.permissions })
          : await guilds.deleteRank(currentPlayer.username);
        if (!guildDone(wt, result) || result.changed === false) return;
        await pushGuild(currentPlayer.guild_id);
        listener.emit(Events.GUILD_CHANGED, { type: "rank", guildId: currentPlayer.guild_id, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username });
        break;
      }

      case "GUILD_TRANSFER_LEADER": {
        if (!currentPlayer) return;
        const target = (data as any)?.username;
        if (typeof target !== "string" || !target) return;
        if (!guildEditOk(wt, type)) return;
        const result = await guilds.transferLeader(currentPlayer.username, target);
        if (!guildDone(wt, result)) return;
        await pushGuild(currentPlayer.guild_id);
        listener.emit(Events.GUILD_CHANGED, { type: "transfer", guildId: currentPlayer.guild_id, guildName: currentPlayer.guild_name, playerUsername: currentPlayer.username, targetUsername: target });
        break;
      }

      case "CREATE_GUILD": {
        if (!currentPlayer) return;
        if (currentPlayer.isGuest) {
          sendPacket(wt, packetManager.notify({ message: "Please create an account to use that feature." }));
          return;
        }
        if (subscriptionLocked(wt, currentPlayer, "guild")) return;

        const guildName = (data as any)?.name;
        if (!guildName || !guildName.trim()) {
          sendPacket(wt, packetManager.notify({ message: "Please provide a guild name" }));
          return;
        }

        const alreadyInGuild = await guilds.isInGuild(currentPlayer.username);
        if (alreadyInGuild) {
          sendPacket(wt, packetManager.notify({ message: "You are already in a guild" }));
          return;
        }

        const nameExists = await guilds.exists(guildName.trim());
        if (nameExists) {
          sendPacket(wt, packetManager.notify({ message: "A guild with that name already exists" }));
          return;
        }

        const result = await guilds.create(currentPlayer.username.toLowerCase(), guildName.trim());
        if (!result) {
          sendPacket(wt, packetManager.notify({ message: "Failed to create guild" }));
          return;
        }

        const guildId = await guilds.getGuildId(currentPlayer.username);
        currentPlayer.guild_id = guildId;
        currentPlayer.guild = result as string[];
        currentPlayer.guild_name = guildName.trim();
        playerCache.set(currentPlayer.id, currentPlayer);

        broadcastPlayerUpdate(currentPlayer);
        await pushGuild(guildId);
        sendPacket(wt, packetManager.notify({ message: `Guild "${guildName.trim()}" created successfully` }));
        listener.emit(Events.GUILD_CHANGED, { type: "create", guildId: currentPlayer.guild_id, guildName: guildName.trim(), playerUsername: currentPlayer.username });
        break;
      }

      case "INVITE_GUILD": {
        const invited_user = (data as any).id;
        const invitedUser = entityById(invited_user);
        const invitedUserUsername = invitedUser?.username || invited_user;
        if (!currentPlayer || !invited_user || !invitedUserUsername) return;

        if (currentPlayer.isGuest) {
          sendPacket(wt, packetManager.notify({ message: "Please create an account to use that feature." }));
          return;
        }
        if (subscriptionLocked(wt, currentPlayer, "guild")) return;

        if (invitedUser.isGuest) {
          sendPacket(wt, packetManager.notify({
            message: `${invitedUserUsername.charAt(0).toUpperCase() + invitedUserUsername.slice(1)} is a guest and cannot join a guild.`,
          }));
          return;
        }

        const guildId = currentPlayer.guild_id;
        if (!guildId) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        if (!(await guilds.can(currentPlayer.username, GuildPermission.INVITE))) {
          sendPacket(wt, packetManager.notify({ message: refusalText.no_permission }));
          return;
        }

        const invitedUserInGuild = await guilds.isInGuild(invitedUserUsername);
        if (invitedUserInGuild) {
          sendPacket(wt, packetManager.notify({
            message: `${invitedUserUsername.charAt(0).toUpperCase() + invitedUserUsername.slice(1)} is already in a guild`,
          }));
          return;
        }

        const player_username =
          currentPlayer.username.charAt(0).toUpperCase() +
          currentPlayer.username.slice(1);

        const guildName = currentPlayer.guild_name || "Unknown Guild";

        const invite_data = {
          action: "INVITE_GUILD",
          message: `${player_username} wants to invite you to join "${guildName}"`,
          originator: currentPlayer.id.toString(),
          authorization: randomBytes(16).toString(),
        };

        // The one invited is a player in sight on this node.
        await offerInvitation(currentPlayer, invitedUserUsername, invite_data);
        sendPacket(
          wt,
          packetManager.notify({
            message: `Invitation sent to ${invitedUserUsername.charAt(0).toUpperCase() + invitedUserUsername.slice(1)}`,
          })
        );
        break;
      }

      case "GUILD_CHAT": {
        if (!currentPlayer) return;
        if (subscriptionLocked(wt, currentPlayer, "guild_chat")) return;

        const { message } = data as any;
        // As /guild: the chat cap, the rate limit, mutes and ignores.
        if (!channelLineOk(wt, message)) return;

        const guildId = currentPlayer.guild_id;
        if (!guildId) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        const allMembers = await guilds.getGuildMembers(guildId);
        if (!allMembers || allMembers.length === 0) {
          sendPacket(wt, packetManager.notify({ message: "You are not in a guild" }));
          return;
        }

        if (!(await guilds.can(currentPlayer.username, GuildPermission.GUILD_CHAT_SPEAK))) {
          sendPacket(wt, packetManager.notify({ message: refusalText.no_permission }));
          return;
        }

        const guildMembers = await guilds.listeners(guildId, GuildPermission.GUILD_CHAT_LISTEN);
        const guildHearing = await chatHearing(currentPlayer.username, "guild", message, guildMembers);
        const guildLine = await chatLinksOf(message);
        for (const member of withSender(guildMembers, currentPlayer.username)) {
          if (!guildHearing.has(String(member).toLowerCase())) continue;
          await deliverToPlayer(
            member,
            packetManager.guildChat({
              id: wt.data.id,
              message: guildLine.message,
              ...(guildLine.links.length > 0 ? { links: guildLine.links } : {}),
              username:
                currentPlayer.username.charAt(0).toUpperCase() +
                currentPlayer.username.slice(1),
            })
          );
        }

        if (!guildHearing.muted) listener.emit(Events.GUILD_CHAT, { player: currentPlayer, message, guildMembers, guildId } as any);
        break;
      }

      case "OFFICER_CHAT": {
        if (!currentPlayer) return;
        await officerChat(wt, currentPlayer, (data as any)?.message);
        break;
      }

      case "INVITE_PARTY": {
        const invited_user = (data as any).id;
        const invitedUser = entityById(invited_user);
        const invitedUserUsername = invitedUser?.username || invited_user;
        if (!currentPlayer || !invited_user || !invitedUserUsername) return;

        if (currentPlayer.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({
              message: "Please create an account to use that feature.",
            })
          );
          return;
        }
        if (subscriptionLocked(wt, currentPlayer, "party")) return;

        if (invitedUser.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${invitedUserUsername.charAt(0).toUpperCase() +
                invitedUserUsername.slice(1)
                } is a guest and cannot be invited to a party.`,
            })
          );
          return;
        }

        const partyId = await parties.getPartyId(currentPlayer.username);
        if (partyId) {

          const isLeader = await parties.isPartyLeader(currentPlayer.username);
          if (!isLeader) {
            sendPacket(
              wt,
              packetManager.notify({ message: "You are not the party leader" })
            );
            return;
          }
          if (!canInvite((await parties.getPartyMembers(partyId)).length)) {
            sendPacket(wt, packetManager.notify({ message: "Your party is full." }));
            return;
          }
        }

        const invitedUserPartyId = await parties.getPartyId(
          invitedUserUsername
        );

        if (invitedUserPartyId) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${invitedUserUsername.charAt(0).toUpperCase() +
                invitedUserUsername.slice(1)
                } is already in a party`,
            })
          );
          return;
        }

        const invitedUserLeader = await parties.isPartyLeader(
          invitedUserUsername
        );
        if (invitedUserLeader) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${invitedUserUsername.charAt(0).toUpperCase() +
                invitedUserUsername.slice(1)
                } is already in a party`,
            })
          );
          return;
        }

        const player_username =
          currentPlayer.username.charAt(0).toUpperCase() +
          currentPlayer.username.slice(1);

        const invite_data = {
          action: "INVITE_PARTY",
          message: `${player_username} wants to invite you to their party`,
          originator: currentPlayer.id.toString(),
          authorization: randomBytes(16).toString(),
        };

        if (!invitedUser) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${invitedUserUsername.charAt(0).toUpperCase() +
                invitedUserUsername.slice(1)
                } is not online`,
            })
          );
          return;
        }

        // The one invited is a player in sight on this node.
        await offerInvitation(currentPlayer, invitedUserUsername, invite_data);
        sendPacket(
          wt,
          packetManager.notify({
            message: `Invitation sent to ${invitedUserUsername.charAt(0).toUpperCase() +
              invitedUserUsername.slice(1)
              }`,
          })
        );
        listener.emit(Events.PARTY_INVITE, { inviterUsername: currentPlayer.username, invitedUsername: invitedUserUsername });
        break;
      }

      case "IGNORE_PLAYER":
      case "UNIGNORE_PLAYER": {
        if (!currentPlayer) return;
        if (currentPlayer.isGuest) {
          sendPacket(wt, packetManager.notify({ message: "Please create an account to use that feature." }));
          return;
        }
        // Each one writes a row: the same pace as the other things a player clicks.
        if (isQuestRateLimited(String(currentPlayer.id))) return;
        // By the id of a player in sight (the menu on a character), or by name (the list of who is ignored).
        const named = entityById((data as any)?.id)?.username ?? (data as any)?.username;
        if (typeof named !== "string" || !named) return;
        await sendIgnoreAnswer(wt, type === "IGNORE_PLAYER" ? await moderation.ignore(currentPlayer, named) : await moderation.unignore(currentPlayer, named));
        break;
      }

      case "REPORT_PLAYER": {
        if (!currentPlayer) return;
        if (currentPlayer.isGuest) {
          sendPacket(wt, packetManager.notify({ message: "Please create an account to use that feature." }));
          return;
        }
        if (isQuestRateLimited(String(currentPlayer.id))) return;
        const reported = entityById((data as any)?.id)?.username ?? (data as any)?.username;
        if (typeof reported !== "string" || !reported) return;
        await sendReport(wt, currentPlayer, reported, (data as any)?.category, (data as any)?.details);
        break;
      }

      case "ADD_FRIEND": {
        const id = (data as any).id;
        if (!id) return;

        if (!currentPlayer) return;

        if (currentPlayer.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({
              message: "Please create an account to use that feature.",
            })
          );
          return;
        }
        if (subscriptionLocked(wt, currentPlayer, "friends")) return;

        const get_friend = entityById(id);
        if (!get_friend) return;

        if (get_friend.id === currentPlayer.id || get_friend.username.toLowerCase() === currentPlayer.username.toLowerCase()) {
          sendPacket(
            wt,
            packetManager.notify({
              message: "You cannot add yourself as a friend.",
            })
          );
          return;
        }

        const player_username =
          currentPlayer.username.charAt(0).toUpperCase() +
          currentPlayer.username.slice(1);

        if (get_friend.isGuest) {
          sendPacket(
            wt,
            packetManager.notify({
              message: `${get_friend.username.charAt(0).toUpperCase() +
                get_friend.username.slice(1)
                } is a guest and cannot be added as a friend.`,
            })
          );
          return;
        }

        const invite_data = {
          action: "FRIEND_REQUEST",
          message: `${player_username} wants to add you as a friend`,
          originator: currentPlayer.id.toString(),
          authorization: randomBytes(16).toString(),
        };

        // The one asked is a player in sight on this node.
        await offerInvitation(currentPlayer, get_friend.username, invite_data);
        break;
      }

      case "SUMMON_STONE_TOUCH": {
        await touchStone(currentPlayer, data);
        break;
      }

      case "INVITATION_RESPONSE": {
        const { action, originator, authorization, response } = data as any;
        if (!action || !originator || !authorization || !response) return;

        log.info(
          `Invitation response received: ${action}, ${originator}, ${authorization}, ${response}`
        );

        // A summoning stone's offer: answered on the target's node, whether or not the summoner is still here.
        if (action.toUpperCase() === "SUMMON_STONE") {
          const summonInvite = await invitations.take(authorization);
          const summon = summonInvite?.summon;
          if (!summonInvite || !summon || summonInvite.action !== action || summonInvite.originator !== originator) {
            // An answer that does not match leaves the invitation open, as the others do.
            if (summonInvite) await invitations.add(summonInvite);
            sendPacket(wt, packetManager.notify({ message: summonInvite ? "Invitation not found or has already been processed" : "The summon has expired." }));
            break;
          }
          const summoner = summonInvite.originatorName;
          const key = stoneKey(summon.map, summon.stone);
          // Held in a cutscene: refused, as SUMMON refuses it. The summoner is told; the target is not shown an admin command.
          const heldInScene = async (): Promise<boolean> => {
            if (!isHeld(currentPlayer)) return false;
            sendPacket(wt, packetManager.notify({ message: "You cannot be summoned during a cutscene." }));
            await deliverToPlayer(summoner, packetManager.notify({ message: `${shownName(currentPlayer.username)} is in a cutscene.` }));
            return true;
          };
          const shownTarget = shownName(currentPlayer.username);
          try {
            if (String(summonInvite.target ?? "").toLowerCase() !== currentPlayer.username.toLowerCase()) break;
            if (response.toUpperCase() !== "ACCEPT") {
              await deliverToPlayer(summoner, packetManager.notify({ message: `${shownTarget} declined the summon.` }));
              break;
            }
            // Things may have changed since it was asked: the target died or walked into a dungeon.
            const problem = targetProblem(currentPlayer, false);
            if (problem) {
              sendPacket(wt, packetManager.notify({ message: problem }));
              await deliverToPlayer(summoner, packetManager.notify({ message: problem }));
              break;
            }
            if (await heldInScene()) break;
            if (await summonMove(currentPlayer, summonSpot({ map: summon.map, x: summon.x, y: summon.y }), null)) {
              await deliverToPlayer(summoner, packetManager.notify({ message: `${shownTarget} has been summoned.` }));
            } else {
              sendPacket(wt, packetManager.notify({ message: "The summon failed." }));
            }
          } finally {
            await summonClaims.release(key, currentPlayer.username, summoner);
          }
          break;
        }

        const inviterGone = () => sendPacket(
          wt,
          packetManager.notify({
            message:
              "Unable to process invitation - user not found or has disconnected",
          })
        );
        const notFound = () => sendPacket(wt, packetManager.notify({ message: "Invitation not found or has already been processed" }));

        if (action.toUpperCase() === "TRADE_REQUEST") {
          const inviter = playerCache.get(originator);
          if (!inviter) {
            if (await answerTradeIfAcross(wt, currentPlayer, originator, authorization, response)) break;
            inviterGone();
            return;
          }

          const invite = inviter.invitations.find((inv: any) => inv.authorization === authorization);
          if (!invite || invite.action !== action || invite.originator !== originator) {
            notFound();
            return;
          }

          inviter.invitations = inviter.invitations.filter((inv: any) => inv.authorization !== authorization);
          playerCache.set(inviter.id, inviter);

          // Answered by someone it was not sent to: it is spent, and nothing comes of it.
          if (invite.target !== currentPlayer.id.toString()) break;
          if (response.toUpperCase() !== "ACCEPT") {
            sendPacket(inviter.wt, packetManager.notify({ message: `${shownName(currentPlayer.username)} declined your trade request` }));
            break;
          }
          // Things may have changed since it was asked: one walked off, or began another trade.
          const refusal = tradeRefusal(currentPlayer, inviter);
          const trade = refusal ?? trades.open(inviter, currentPlayer);
          if (typeof trade === "string") {
            sendPacket(wt, packetManager.notify({ message: trade }));
            break;
          }
          await sendTradeState(trade);
          break;
        }

        if (action.toUpperCase() === "DUEL_REQUEST") {
          const inviter = playerCache.get(originator);
          if (!inviter) {
            // The challenger may be held by another node, which then holds the challenge too: it is asked.
            if (!(await answerDuelAcross(wt, currentPlayer, originator, authorization, response))) inviterGone();
            return;
          }

          const invite = inviter.invitations.find((inv: any) => inv.authorization === authorization);
          if (!invite || invite.action !== action || invite.originator !== originator) {
            notFound();
            return;
          }

          inviter.invitations = inviter.invitations.filter((inv: any) => inv.authorization !== authorization);
          playerCache.set(inviter.id, inviter);

          // Only the intended target can answer it.
          if (invite.target !== currentPlayer.id.toString()) break;
          if (response.toUpperCase() !== "ACCEPT") {
            sendPacket(inviter.wt, packetManager.notify({ message: `${shownName(currentPlayer.username)} declined your duel challenge` }));
            break;
          }
          // Re-validate — things may have changed since the request was sent.
          const refusal = duelRefusal(currentPlayer, inviter) ?? (await duelPlaceRefusal(currentPlayer, inviter));
          if (refusal) {
            sendPacket(wt, packetManager.notify({ message: refusal }));
            break;
          }
          if (!beginDuel(inviter, currentPlayer)) sendPacket(wt, packetManager.notify({ message: "The duel could not be started." }));
          break;
        }

        const invite = await invitations.take(authorization);
        // Without a cluster an inviter who left took their invitations along: they are said to be gone, as before.
        const inviterOnline = invite ? await isOnline(invite.originatorName) : clusterEnabled() || !!playerCache.get(originator);
        if (!inviterOnline) {
          inviterGone();
          return;
        }

        if (!invite || invite.action !== action || invite.originator !== originator) {
          // An answer that does not match leaves the invitation open, as before.
          if (invite) await invitations.add(invite);
          notFound();
          return;
        }

        // Subscription locks on accepting an invitation (a trade is checked with the trade itself). The invitation stays open.
        if (response.toUpperCase() === "ACCEPT") {
          const lockOfInvitation = ({ INVITE_PARTY: "party", INVITE_GUILD: "guild", FRIEND_REQUEST: "friends" } as Record<string, string>)[action.toUpperCase()];
          if (lockOfInvitation && subscriptionLocked(wt, currentPlayer, lockOfInvitation)) {
            await invitations.add(invite);
            return;
          }
        }

        // The inviter's side (notices, their cached party or guild) is reached by name, on whichever node holds them.
        const inviterName = invite.originatorName;

        switch (action.toUpperCase()) {

          case "FRIEND_REQUEST": {
            if (response.toUpperCase() === "ACCEPT") {

              const updatedCurrentPlayersFriendsList = await friends.add(
                currentPlayer.username.toLowerCase(),
                inviterName.toLowerCase()
              );

              const updatedFriendsList = await friends.add(
                inviterName.toLowerCase(),
                currentPlayer.username.toLowerCase()
              );

              currentPlayer.friends = updatedCurrentPlayersFriendsList;
              playerCache.set(currentPlayer.id, currentPlayer);

              sendPacket(
                wt,
                packetManager.updateFriends({
                  friends: updatedCurrentPlayersFriendsList,
                })
              );

              await deliverToPlayer(
                inviterName,
                packetManager.notify({
                  message: `You are now friends with ${currentPlayer.username.charAt(0).toUpperCase() +
                    currentPlayer.username.slice(1)
                    }`,
                })
              );

              await sendFriends(inviterName, updatedFriendsList);
              await greetContacts(currentPlayer, [inviterName]);

              // only an accepted request makes friends
              listener.emit(Events.FRIEND_ADDED, { type: "add", playerUsername: currentPlayer.username, friendUsername: inviterName });
            }
            break;
          }
          // Roles are inverted here: the one who made the offer is the joiner, and the one answering is the party's leader.
          case "RAID_CONVERT": {
            const joinerName = inviterName;
            const full = () => deliverToPlayer(joinerName, packetManager.notify({ message: "The party is full" }));
            if (response.toUpperCase() !== "ACCEPT") {
              await full();
              break;
            }
            const partyId = await parties.getPartyId(currentPlayer.username);
            if (!partyId || !(await parties.isPartyLeader(currentPlayer.username))) {
              sendPacket(wt, packetManager.notify({ message: "You are not the party leader" }));
              await full();
              break;
            }
            // The offer was for one party: the leader leading another now, or that party no longer at the size that asks, does not convert.
            if (invite.partyId !== partyId || joinOutcome((await parties.getPartyMembers(partyId)).length, await parties.isRaid(partyId)) !== "convert") {
              await full();
              break;
            }
            // Things may have changed since the offer: the joiner left, or joined another party.
            if (!(await isOnline(joinerName)) || (await parties.isInParty(joinerName))) {
              sendPacket(wt, packetManager.notify({ message: `${capital(joinerName)} can no longer join your party` }));
              break;
            }
            await parties.setRaid(partyId);
            const members = await parties.add(joinerName.toLowerCase(), partyId);
            if (!members || members.length === 0) {
              sendPacket(wt, packetManager.notify({ message: "Failed to join party" }));
              await full();
              break;
            }
            await announceJoin(joinerName, currentPlayer.username, partyId, members);
            listener.emit(Events.PARTY_CHANGED, { type: "join", username: joinerName, members });
            break;
          }
          case "INVITE_PARTY": {

            const partyId = await parties.getPartyId(inviterName);
            let updatedPartyMembers: string[] | boolean = false;
            if (response.toUpperCase() === "ACCEPT") {

              if (partyId) {

                // The party may be full: a joiner past five asks the leader to make it a raid group, and at the cap there is no room.
                const outcome = joinOutcome((await parties.getPartyMembers(partyId)).length, await parties.isRaid(partyId));
                if (outcome === "full") {
                  sendPacket(wt, packetManager.notify({ message: "The party is full" }));
                  return;
                }
                if (outcome === "convert") {
                  await offerRaidConvert(currentPlayer, (await parties.getPartyLeader(partyId)) || inviterName, partyId);
                  return;
                }

                updatedPartyMembers = await parties.add(
                  currentPlayer.username.toLowerCase(),
                  partyId
                );
                // An empty list is the party system's answer when the player was not added.
                if (!updatedPartyMembers || updatedPartyMembers.length === 0) {
                  sendPacket(
                    wt,
                    packetManager.notify({ message: "Failed to join party" })
                  );
                  return;
                }
                // Notices, the new list for everyone, contacts, layers and vanished members.
                await announceJoin(currentPlayer.username, inviterName, partyId, updatedPartyMembers as string[], currentPlayer);
              } else {

                updatedPartyMembers = await parties.create(
                  inviterName.toLowerCase(),
                  currentPlayer.username.toLowerCase()
                );
                if (!updatedPartyMembers) {
                  sendPacket(
                    wt,
                    packetManager.notify({ message: "Failed to create party" })
                  );
                  return;
                }
                // The new party's two members, the leader and the joiner, are shown it as for any join.
                const createdId = await parties.getPartyId(inviterName);
                await announceJoin(currentPlayer.username, inviterName, createdId as number, updatedPartyMembers as string[], currentPlayer);
              }
            }
            // Only a join is a join: a declined invitation leaves this false.
            if (Array.isArray(updatedPartyMembers) && updatedPartyMembers.length > 0) {
              listener.emit(Events.PARTY_CHANGED, { type: "join", username: currentPlayer.username, members: updatedPartyMembers } as any);
            }
            break;
          }
          case "INVITE_GUILD": {
            if (response.toUpperCase() === "ACCEPT") {

              // A guest is never sent one from this node; one sent by name from another node could not tell.
              if (currentPlayer.isGuest) {
                sendPacket(wt, packetManager.notify({ message: "Please create an account to use that feature." }));
                return;
              }

              const guildId = await guilds.getGuildId(inviterName);
              if (!guildId) {
                sendPacket(wt, packetManager.notify({ message: "That guild no longer exists" }));
                return;
              }

              if (!(await guilds.can(inviterName, GuildPermission.INVITE))) {
                sendPacket(wt, packetManager.notify({ message: "The inviter can no longer invite to the guild" }));
                return;
              }

              const targetInGuild = await guilds.isInGuild(currentPlayer.username);
              if (targetInGuild) {
                sendPacket(wt, packetManager.notify({ message: "You are already in a guild" }));
                return;
              }

              const updatedGuildMembers = await guilds.add(
                currentPlayer.username.toLowerCase(),
                guildId
              );
              if (!updatedGuildMembers || updatedGuildMembers.length === 0) {
                sendPacket(wt, packetManager.notify({ message: "Failed to join guild" }));
                return;
              }

              const guildName = await guilds.getGuildName(guildId);

              await deliverToPlayer(inviterName, packetManager.notify({
                message: `${currentPlayer.username} has joined your guild`,
              }));

              currentPlayer.guild_id = guildId;
              currentPlayer.guild = updatedGuildMembers;
              currentPlayer.guild_name = guildName;
              playerCache.set(currentPlayer.id, currentPlayer);

              broadcastPlayerUpdate(currentPlayer);
              await pushGuild(guildId);
              await greetContacts(currentPlayer, updatedGuildMembers);
              listener.emit(Events.GUILD_CHANGED, { type: "join", guildId, guildName, playerUsername: currentPlayer.username });
            }
            break;
          }
        }
        break;
      }

      case "REMOVE_FRIEND": {
        const id = (data as any).id;
        const username = (data as any).username;

        if (!currentPlayer) return;

        let get_friend;
        if (id) {
          get_friend = playerCache.get(id);
        } else if (username) {

          get_friend = Object.values(playerCache.list()).find(
            (p: any) => p.username.toLowerCase() === username.toLowerCase()
          );

          if (!get_friend) {
            get_friend = await player.findPlayerInDatabase(username);

            if (Array.isArray(get_friend) && get_friend.length > 0) {
              get_friend = get_friend[0];
            }
          }
        }

        const updatedFriendsList = await friends.remove(
          currentPlayer.username.toLowerCase(),
          get_friend?.username?.toLowerCase() || username.toLowerCase()
        );

        const updatedCurrentPlayersFriendsList = await friends.remove(
          get_friend?.username?.toLowerCase() || username.toLowerCase(),
          currentPlayer.username.toLowerCase()
        );

        currentPlayer.friends = updatedFriendsList;
        playerCache.set(currentPlayer.id, currentPlayer);

        // Online here or, in a cluster, on another node (then only their name was found here).
        await sendFriends(get_friend?.username?.toLowerCase() || username.toLowerCase(), updatedCurrentPlayersFriendsList);

        sendPacket(
          wt,
          packetManager.updateFriends({ friends: updatedFriendsList })
        );
        listener.emit(Events.FRIEND_REMOVED, { type: "remove", playerUsername: currentPlayer.username, friendUsername: get_friend.username });
        break;
      }
  }
}
