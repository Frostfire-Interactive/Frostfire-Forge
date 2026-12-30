import log from "../../modules/logger";
import { byAnyCase } from "../../modules/lookup";
import { getIconUrl } from "../../modules/spriteSheetManager";
import assetCache from "../../services/assetCache";
import playerCache from "../../services/playermanager";
import { deliverToPlayer, isOnline } from "../../cluster/deliver";
import { entityById, mirrorByUsername, playerLayer } from "../../cluster/mirrors";
import { fitsInRoom, type BagRoom } from "../../cluster/remoteitems";
import { STAT_INT_MAX, sendGrant, sendRewards, setGrantApplier, setRewardApplier, type GrantBody, type GrantOutcome, type RewardBody } from "./remotereward";
import { atomically, nothingWritten } from "../../services/batch";
import { grants } from "../../cluster/grants";
import { clusterEnabled } from "../../cluster/config";
import { grantWrittenBefore, recordGrantWrite } from "../grantwrites";
import { setCopperCap } from "../itembounds";
import { packetManager } from "../../socket/packet_manager";
import bags from "../bags";
import currency from "../currency";
import { Events, listener } from "../events";
import { setting } from "../gamesettings/store";
import inventory from "../inventory";
import { slotPerCopyOf } from "../itembinding";
import lootTable, { isGear } from "../lootTable";
import { dungeonDefs } from "../dungeons/definitions";
import { gearPeriod, lootTableIn, type DungeonMode } from "../dungeons/modes";
import { dungeonProgress } from "../dungeons/progress";
import { itemsReceived } from "../lootview";
import { credit, stillNeeds } from "../quests/objectives";
import { markersFor } from "../quests/markers";
import { corpseEmptyMs, corpseWithLootMs, CreatureFlags, randInt, yards } from "./constants";
import { bossShares } from "./bossloot";
import { CorpseLootStore, splitCopper, type CorpseItem } from "./loot";
import { isCopyKey } from "../dungeons/copykey";
import { baseKillXp, distributeKillXp, groupBonus, rankMultiplier, REWARD_RANGE_YD } from "./rewards";
import { AIState, type CreatureInstance, type CreatureTemplate } from "./types";
import { sameName } from "../../modules/names";
import { died, lootKnown, lootTaken, setLootOf, stayOf, bodyState, type BodyOf } from "../activities/bodies";
import { gainXp, showXp } from "../xpgain";

export const corpseLoot = new CorpseLootStore();
setLootOf((creatureId) => [...(corpseLoot.get(creatureId)?.owners ?? [])].filter((name) => corpseLoot.canLoot(creatureId, name)));

/** Players must be this close to a corpse to loot it (matches loot chests). */
export const LOOT_RANGE_PX = 120;

const lower = (s: unknown) => String(s ?? "").toLowerCase();
const normMap = (map: unknown) => String(map ?? "").replaceAll(".json", "");

function send(wt: any, packets: any[]): void {
  if (!wt || !wt.send || wt.readyState !== 1) return;
  try {
    for (const p of packets) wt.send(p);
  } catch {
    // Connection closing.
  }
}

export function findPlayerByUsername(username: string): any | null {
  const target = lower(username);
  for (const p of Object.values(playerCache.list() as Record<string, any>)) {
    if (p && lower(p.username) === target) return p;
  }
  return null;
}

/** A group member by name: the player here, or the mirror of a player on a neighbouring node (cluster mode). */
export function findMemberByUsername(username: string): any | null {
  return findPlayerByUsername(username) ?? mirrorByUsername(username) ?? null;
}

function tapperPlayer(creature: CreatureInstance): any | null {
  const tap = creature.combat.tapper;
  if (!tap) return null;
  const byId = entityById(tap.playerId);
  return byId && lower(byId.username) === tap.username ? byId : findMemberByUsername(tap.username);
}

/** Tapper plus their current party, lowercased usernames. */
export function tapGroupNames(creature: CreatureInstance): string[] {
  const tap = creature.combat.tapper;
  if (!tap) return [];
  const names = new Set<string>([tap.username]);
  for (const member of tapperPlayer(creature)?.party || []) names.add(lower(member));
  return [...names];
}

/** Tap state as seen by one player: grey nameplate when someone outside their group owns the kill. */
export function tapStateFor(creature: CreatureInstance, viewerId: string): "none" | "mine" | "other" {
  const tap = creature.combat.tapper;
  if (!tap) return "none";
  if (tap.playerId === viewerId) return "mine";
  const viewer = lower(playerCache.get(viewerId)?.username);
  if (!viewer) return "other";
  if (sameName(viewer, tap.username)) return "mine";
  const party = (entityById(tap.playerId)?.party || []).map(lower);
  return party.includes(viewer) ? "mine" : "other";
}

/** Group members near enough to the corpse (same map and layer, not a ghost) to get rewards. */
export function eligibleMembers(creature: CreatureInstance): any[] {
  const range = yards(REWARD_RANGE_YD);
  const members: any[] = [];
  for (const name of tapGroupNames(creature)) {
    const p = findMemberByUsername(name);
    const pos = p?.location?.position;
    if (!p || !pos || p.isGhost) continue;
    if (normMap(p.location.map) !== creature.map) continue;
    if (creature.layerId !== null && playerLayer(p.id) !== creature.layerId) continue;
    if (Math.hypot(pos.x - creature.x, pos.y - creature.y) > range) continue;
    members.push(p);
  }
  return members;
}

export function formatMoney(copper: number): string {
  const gold = Math.floor(copper / 10000);
  const silver = Math.floor((copper % 10000) / 100);
  const c = copper % 100;
  return [gold ? `${gold} gold` : "", silver ? `${silver} silver` : "", c || (!gold && !silver) ? `${c} copper` : ""]
    .filter(Boolean)
    .join(", ");
}

async function awardXp(member: any, amount: number, creatureId: number): Promise<void> {
  const gain = await gainXp(member.username, amount, Number(member.stats?.level) || 1);
  if (gain) await showXp(member, gain, { creatureId });
}

async function creditQuests(members: any[], creature: CreatureInstance, template: CreatureTemplate): Promise<void> {
  for (const member of members) {
    try {
      const updates = await credit(member.username, "kill", String(template.id), 1);
      if (updates.length === 0) {
        listener.emit(Events.CREATURE_KILL_CREDIT, { player: member, templateId: template.id, creature, updates });
        continue;
      }
      const byQuest = new Map<number, typeof updates>();
      for (const u of updates) {
        const list = byQuest.get(u.questId) || [];
        list.push(u);
        byQuest.set(u.questId, list);
      }
      for (const [questId, questUpdates] of byQuest) {
        send(member.wt, packetManager.questProgress({ questId, updates: questUpdates }));
      }
      try {
        const map = member?.location?.map;
        if (map) {
          const markers = await markersFor(member.username, String(map));
          send(member.wt, packetManager.questMarkers({ map: String(map).replaceAll(".json", ""), markers }));
        }
      } catch {
        // Markers are best-effort on the kill path.
      }
      listener.emit(Events.CREATURE_KILL_CREDIT, { player: member, templateId: template.id, creature, updates });
    } catch (error) {
      log.error(`Creature kill credit failed for ${member.username}: ${error}`);
    }
  }
}

/** One roll of the creature's loot table, with the items' own icons. An item of type "quest" is kept only when one of
 * `looters` still needs it for an active quest's collect objective, so quest items do not fill everyone's bags. */
async function rollItems(template: CreatureTemplate, looters: string[], mode?: DungeonMode): Promise<CorpseItem[]> {
  const table = lootTableIn(template, mode);
  const rolled: CorpseItem[] = table ? ((await lootTable.roll(table)) as CorpseItem[]) : [];
  // The roll names an icon after the item; the item's own icon is the one the bags show.
  const known = ((await assetCache.get("items")) as any[]) || [];
  const out: CorpseItem[] = [];
  for (const item of rolled) {
    const def = byAnyCase(known, item.itemName);
    if (lower(def?.type) === "quest" && !looters.some((name) => stillNeeds(name, item.itemName))) continue;
    out.push(def?.icon ? { ...item, iconUrl: getIconUrl(def.icon) || item.iconUrl } : item);
  }
  return out;
}

/** Takes a member's gear of this creature for the day or week, where its mode limits it. False, and they are told, when they have had it. */
async function mayHaveGear(creature: CreatureInstance, template: CreatureTemplate, name: string): Promise<boolean> {
  const period = gearPeriod(creature.gearReset, Date.now(), { hour: Number(setting("dungeonResetHour")) || 0, weekday: Number(setting("dungeonResetDay")) || 0 });
  if (period === null) return true;
  try {
    if (await dungeonProgress.claimGear(name, template.id, creature.mode ?? "normal", period)) return true;
  } catch (error) {
    // A limit that cannot be kept takes nothing from the player.
    log.error(`The gear limit of ${name} for ${template.name} could not be kept: ${error}`);
    return true;
  }
  const member = findPlayerByUsername(name);
  if (member) send(member.wt, packetManager.notify({ message: `You already received gear from ${template.name} ${creature.gearReset === "weekly" ? "this week" : "today"}.` }));
  return false;
}

/** What is left of a member's roll when they have had this creature's gear for the day or week: everything but gear. */
async function withinGearLimit(creature: CreatureInstance, template: CreatureTemplate, name: string, items: CorpseItem[]): Promise<CorpseItem[]> {
  const known = ((await assetCache.get("items")) as any[]) || [];
  const gear = new Set(items.filter((item) => isGear(byAnyCase(known, item.itemName))));
  if (gear.size === 0 || await mayHaveGear(creature, template, name)) return items;
  return items.filter((item) => !gear.has(item));
}

const isRaid = async (map: string) => (await dungeonDefs.byMap(map))?.type === "raid";

/** Each member's items of a creature killed in a dungeon copy. A boss gives a set number of pieces to random members;
 * any other creature gives every member a roll of their own. */
async function copyShares(creature: CreatureInstance, template: CreatureTemplate, names: string[]): Promise<Map<string, CorpseItem[]>> {
  if (template.rank !== "boss") {
    const shares = new Map<string, CorpseItem[]>();
    for (const name of names) shares.set(name, await withinGearLimit(creature, template, name, await rollItems(template, [name], creature.mode)));
    return shares;
  }
  const raid = await isRaid(creature.map);
  const table = lootTableIn(template, creature.mode);
  const known = ((await assetCache.get("items")) as any[]) || [];
  const pieces = table ? await lootTable.drawGear(table, setting(raid ? "raidBossGear" : "dungeonBossGear")) : [];
  return bossShares(names, pieces as CorpseItem[], {
    own: (name) => rollItems(template, [name], creature.mode),
    sort: (item) => {
      const def = byAnyCase(known, item.itemName);
      return isGear(def) ? "gear" : lower(def?.type) === "quest" ? "quest" : "other";
    },
    mayHaveGear: (name) => mayHaveGear(creature, template, name),
  });
}

function tellLootable(name: string, lootable: boolean, creatureId: number): void {
  const packet = packetManager.creatureLootable({ id: creatureId, lootable });
  const here = findPlayerByUsername(name);
  // The member may be a player of a neighbouring node, who sees this corpse as a mirror.
  if (here) send(here.wt, packet);
  else void deliverToPlayer(name, packet);
}

async function createCorpseLoot(creature: CreatureInstance, template: CreatureTemplate, members: any[]): Promise<void> {
  const copper = template.gold_max > 0 ? Math.round(randInt(template.gold_min, template.gold_max) * (creature.moneyMult ?? 1)) : 0;
  const names = members.map((m) => lower(m.username));
  if (isCopyKey(creature.map)) {
    // Inside a dungeon copy every member has loot of their own. The money is rolled once: a raid's boss gives it to each of them in full, any other creature has it split.
    if (names.length === 0) return;
    const inFull = template.rank === "boss" && await isRaid(creature.map);
    const shares = inFull ? new Map(names.map((name) => [name, copper])) : splitCopper(copper, names, names[0]);
    const perUser = new Map<string, { items: CorpseItem[]; copper: number }>();
    for (const [name, items] of await copyShares(creature, template, names)) perUser.set(name, { items, copper: shares.get(name) ?? 0 });
    const personal = corpseLoot.createPersonal(creature.id, perUser);
    if (!personal || creature.state !== AIState.DEAD) {
      corpseLoot.remove(creature.id);
      return;
    }
    creature.combat.corpseUntil = Math.max(creature.combat.corpseUntil, Date.now() + corpseWithLootMs());
    // A member whose own roll is empty has nothing to loot here.
    for (const name of names) tellLootable(name, corpseLoot.canLoot(creature.id, name), creature.id);
    return;
  }
  const items = await rollItems(template, names);
  const tapper = tapperPlayer(creature);
  const groupKey = names.length > 1 && tapper?.party_id ? `party:${tapper.party_id}` : null;
  const owner = corpseLoot.pickOwner(groupKey, names);
  if (!owner) return;
  const loot = corpseLoot.create(creature.id, items, copper, [owner], names);
  // The creature may have despawned while the loot table was being rolled.
  if (!loot || creature.state !== AIState.DEAD) {
    corpseLoot.remove(creature.id);
    return;
  }
  creature.combat.corpseUntil = Math.max(creature.combat.corpseUntil, Date.now() + corpseWithLootMs());
  tellLootable(owner, true, creature.id);
}

/** What kind of creature it is, as the activities done on dead ones ask (activities/bodies.ts). */
export const bodyOf = (creature: Pick<CreatureInstance, "templateId" | "level">): BodyOf =>
  ({ type: knownTemplates.get(creature.templateId)?.creature_type ?? "", level: creature.level, template: creature.templateId });

/** How long a body stays at least for what can still be done on it. */
function activityMs(creature: CreatureInstance): number {
  const state = bodyState(creature.id);
  return state ? stayOf(bodyOf(creature), state) : 0;
}

/** Rewards for a creature that just died. Untapped kills give nothing. */
export async function handleKill(creature: CreatureInstance, template: CreatureTemplate): Promise<void> {
  // Nobody gets anything for a creature of a battleground's side: what it is worth is the battle's to say. Nor for one
  // that another called into its fight: there is no end to those.
  const members = creature.combat.tapper && creature.side === undefined && creature.calledBy === undefined ? eligibleMembers(creature) : [];
  died(creature.id, members.map((member) => lower(member.username)), isCopyKey(creature.map));
  creature.combat.corpseUntil = Math.max(creature.combat.corpseUntil, Date.now() + activityMs(creature));
  if (members.length === 0) return lootKnown(creature.id);

  // A member on a neighbouring node (a mirror) gets their share there (APPLY_REWARD). The split counts everyone.
  const local = members.filter((m) => !m.remote);
  const away = members.filter((m) => m.remote);
  const counted = members.filter((m) => !(m.remote && !m.stats));
  const xp = (template.flags & CreatureFlags.NO_XP) !== 0
    ? new Map<string, number>()
    : distributeKillXp(
      counted.map((m) => ({ username: lower(m.username), level: Number(m.stats?.level) || 1 })),
      creature.level,
      template.rank,
      template.xp_mult
    );

  const xpTask = async () => {
    for (const member of local) {
      try {
        await awardXp(member, xp.get(lower(member.username)) ?? 0, creature.id);
      } catch (error) {
        log.error(`Creature XP award failed for ${member.username}: ${error}`);
      }
    }
  };

  const awayTask = async () => {
    if (away.length === 0) return;
    try {
      const shares: RewardBody[] = away.map((m) => ({
        username: m.username,
        playerId: String(m.id),
        creatureId: creature.id,
        templateId: template.id,
        templateName: template.name,
        xp: xp.get(lower(m.username)) ?? 0,
      }));
      for (const name of await sendRewards(shares)) {
        log.warn(`Kill reward for ${name} on another node was not confirmed (creature ${creature.id})`);
      }
    } catch (error) {
      log.error(`Creature rewards for members on other nodes failed: ${error}`);
    }
  };

  await Promise.all([
    xpTask(),
    awayTask(),
    creditQuests(local, creature, template),
    createCorpseLoot(creature, template, members).catch((error) => log.error(`Corpse loot failed: ${error}`))
      .then(() => lootKnown(creature.id)),
  ]);
}

export async function applyReward(body: RewardBody, from?: string): Promise<boolean> {
  const member = playerCache.get(String(body?.playerId));
  if (!member || lower(member.username) !== lower(body.username)) return false;
  const template = knownTemplates.get(Number(body.templateId));
  if (!template) {
    log.warn(`Kill reward from ${from} for ${member.username} names creature template ${body.templateId}, which this node does not have`);
    return false;
  }
  const most = maxShareXp(template, Number(member.stats?.level) || 1);
  const xp = Number(body.xp);
  if (!Number.isFinite(xp) || xp < 0 || xp > most) {
    log.warn(`Kill reward from ${from} for ${member.username}: ${body.xp} XP is more than creature template ${template.id} gives (${most} at most)`);
    return false;
  }
  await awardXp(member, xp, Number(body.creatureId));
  await creditQuests(
    [member],
    { id: Number(body.creatureId) } as CreatureInstance,
    { id: template.id, name: template.name } as CreatureTemplate
  );
  return true;
}

let knownTemplates = new Map<number, CreatureTemplate>();
let mostCopperDropped = 0;

export function setKnownTemplates(templates: Map<number, CreatureTemplate>): Map<number, CreatureTemplate> {
  const previous = knownTemplates;
  knownTemplates = templates;
  mostCopperDropped = Math.min(STAT_INT_MAX, [...templates.values()].reduce((most, t) => Math.max(most, Number(t?.gold_max) || 0), 0));
  return previous;
}

/** The biggest group bonus there is (groupBonus, 1 to 5 members). */
const MAX_GROUP_BONUS = Math.max(...[1, 2, 3, 4, 5].map(groupBonus));

export function maxShareXp(template: CreatureTemplate, memberLevel: number): number {
  if ((template.flags & CreatureFlags.NO_XP) !== 0) return 0;
  const level = Math.max(1, Number(memberLevel) || 1);
  const creatureLevel = Math.max(1, Number(template.level_max) || 1);
  const whole = Math.max(baseKillXp(level, creatureLevel), baseKillXp(Math.max(1, level - 1), creatureLevel)) * rankMultiplier(template.rank) * Math.max(0, Number(template.xp_mult) || 0) * MAX_GROUP_BONUS;
  return Math.min(STAT_INT_MAX, Math.ceil(whole) + 1);
}

/** The most copper a corpse holds: the biggest gold_max of this node's templates. A member's share is never more than that. */
export function maxCorpseCopper(): number {
  return mostCopperDropped;
}

setRewardApplier(applyReward);
setCopperCap(() => (knownTemplates.size > 0 ? maxCorpseCopper() : null));

export type LootError = "not_found" | "too_far" | "not_allowed" | "empty" | "failed" | "full";

async function fitsInBags(username: string, items: CorpseItem[], perCopy: (name: string) => boolean): Promise<CorpseItem[]> {
  return fitsInRoom(await bagRoom(username), items, perCopy);
}

/** Which items take a bag slot a copy (worn equipment, which does not stack), from the items every node holds. */
export async function takesSlotPerCopy(): Promise<(name: string) => boolean> {
  return slotPerCopyOf((await assetCache.get("items")) as Item[]);
}

/** The room in a player's bags (fitsInBags), as a looter's node sends it to a corpse's owner (LOOT_TAKE). */
export async function bagRoom(username: string): Promise<BagRoom> {
  const carried = ((await inventory.get(username)) as any[]) ?? [];
  return {
    free: (await bags.capacity(username)) - carried.length,
    held: [...new Set(carried.map((row) => lower(row.item ?? row.name)))],
  };
}

function checkLootAccess(player: any, creature: CreatureInstance | undefined): LootError | null {
  if (!creature || creature.state !== AIState.DEAD || !corpseLoot.has(creature.id)) return "empty";
  if (normMap(player?.location?.map) !== creature.map) return "not_found";
  if (creature.layerId !== null && playerLayer(player.id) !== creature.layerId) return "not_found";
  const pos = player.location.position;
  if (Math.hypot(pos.x - creature.x, pos.y - creature.y) > LOOT_RANGE_PX) return "too_far";
  if (!corpseLoot.canLoot(creature.id, player.username)) return "not_allowed";
  return null;
}

export function openCorpse(player: any, creature: CreatureInstance | undefined): { items: CorpseItem[]; copper: number } | LootError {
  const error = checkLootAccess(player, creature);
  if (error) return error;
  return { items: corpseLoot.remaining(creature!.id, player.username), copper: corpseLoot.copperOf(creature!.id, player.username) };
}

export async function takeCorpseLoot(
  player: any,
  creature: CreatureInstance | undefined,
  indices: number[] | null,
  room?: BagRoom
): Promise<{ taken: CorpseItem[]; empty: boolean; full: boolean; remaining: CorpseItem[]; copper: number } | LootError> {
  const error = checkLootAccess(player, creature);
  if (error) return error;
  const handOver = !!player.remote;
  // Only what fits in the looter's bags is taken: the rest stays on the corpse.
  const wanted = corpseLoot.remaining(creature!.id, player.username).filter((item) => !indices || indices.includes(item.index));
  const perCopy = await takesSlotPerCopy();
  const fits = handOver ? fitsInRoom(room ?? { free: 0, held: [] }, wanted, perCopy) : await fitsInBags(player.username, wanted, perCopy);
  const full = fits.length < wanted.length;
  // Looked at again: the corpse may have been looted or gone while the bags were counted.
  const loot = corpseLoot.get(creature!.id);
  if (!loot || creature!.state !== AIState.DEAD) return "empty";
  if (full && fits.length === 0 && corpseLoot.copperOf(creature!.id, player.username) <= 0) return "full";
  // Off the corpse before anything else is awaited: a second take meanwhile finds it gone.
  const result = corpseLoot.take(creature!.id, player.username, fits.map((item) => item.index));
  if (!result) return "not_allowed";

  const looterKey = lower(player.username);
  const here: string[] = [];
  const away: string[] = [];
  // Asked all at once: each lookup of a member who is not here can go to the directory.
  const members = [...result.copper.keys()].filter((name) => !(handOver && name === looterKey));
  const elsewhere = await Promise.all(members.map(async (name) => !findPlayerByUsername(name) && (!!mirrorByUsername(name) || (await isOnline(name)))));
  members.forEach((name, i) => (elsewhere[i] ? away : here).push(name));

  // The items and every share written here are kept together or not at all.
  let balances: Map<string, Currency>;
  // The items that were really added: the batch add answers nothing for a name that is not an item.
  let added: CorpseItem[] = [];
  const keys = handOver ? here : [player.username, ...here];
  try {
    balances = keys.length === 0 ? new Map() : await atomically(keys, async (batch) => {
      added = [];
      if (!handOver) {
        for (const item of result.taken) {
          if (await inventory.add(player.username, { name: item.itemName, quantity: item.quantity } as any, batch)) added.push(item);
        }
      }
      const after = new Map<string, Currency>();
      for (const name of here) {
        after.set(name, await currency.add(name, { copper: result.copper.get(name)!, silver: 0, gold: 0 }, batch));
      }
      return after;
    });
  } catch (error) {
    log.error(`Corpse loot could not be given to ${player.username}: ${error}`);
    // Nobody was given anything: it is on the corpse again, while there is one.
    if (creature!.state === AIState.DEAD) corpseLoot.restore(loot, result);
    return "failed";
  }

  for (const name of here) {
    const copper = result.copper.get(name)!;
    const newBalance = balances.get(name)!;
    const recipient = findPlayerByUsername(name);
    if (recipient?.wt) {
      send(recipient.wt, packetManager.currency(newBalance));
      send(recipient.wt, packetManager.lootReceived({ copper }));
    }
  }
  if (away.length > 0) {
    const paying = payAway(away.map((name) => ({ username: name, copper: result.copper.get(name)! })))
      .finally(() => pending.delete(paying));
    pending.add(paying);
  }
  send(player.wt, await itemsReceived(added));
  for (const item of added) {
    listener.emit(Events.PLAYER_LOOT_RETRIEVED, { player, itemName: item.itemName, quantity: item.quantity, mapName: creature!.map, x: creature!.x, y: creature!.y } as any);
  }
  // The looter has nothing left here: the corpse is empty, or (personal) their own record is. Every other member of a
  // personal corpse was told when their own record emptied, or at the kill when it rolled empty.
  // A mirror has no connection here: send() skips it, and the looter's node tells its player.
  const ownEmptied = !!loot.personal && !corpseLoot.canLoot(creature!.id, player.username);
  if (result.empty || ownEmptied) {
    send(player.wt, packetManager.creatureLootable({ id: creature!.id, lootable: false }));
  }
  const now = Date.now();
  if (result.empty) {
    creature!.combat.corpseUntil = Math.max(Math.min(creature!.combat.corpseUntil, now + corpseEmptyMs()), now + activityMs(creature!));
  } else if (ownEmptied) {
    // the looter may now do on it what loot kept them from; what others have left keeps it as it was otherwise
    creature!.combat.corpseUntil = Math.max(creature!.combat.corpseUntil, now + activityMs(creature!));
  }
  lootTaken(creature!.id);
  return {
    taken: result.taken,
    empty: result.empty,
    full,
    remaining: corpseLoot.remaining(creature!.id, player.username),
    copper: handOver ? result.copper.get(looterKey) ?? 0 : 0,
  };
}

/** The payments of shares to members on other nodes that are still under way. */
const pending = new Set<Promise<unknown>>();

/** Resolves once every share sent to another node has an outcome (tests wait on this; so can a shutdown). */
export async function grantsPaid(): Promise<void> {
  while (pending.size > 0) await Promise.allSettled([...pending]);
}

async function payAway(shares: GrantBody[]): Promise<void> {
  await Promise.all(shares.map(async (share) => {
    try {
      const outcome = await sendGrant(share);
      // Offline by now: their rows are written here, as for any offline member.
      if (outcome === "absent") await grantCopper(share, false);
      else if (outcome === "failed" || outcome === "unknown") log.warn(`Corpse money for ${share.username} (${share.copper} copper) on another node was ${outcome}`);
    } catch (error) {
      log.error(`Corpse money for ${share.username} (${share.copper} copper) was lost: ${error}`);
    }
  }));
}

async function grantCopper(body: GrantBody, mustBeHere: boolean): Promise<GrantOutcome> {
  const member = findPlayerByUsername(body.username);
  if (!member && mustBeHere) return "absent";
  const copper = Math.max(0, Math.floor(Number(body.copper) || 0));
  if (copper === 0) return "given";
  if (mustBeHere) {
    const most = maxCorpseCopper();
    if (!Number.isInteger(body.copper) || copper > most) {
      log.warn(`Corpse money of ${body.copper} copper for ${body.username} refused: no corpse of this node's creatures holds more than ${most}`);
      return "failed";
    }
  }
  // A share with a grant id is given once (cluster/grants.ts): one sent again after a lost answer finds the mark.
  const id = body.id;
  if (!id && mustBeHere && clusterEnabled()) {
    log.error(`Corpse money for ${body.username} (${copper} copper) is refused and lost: a share from another node carries no grant id, so it could be given twice`);
    return "failed";
  }
  if (id) {
    let first: boolean;
    try {
      first = await grants.firstApply(id);
    } catch (error) {
      // Without the mark a second send of this share would be given again: it is not given, and so it is lost.
      log.error(`Corpse money ${id} for ${body.username} (${copper} copper) is lost: its once-only mark could not be set, so it is not given: ${error}`);
      return "failed";
    }
    if (!first) {
      log.info(`Corpse money ${id} for ${body.username} (${copper} copper) was given before: not given again`);
      return "given";
    }
  }
  try {
    const balance = await atomically([body.username], async (batch) => {
      if (id) await recordGrantWrite(batch, id);
      return await currency.add(body.username, { copper, silver: 0, gold: 0 }, batch);
    });
    if (member?.wt) {
      send(member.wt, packetManager.currency(balance));
      // Made here from the amount, never taken from the body.
      send(member.wt, packetManager.lootReceived({ copper }));
    }
    return "given";
  } catch (error) {
    // Guard (test "a share whose id was written before is not given again, and keeps its mark").
    if (id && grantWrittenBefore(error)) {
      log.info(`Corpse money ${id} for ${body.username} (${copper} copper) was given before: not given again`);
      return "given";
    }
    log.error(`Corpse money (${copper} copper) could not be given to ${body.username}: ${error}`);
    if (id) {
      if (nothingWritten(error)) await grants.unapply(id);
      else log.error(`Corpse money ${id} (${copper} copper) for ${body.username} may have been written; it is not given again (lost if it was not)`);
    }
    return "failed";
  }
}

setGrantApplier((body) => grantCopper(body, true));
