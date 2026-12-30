import EventEmitter from "node:events";
import log from "../modules/logger";
import type { AuctionRow } from "./auctions";
export const event = new EventEmitter();
import { listener } from "../modules/event_bus.ts";
export { listener };

// ── Event name constants ──
export const Events = {
    // Lifecycle
    AWAKE: "onAwake",
    START: "onStart",
    PLUGIN_LOAD: "onPluginLoad",
    PLUGIN_INITIALIZE: "onPluginInitialize",
    PLUGIN_REGISTER: "onPluginRegister",
    PLUGIN_UNREGISTER: "onPluginUnregister",

    // Tick
    UPDATE: "onUpdate",
    FIXED_UPDATE: "onFixedUpdate",
    SAVE: "onSave",
    SERVER_TICK: "onServerTick",

    // Network
    CONNECTION: "onConnection",
    DISCONNECT: "onDisconnect",

    // Game hooks (emitted by engine, listened to by plugins)
    WARP: "onWarp",
    MAP_ENTER: "onMapEnter",
    PLAYER_AUTH_COMPLETE: "onPlayerAuthComplete",
    PARTY_CHANGED: "onPartyChanged",
    PLAYER_CHAT: "onPlayerChat",
    PLAYER_DEATH: "onPlayerDeath",
    PLAYER_RESPAWN: "onPlayerRespawn",
    PLAYER_GHOST_RELEASED: "onPlayerGhostReleased",
    PLAYER_REVIVED: "onPlayerRevived",
    GUILD_CHANGED: "onGuildChanged",
    ITEM_EQUIP: "onItemEquip",
    ITEM_UNEQUIP: "onItemUnequip",
    PLAYER_MOUNT: "onPlayerMount",
    PLAYER_MOVED: "onPlayerMoved",
    PLAYER_LOGOUT: "onPlayerLogout",
    PLAYER_DISCONNECT: "onPlayerDisconnect",
    SPELL_CAST: "onSpellCast",
    SPELL_INTERRUPTED: "onSpellInterrupted",
    PLAYER_DAMAGED: "onPlayerDamaged",
    PLAYER_LEVEL_UP: "onPlayerLevelUp",
    FRIEND_ADDED: "onFriendAdded",
    FRIEND_REMOVED: "onFriendRemoved",
    PARTY_INVITE: "onPartyInvite",
    TRADE_COMPLETED: "onTradeCompleted",
    VENDOR_BUY: "onVendorBuy",
    VENDOR_SELL: "onVendorSell",
    AUCTION_POSTED: "onAuctionPosted",
    AUCTION_SOLD: "onAuctionSold",
    AUCTION_CANCELLED: "onAuctionCancelled",
    AUCTION_EXPIRED: "onAuctionExpired",
    ITEM_USED: "onItemUsed",
    HOME_SET: "onHomeSet",
    WHISPER: "onWhisper",
    PLAYER_STEALTH_CHANGE: "onPlayerStealthChange",
    PLAYER_HEALED: "onPlayerHealed",
    PLAYER_ABSORBTION: "onPlayerAbsorbtion",
    PLAYER_STUNNED: "onPlayerStunned",
    PLAYER_DEBUFF_ADDED: "onPlayerDebuffAdded",
    PLAYER_BUFF_ADDED: "onPlayerBuffAdded",
    PLAYER_DEBUFF_REMOVED: "onPlayerDebuffRemoved",
    PLAYER_BUFF_REMOVED: "onPlayerBuffRemoved",
    PLAYER_VANISH: "onPlayerVanish",
    SPELL_FAILED: "onSpellFailed",
    PLAYER_LOOT_DROPPED: "onPlayerLootDropped",
    PLAYER_LOOT_DESPAWNED: "onPlayerLootDespawned",
    PLAYER_LOOT_RETRIEVED: "onPlayerLootRetrieved",
    PARTY_CHAT: "onPartyChat",
    GUILD_CHAT: "onGuildChat",
    OFFICER_CHAT: "onOfficerChat",
    PLAYER_ENTERED_COMBAT: "onPlayerEnteredCombat",
    PLAYER_LEFT_COMBAT: "onPlayerLeftCombat",
    PLAYER_ENTER_AOE: "onPlayerEnterAOE",
    PLAYER_LEFT_AOE: "onPlayerLeftAOE",
    CREATURE_KILLED: "onCreatureKilled",
    CREATURE_KILL_CREDIT: "onCreatureKillCredit",
    QUEST_ACCEPTED: "onQuestAccepted",
    QUEST_OBJECTIVE_PROGRESS: "onQuestObjectiveProgress",
    QUEST_READY: "onQuestReady",
    QUEST_COMPLETED: "onQuestCompleted",
    QUEST_ABANDONED: "onQuestAbandoned",
    // Achievements (systems/achievements) count these; plugins may listen too.
    GATHER_COMPLETED: "onGatherCompleted",
    // A try at an activity succeeded (systems/activities), once it is written, whatever number of items it gave.
    ACTIVITY_COMPLETED: "onActivityCompleted",
    // Something was made at a crafting station (systems/crafting.ts), once it is written.
    ITEM_CRAFTED: "onItemCrafted",
    // Professions (systems/professions.ts), each once it is written: a rank trained (the first is learning the
    // profession), a profession given up, and skill gained.
    PROFESSION_LEARNED: "onProfessionLearned",
    PROFESSION_DROPPED: "onProfessionDropped",
    PROFESSION_SKILL_UP: "onProfessionSkillUp",
    COLLECTABLE_ADDED: "onCollectableAdded",
    CUTSCENE_STARTED: "onCutsceneStarted",
    CUTSCENE_ENDED: "onCutsceneEnded",
    CUTSCENE_MARK: "onCutsceneMark",
    DUEL_STARTED: "onDuelStarted",
    DUEL_ENDED: "onDuelEnded",
} as const;

// ── Event payload types ──
export interface WarpEvent {
    mapName: string;
    metadata: {
        name: string;
        assetServerUrl: string;
        width: number;
        height: number;
        tilewidth: number;
        tileheight: number;
        tilesets: any[];
        spawnX: number;
        spawnY: number;
        direction: string;
        chunks: any;
        warps: any;
        graveyards: any;
        hasWeather: boolean;
        objectLayers: any[];
    };
}

export interface MapEnterEvent {
    player: any;
    mapName: string;
    position: { x: number; y: number };
}

export interface PlayerAuthCompleteEvent {
    username: string;
    spawnLocation: {
        map: string;
        x: number;
        y: number;
        direction: string;
    };
    playerData: any;
}

export interface PartyChangedEvent {
    type: "kick" | "leave" | "disband" | "join";
    username?: string;
    kickedUsername?: string;
    members: string[];
}

export interface PluginLoadEvent {
    name: string;
    version: string;
    dirPath: string;
}

export interface PluginInitializeEvent {
    name: string;
    engine: any;
}

export interface PluginRegisterEvent {
    name: string;
}

export interface PlayerChatEvent {
    player: any;
    message: string;
    mapName: string;
    language?: string;
}

export interface PlayerDeathEvent {
    player: any;
    killer?: any;
}

export interface PlayerRespawnEvent {
    player: any;
    mapName: string;
    x: number;
    y: number;
}

export interface GuildChangedEvent {
    type: "create" | "join" | "leave" | "kick" | "disband";
    guildId: number | null;
    guildName: string | null;
    playerUsername: string;
    kickedUsername?: string;
}

export interface ItemEquipEvent {
    player: any;
    item: any;
    slot: string;
}

export interface ItemUnequipEvent {
    player: any;
    slot: string;
}

export interface PlayerMountEvent {
    player: any;
    mounted: boolean;
    mountType?: string;
}

export interface PlayerMovedEvent {
    player: any;
    position: { x: number; y: number; direction: string };
}

export interface PlayerLogoutEvent {
    player: any;
}

export interface PlayerDisconnectEvent {
    player: any;
}

export interface SpellCastEvent {
    player: any;
    spellName: string;
    target: any;
    isEntityTarget: boolean;
}

export interface SpellInterruptedEvent {
    player: any;
}

export interface PlayerDamagedEvent {
    attacker: any;
    target: any;
    damage: number;
    isCrit: boolean;
}

export interface PlayerLevelUpEvent {
    player: any;
    oldLevel: number;
    newLevel: number;
}

export interface FriendChangedEvent {
    type: "add" | "remove";
    playerUsername: string;
    friendUsername: string;
}

export interface PartyInviteEvent {
    inviterUsername: string;
    invitedUsername: string;
}

export interface WhisperEvent {
    fromUsername: string;
    toUsername: string;
    message: string;
}

export interface PlayerStealthChangeEvent {
    player: any;
    isStealth: boolean;
}

export interface PlayerHealedEvent {
    caster: any;
    target: any;
    amount: number;
    source?: string;
}

export interface PlayerAbsorbtionEvent {
    caster: any;
    target: any;
    spellName: string;
    amount: number;
    duration: number;
}

export interface PlayerStunnedEvent {
    caster: any;
    target: any;
    spellName: string;
    duration: number;
}

export interface PlayerEffectEvent {
    caster: any;
    target: any;
    spellName: string;
    effectType: string;
    effect: SpellEffect;
}

export interface PlayerEffectRemovedEvent {
    player: any;
    effectId: string;
    effectType: string;
    spellName?: string;
}

export interface PlayerVanishEvent {
    player: any;
    vanished: boolean;
    spellName?: string;
}

export interface SpellFailedEvent {
    player: any;
    target: any;
    spellName: string;
    reason: string;
}

export interface PlayerLootEvent {
    player: any;
    itemName: string;
    quantity: number;
    mapName: string;
    x: number;
    y: number;
}

/** Something was made at a crafting station (systems/crafting.ts), once it is written. */
export interface ItemCraftedEvent {
    username: string;
    recipe: string;
    item: string;
    quantity: number;
}

/** A gather succeeded: one of the items it put in the player's bags (socket/receiver.ts castGather). */
export interface GatherCompletedEvent {
    player: any;
    item: string;
    quantity: number;
}

/** A try at an activity succeeded: everything it gave. `profession`: the one it was done by, if any. */
export interface ActivityCompletedEvent {
    player: any;
    activity: string;
    profession: string | null;
    items: Array<{ item: string; quantity: number }>;
}

/** Something was added to a player's collectables (systems/collectables.ts), once it is written. */
export interface CollectableAddedEvent {
    username: string;
    type: string;
    item: string;
}

/** A scene was sent to a player (systems/cutsceneplayer.ts). `cutscene` is the scene's name. */
export interface CutsceneStartedEvent {
    player: any;
    cutscene: string;
}

/** A scene is over for a player: it ran its course, they skipped it, it was stopped or its clock ran out. */
export interface CutsceneEndedEvent {
    player: any;
    cutscene: string;
    skipped: boolean;
}

/** The player's scene reached a mark: `name` is the mark's, `t` its time in seconds on the scene's timeline. */
export interface CutsceneMarkEvent {
    player: any;
    cutscene: string;
    name: string;
    t: number;
}

/**
 * A duel has begun: its countdown is over. With more than one server node it is emitted once, on the node of the
 * player who challenged; a duelist played on another node is given as { id, username }.
 */
export interface DuelStartedEvent {
    duelId: string;
    /** When it began (ms since the epoch). */
    time: number;
    /** The two duelists: who challenged, then who accepted. */
    players: [any, any];
    challenger: any;
    acceptor: any;
    map: string;
    center: { x: number; y: number };
    /** How far its ground reaches from the center, in px. */
    radius: number;
}

/**
 * A duel is over. One called off during its countdown ends too, as "cancelled", without having started. One that had
 * begun ends as "cancelled", with no winner, when staff took one of the two away (an admin's summon or teleport).
 * With more than one server node it is emitted once, on the node that ended the duel.
 */
export interface DuelEndedEvent {
    duelId: string;
    /** When it ended (ms since the epoch). */
    time: number;
    reason: "defeat" | "forfeit" | "left_radius" | "no_action" | "death" | "disconnect" | "cancelled";
    /** The two duelists: who challenged, then who accepted. One who left the game, or is played on another server node, is given as { id, username }. */
    players: [any, any];
    /** Null when nobody won: it was cancelled, or both lost it at once. */
    winner: any | null;
    loser: any | null;
}

export interface PartyChatEvent {
    player: any;
    message: string;
    partyMembers: string[];
}

export interface GuildChatEvent {
    player: any;
    message: string;
    guildMembers: string[];
    guildId: number;
}

export interface PlayerCombatEvent {
    player: any;
}

export interface PlayerAoeEvent {
    player: any;
    zoneId: string;
    spellName: string;
}

/** A player listed an item. `price` is the whole stack's, in copper; `hours` how long it is listed. */
export interface AuctionPostedEvent {
    player: any;
    npcId: number;
    item: string;
    quantity: number;
    price: number;
    hours: number;
}

/** A listing was bought (`player` the buyer) or cancelled (`player` who cancelled it). `auction` is the listing as it was on sale. */
export interface AuctionSettledEvent {
    player: any;
    npcId: number | null;
    auction: AuctionRow;
}

/** A listing ran out of time: the item was mailed back to its seller. */
export interface AuctionExpiredEvent {
    auction: AuctionRow;
}

export function setPlayerCombat(player: any, value: boolean): void {
    if (!player) return;
    // A mirror's flag belongs to its owner node, which sets it when the hit lands there.
    if (player.remote) return;
    if (player.combat === value) return;
    player.combat = value;
    if (value) {
        listener.emit(Events.PLAYER_ENTERED_COMBAT, { player } as PlayerCombatEvent);
    } else {
        listener.emit(Events.PLAYER_LEFT_COMBAT, { player } as PlayerCombatEvent);
    }
}

const now = performance.now();

event.on("online", () => {
    const readyTimeMs = performance.now() - now;
    log.success(`TCP server is listening on port 3000 - Ready in ${(readyTimeMs / 1000).toFixed(3)}s (${readyTimeMs.toFixed(0)}ms)`);
});
