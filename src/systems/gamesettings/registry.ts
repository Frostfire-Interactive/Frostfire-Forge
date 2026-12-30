// Every game-wide value staff can edit. Each default equals the value hard-coded before game settings existed,
// so nothing changes in game until a row is saved.

import * as settings from "../../config/settings.json";
import { compileFormula } from "./formula";

export type SettingDef = {
  key: string;
  section: string;
  label: string;
  help: string;
  /** "colors" is a list of words, each with a color: "forest #3f7440, desert #dcb96e". */
  kind: "number" | "formula" | "sheet" | "text" | "color" | "colors";
  default: number | string;
  /** For "sheet": the sprite sheet slot it is picked from (body, head). */
  slot?: string;
  /** For "text" and "colors": the most characters it holds. */
  maxLength?: number;
  min?: number;
  max?: number;
  integer?: boolean;
};

export type SettingContext = { maxLevel: number; current?: (key: string) => number | string };

export type ValidateResult = { ok: true; value: number | string } | { ok: false; error: string };

/** The stats table's integer columns hold no more than this. */
export const MAX_XP_VALUE = 2147483647;

/**
 * The fastest a player may move, in px a second: 30 px a 30 Hz tick, under a tile, since a step tests only where it
 * lands and a longer one could pass through a wall. Walk speed times the larger of the mount and ghost multipliers is
 * held to it.
 */
export const MAX_MOVE_SPEED = 900;

/** The highest level formulas are checked to: the level cap, or 1000 when there is none. */
export const formulaCheckTop = (maxLevel: number): number => (maxLevel > 0 ? maxLevel : 1000);

/** maxLevelCap never searches past this, so a curve that never outgrows the stats table still ends. */
const LEVEL_CEILING = 100_000;

/** The last level whose next XP target still fits the stats table (playereditor.ts maxLevel, for any curve). */
export function maxLevelCap(xpFn: (level: number) => number): number {
  const first = Math.floor(xpFn(1));
  if (!Number.isFinite(first) || first < 1 || first > MAX_XP_VALUE) return 0;
  let level = 1;
  while (level < LEVEL_CEILING) {
    const next = Math.floor(xpFn(level + 1));
    if (!Number.isFinite(next) || next > MAX_XP_VALUE || next < 1) break;
    level++;
  }
  return level;
}

const DEFAULT_XP = "floor(100 * 1.1 ^ (level - 1))";

const defaultXpFn = (() => {
  const r = compileFormula(DEFAULT_XP);
  if (!r.ok) throw new Error(`Default XP formula does not compile: ${r.error}`);
  return r.fn;
})();

/** How far today's XP curve stays within the stats table. With no level cap, a new curve must reach at least this far. */
export const DEFAULT_CURVE_REACH = maxLevelCap(defaultXpFn);

// The same read as creatures/constants.ts RESPAWN_MULTIPLIER, done here so the registry depends on nothing it configures.
const creatureCfg: Record<string, any> = (settings as any)?.creatures || {};
const DEFAULT_RESPAWN_MULTIPLIER = Number(creatureCfg.respawnMultiplier) || 1;

// mail.ts / trades.ts limits: min 1 (0 where 0 works today), max ten times the default, whole numbers.
// subjectMax is held to the mail.subject column (VARCHAR(64)); the other limits fit their columns at ten times the default.
const limit = (key: string, label: string, def: number, help: string, min = 1, max = def * 10): SettingDef => ({
  key, section: "Inventory and economy", label, help, kind: "number", default: def, min, max, integer: true,
});

/** The color of one kind of icon on the minimap and the world map. */
const iconColor = (key: string, what: string, def: string, more = ""): SettingDef => ({
  key, section: "Maps", label: `${what} icon color`, kind: "color", default: def,
  help: `The color of the ${what.toLowerCase()} icon on the minimap and the world map.${more} Applies at once.`,
});
const SWIRL_SHADES = " Its light shades and the color of its name are worked out from it.";

export const SETTINGS: readonly SettingDef[] = [
  // Progression
  { key: "xpToNextLevel", section: "Progression", label: "XP to next level", kind: "formula", default: DEFAULT_XP, min: 1, max: MAX_XP_VALUE,
    help: "The XP a character needs to leave a level; applies to each character at their next level-up. "
      + `With no max level, it must stay within the XP limit up to level ${DEFAULT_CURVE_REACH}; set a max level to use a steeper curve.` },
  { key: "maxHealth", section: "Progression", label: "Max health", kind: "formula", default: "100 + level ^ 1.5 * 5", min: 1, max: MAX_XP_VALUE,
    help: "Base health for a level; applies to each character at their next level-up." },
  { key: "maxMana", section: "Progression", label: "Max mana", kind: "formula", default: "100 + level ^ 1.5 * 3", min: 1, max: MAX_XP_VALUE,
    help: "Base mana for a level; applies to each character at their next level-up." },
  { key: "maxLevel", section: "Progression", label: "Level cap", kind: "number", default: 0, min: 0, max: DEFAULT_CURVE_REACH, integer: true,
    help: "The highest level a character can reach (0 for no cap); applies from the next XP gain." },
  { key: "subclassLevel", section: "Progression", label: "Subclass level", kind: "number", default: 10, min: 1, max: 1000, integer: true,
    help: "The level at which a character chooses a subclass, when their class has any. Applies at once." },
  { key: "subclassActivateSeconds", section: "Progression", label: "Time to activate a subclass (seconds)", kind: "number", default: 10, min: 0, max: 60,
    help: "How long a character casts, standing still and out of combat, to activate a subclass: their first one and every change. Applies from the next one." },
  { key: "subclassChangeCost", section: "Progression", label: "Price to change subclass (copper)", kind: "number", default: 0, min: 0, max: 10000000, integer: true,
    help: "What changing to another subclass costs. The first choice is free. Applies from the next change." },

  { key: "talentLevel", section: "Progression", label: "Talent level", kind: "number", default: 10, min: 1, max: 1000, integer: true,
    help: "The level that brings the first talent points, for subclasses that have a talent tree. A raised one counts from the next login on." },
  { key: "talentPointsPerLevel", section: "Progression", label: "Talent points per level", kind: "number", default: 1, min: 0, max: 100,
    help: "How many points each level from the talent level on brings. 0.5 is one every second level. Every subclass has them all for its own tree." },
  { key: "talentChangeCost", section: "Progression", label: "Price to change talents (copper)", kind: "number", default: 0, min: 0, max: 10000000, integer: true,
    help: "What applying talents costs when points already spent are taken back. Spending new points is free." },

  // Movement
  { key: "walkSpeed", section: "Movement", label: "Walk speed (px/s)", kind: "number", default: 180, min: 30, max: MAX_MOVE_SPEED,
    help: "How fast players walk, in pixels a second; applies from their next step." },
  { key: "mountSpeedMultiplier", section: "Movement", label: "Mount speed multiplier", kind: "number", default: 1.35, min: 1, max: 5,
    help: "How much faster a mounted player moves than walking; applies from their next step." },
  { key: "ghostSpeedMultiplier", section: "Movement", label: "Ghost speed multiplier", kind: "number", default: 1.35, min: 0.5, max: 5,
    help: "How much faster a ghost moves than walking; applies from their next step." },
  { key: "selfPositionRate", section: "Movement", label: "Own position updates (per second)", kind: "number", default: 10, min: 1, max: 120, integer: true,
    help: "How often a walking player is told where the server has them. Their game walks them at once and checks its walk "
      + "against these, correcting it when they differ; a stop or a change of speed is always sent at once. More corrects "
      + "sooner, fewer sends less. Applies from the next step." },
  { key: "handoffAgreementPx", section: "Movement", label: "Node swap agreement (px)", kind: "number", default: 16, min: 0, max: 64, integer: true,
    help: "Cluster mode: when a walking player moves to another node, their game says where it has them; the new node takes "
      + "that spot when it is this close to where it has them and nothing is in the way, so the player does not slip back "
      + "after the swap. Once per swap. 0 always keeps the new node's spot." },
  { key: "stopAgreementPx", section: "Movement", label: "Stop agreement (px)", kind: "number", default: 6, min: 0, max: 32, integer: true,
    help: "When a player lets go of a walk key, their game has already stopped them; the server stops them there too when it "
      + "is this close to where the server has them and nothing is in the way, so they do not slide after stopping. 0 "
      + "always stops them where the server has them." },
  { key: "otherPlayersRate", section: "Movement", label: "Other players' movement (per second)", kind: "number", default: 30, min: 5, max: 120, integer: true,
    help: "The most often other players' positions are sent to each player (the server sends less when it is busy). Players "
      + "are drawn smoothly between updates, a little in the past. Applies from the next update." },

  // Combat and regen
  { key: "healthRegenPercent", section: "Combat and regen", label: "Health regen (% per tick)", kind: "number", default: 1, min: 0, max: 100,
    help: "The share of max health restored each regen tick out of combat; applies from the next tick." },
  { key: "manaRegenPercent", section: "Combat and regen", label: "Mana regen in combat (% per tick)", kind: "number", default: 5, min: 0, max: 100,
    help: "The share of max mana restored each regen tick while in combat; applies from the next tick." },
  { key: "manaRegenRestPercent", section: "Combat and regen", label: "Mana regen out of combat (% per tick)", kind: "number", default: 5, min: 0, max: 100,
    help: "The share of max mana restored each regen tick out of combat; applies from the next tick." },
  { key: "pvpFlagSeconds", section: "Combat and regen", label: "Combat flag (seconds)", kind: "number", default: 5, min: 0, max: 600,
    help: "How long after their last attack a player stays flagged as in combat; applies from the next regen tick." },
  { key: "tabTargetAngle", section: "Combat and regen", label: "Tab targeting, how far around (degrees)", kind: "number", default: 360, min: 30, max: 360, integer: true,
    help: "Which enemies the Tab key reaches, about the way the player faces: 360 is every side, 90 only those before them. Applies at once." },
  { key: "tabTargetForgetSeconds", section: "Combat and regen", label: "Tab targeting starts over after (seconds)", kind: "number", default: 8, min: 1, max: 120,
    help: "Each press of Tab goes to an enemy that had no turn yet. After so long without a press it starts over with the first. Applies at once." },
  { key: "stunImmunitySeconds", section: "Combat and regen", label: "Stun immunity after a stun (seconds)", kind: "number", default: 15, min: 0, max: 300,
    help: "How long a player cannot be stunned again once a stun on them is over, whoever tries. While stunned no other stun counts, "
      + "so one cannot make another longer. 0: no immunity. Applies from the next stun." },
  { key: "pvpBurstPercent", section: "Combat and regen", label: "Most damage from one player (% of health)", kind: "number", default: 0, min: 0, max: 100,
    help: "How much of their max health a player can lose to one other player within the seconds below. What goes beyond it is "
      + "made smaller, so nobody dies to one enemy at once. Each enemy counts alone. 0: no limit. Applies from the next hit." },
  { key: "pvpBurstSeconds", section: "Combat and regen", label: "Most damage from one player, within (seconds)", kind: "number", default: 5, min: 1, max: 20,
    help: "The seconds that limit looks back on; applies from the next hit." },
  { key: "pvpBurstRestPercent", section: "Combat and regen", label: "Damage beyond that limit (%)", kind: "number", default: 10, min: 0, max: 100,
    help: "What is left of the damage that goes beyond it; applies from the next hit." },
  { key: "pvpHealingPercent", section: "Combat and regen", label: "Healing in a fight with players (%)", kind: "number", default: 100, min: 0, max: 100,
    help: "What heals are worth on a player whom another player hurt a moment ago. Shields are not changed. Applies from the next heal." },
  { key: "pvpHealingSeconds", section: "Combat and regen", label: "Healing in a fight with players, for (seconds)", kind: "number", default: 10, min: 1, max: 60,
    help: "How long after damage from a player that lasts; applies from the next heal." },
  { key: "resSicknessMinutes", section: "Combat and regen", label: "Resurrection sickness (minutes)", kind: "number", default: 15, min: 0, max: 240,
    help: "How long resurrection sickness lasts; applies to the next resurrection." },
  { key: "resSicknessHealthMultiplier", section: "Combat and regen", label: "Sickness health multiplier", kind: "number", default: 0.8, min: 0.1, max: 1,
    help: "The share of max health a sick character keeps; applies to the next resurrection." },
  { key: "resSicknessStatMultiplier", section: "Combat and regen", label: "Sickness stat multiplier", kind: "number", default: 0.9, min: 0.1, max: 1,
    help: "The share of their other stats a sick character keeps; applies to the next resurrection." },
  // Kept under its first key so saved rows still apply; it never spaced casts apart.
  { key: "globalCooldownSeconds", section: "Combat and regen", label: "Instant spell time (seconds)", kind: "number", default: 1.5, min: 0.5, max: 10,
    help: "The cast time an instant spell counts as when its bonus from stats is worked out: a spell scales with "
      + "max(this, its cast time) / 3.5. It does not space casts apart. Applies from the next cast." },
  { key: "consumableWaitSeconds", section: "Combat and regen", label: "Wait between consumables (seconds)", kind: "number", default: 30, min: 0, max: 3600, integer: true,
    help: "How long a player waits after an item that gives back health or mana before using another; applies from the next item used." },
  { key: "itemEffectsEndOnDeath", section: "Combat and regen", label: "Death ends item effects (0 no, 1 yes)", kind: "number", default: 0, min: 0, max: 1, integer: true,
    help: "Whether dying takes away what an item gives for a time, such as an elixir or a meal. Applies from the next death." },
  { key: "critHealMultiplier", section: "Combat and regen", label: "Critical heal multiplier", kind: "number", default: 1.5, min: 1, max: 10,
    help: "How much a critical heal multiplies the amount healed; applies from the next heal." },
  { key: "creatureSpellLevelMin", section: "Combat and regen", label: "Creature spell damage per level (lowest)", kind: "number", default: 0.8, min: 0, max: 50,
    help: "A creature's spell adds between this and the highest, times the creature's level above 1, to the spell's own damage "
      + "or heal. Applies from the next cast." },
  { key: "creatureSpellLevelMax", section: "Combat and regen", label: "Creature spell damage per level (highest)", kind: "number", default: 1.8, min: 0, max: 50,
    help: "The most a creature's spell adds per level above 1 to its own damage or heal (see the lowest). Applies from the next cast." },
  { key: "creatureArmor", section: "Combat and regen", label: "Armor that effects take from creatures (%)", kind: "number", default: 30, min: 0, max: 75,
    help: "What reduces a creature's armor works as if armor took this share of the damage it is dealt. At 30, half the armor "
      + "gone is a little over a fifth more damage. 0: reducing the armor of creatures does nothing. Applies from the next hit." },
  { key: "creatureChaseSpeed", section: "Combat and regen", label: "Creature chase speed, at least (x player walk speed)", kind: "number", default: 1.25, min: 0, max: 5,
    help: "The slowest any creature runs after a player, times the player's walk speed: above 1, one on foot cannot outrun it. "
      + "A creature with a faster run speed of its own keeps it, and slows still work. 0: each creature's own run speed alone. "
      + "Applies at once." },
  { key: "effectParticlesMax", section: "Combat and regen", label: "Spell particles on one target", kind: "number", default: 8, min: 0, max: 40, integer: true,
    help: "The most different particles that spell effects show on one player or creature at once; the newest are shown." },
  { key: "crowdParticlesMax", section: "Combat and regen", label: "Particles on all others at once", kind: "number", default: 1200, min: 0, max: 20000, integer: true,
    help: "The most particles that spell effects and class looks on all other characters in view give off together; the trails of their spells in flight may be as many again, and so may all spells that lie on the ground. In a crowd each then shows fewer, so large battles stay smooth. 0: no limit. Applies at once." },
  { key: "creatureSpacing", section: "Combat and regen", label: "Space between creatures on one player (px)", kind: "number", default: 28, min: 0, max: 200, integer: true,
    help: "Creatures that fight the same player each take a place of their own round them, this far apart, instead of standing "
      + "on one another. More of them than fit round the player stand closer. 0: they may share a place. Applies at once." },
  { key: "dungeonAggroHolds", section: "Combat and regen", label: "Creatures never give up in dungeons (1 on, 0 off)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "1: a creature in a dungeon chases without a leash range and never drops a player it cannot reach. It resets once "
      + "every player it fights is dead, hidden or gone. 0: as in the open world. Applies at once." },

  { key: "dungeonResetHour", section: "Dungeons", label: "Hour the gear limits reset (UTC)", kind: "number", default: 8, min: 0, max: 23, integer: true,
    help: "The hour of the day at which players can get gear again from bosses of a dungeon mode with a daily or weekly limit. Applies from the next kill." },
  { key: "dungeonResetDay", section: "Dungeons", label: "Day the weekly gear limits reset (0 Sunday to 6 Saturday)", kind: "number", default: 2, min: 0, max: 6, integer: true,
    help: "The day of the week, at the hour above, on which weekly limits begin again. Applies from the next kill." },
  { key: "raidBossGear", section: "Dungeons", label: "Pieces of gear from a raid boss", kind: "number", default: 5, min: 0, max: 20, integer: true,
    help: "How many pieces of gear a boss of a raid drops, whatever the size of the group. Each goes to a random player, one each at most; "
      + "everyone else gets only money. The guaranteed gear of its loot table does not count here. Applies from the next kill." },
  { key: "dungeonBossGear", section: "Dungeons", label: "Pieces of gear from a dungeon boss", kind: "number", default: 1, min: 0, max: 20, integer: true,
    help: "The same for a boss of a dungeon that is not a raid. Applies from the next kill." },

  { key: "battlegroundsOpen", section: "Battlegrounds", label: "Battlegrounds (1 open, 0 closed)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "Whether players can queue for battlegrounds. Closing them lets nobody new in; battles that run go on. Applies from the next request." },
  { key: "battleInviteSeconds", section: "Battlegrounds", label: "Time to enter a battle (s)", kind: "number", default: 60, min: 10, max: 600, integer: true,
    help: "How long a player whose battle is ready has to enter it. Whoever does not leaves the queue. Applies from the next battle." },
  { key: "battleFlagRange", section: "Battlegrounds", label: "Reach of a flag (px)", kind: "number", default: 80, min: 16, max: 400, integer: true,
    help: "How near a player must stand to a flag to use it. Applies at once." },
  { key: "battleSkeletonSeconds", section: "Battlegrounds", label: "Time a skeleton stays after respawning (s)", kind: "number", default: 5, min: 0, max: 600, integer: true,
    help: "How long the skeleton of a player lies in a battle once they have respawned. Each player leaves only one. Applies from the next respawn." },
  { key: "resiliencePerPercent", section: "Battlegrounds", label: "Resilience for 1% less damage from players", kind: "number", default: 10, min: 0.1, max: 10000,
    help: "How much Resilience on worn gear takes one percent off the damage other players do to a character. Applies at once." },
  { key: "resilienceMaxPercent", section: "Battlegrounds", label: "Most damage Resilience takes off (%)", kind: "number", default: 30, min: 0, max: 90, integer: true,
    help: "The most Resilience can take off the damage of other players, however much is worn. Applies at once." },

  { key: "finderOpen", section: "Dungeons", label: "Group finder (1 open, 0 closed)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "Whether players can queue for a dungeon group. Closing it lets nobody new in. Applies from the next request." },
  { key: "finderTanks", section: "Dungeons", label: "Tanks in an Easy group", kind: "number", default: 1, min: 0, max: 5, integer: true,
    help: "How many tanks the group finder puts in a group. With the healers and damage dealers it should come to the party size and fit the dungeons. Applies from the next group." },
  { key: "finderHealers", section: "Dungeons", label: "Healers in an Easy group", kind: "number", default: 1, min: 0, max: 5, integer: true,
    help: "How many healers the group finder puts in a group. Applies from the next group." },
  { key: "finderDamage", section: "Dungeons", label: "Damage dealers in an Easy group", kind: "number", default: 3, min: 1, max: 5, integer: true,
    help: "How many damage dealers the group finder puts in a group. Applies from the next group." },
  { key: "finderRaidTanks", section: "Dungeons", label: "Tanks in an Easy raid", kind: "number", default: 2, min: 0, max: 10, integer: true,
    help: "How many tanks the group finder puts in a raid group. A raid group is as large as the raid's largest size; damage dealers fill what the tanks and healers leave. Applies from the next group." },
  { key: "finderRaidHealers", section: "Dungeons", label: "Healers in an Easy raid", kind: "number", default: 4, min: 0, max: 10, integer: true,
    help: "How many healers the group finder puts in a raid group. Applies from the next group." },
  { key: "finderReadySeconds", section: "Dungeons", label: "Time to answer the ready check (s)", kind: "number", default: 40, min: 5, max: 300, integer: true,
    help: "How long the players of a group that was found have to say they are ready. Whoever does not leaves the queue; the others keep their place. Applies from the next group." },
  { key: "finderAwaySeconds", section: "Dungeons", label: "Place in the queue kept while away (s)", kind: "number", default: 120, min: 0, max: 3600, integer: true,
    help: "How long a player who lost their connection keeps their place in the group finder's queue. Applies at once." },
  { key: "finderLevelsBelow", section: "Dungeons", label: "Levels below a dungeon a player may queue at", kind: "number", default: 3, min: 0, max: 100, integer: true,
    help: "How many levels below the lowest creature of a dungeon a player may be and still queue for it on Normal. Harder modes have their own level. Applies from the next request." },

  // Inventory and economy
  limit("mailRange", "Mailbox reach (px)", 120, "How far from a mailbox a player may stand and still use it; applies from the next mailbox action."),
  limit("mailItemsMax", "Items per mail", 12, "How many different items one mail can hold; applies to mail sent from now on."),
  limit("inboxMax", "Mailbox size", 100, "How many mails a mailbox holds; applies to mail sent from now on."),
  limit("subjectMax", "Mail subject length", 64, "The longest mail subject, in characters (the mail table holds 64); applies to mail sent from now on.", 1, 64),
  limit("bodyMax", "Mail body length", 500, "The longest mail body, in characters; applies to mail sent from now on."),
  limit("postageCopper", "Postage (copper)", 30, "The copper charged for each item attached, or for a mail with none; applies to mail sent from now on.", 0),
  limit("mailDays", "Mail lifetime (days)", 30, "How many days a mail waits before it goes back or is deleted; applies to mail sent from now on."),
  limit("tradeRange", "Trade reach (px)", 120, "How far apart two players may stand and still trade; applies from the next trade action."),
  limit("tradeItemsMax", "Items per trade side", 8, "How many different items one side of a trade can hold; applies from the next item offered."),
  limit("acceptDelayMs", "Trade accept delay (ms)", 2000, "How long after an offer changes before the trade can be accepted; applies from the next offer change.", 0),
  limit("craftStationRange", "Crafting station reach (px)", 120, "How far from a crafting station a player may stand and still craft at it; applies from the next crafting action."),

  // Logout
  { key: "logoutCountdownSeconds", section: "Logout", label: "Logout countdown (seconds)", kind: "number", default: 20, min: 0, max: 600, integer: true,
    help: "How long Log Out and Switch Character count down away from an inn; applies from the next logout." },
  { key: "disconnectHoldSeconds", section: "Logout", label: "Disconnect hold (seconds)", kind: "number", default: 20, min: 0, max: 600, integer: true,
    help: "How long a character stays in the world after its connection is lost, and longer while in combat; applies from the next lost connection." },
  { key: "logoutInnRange", section: "Logout", label: "Inn logout reach (px)", kind: "number", default: 120, min: 0, max: 2000, integer: true,
    help: "How near an innkeeper counts as inside the inn, where logging out is immediate; applies from the next logout." },

  // Professions
  { key: "professionPrimaryMax", section: "Professions", label: "Primary professions", kind: "number", default: 2, min: 0, max: 20, integer: true,
    help: "How many primary professions a player can have at once; applies from the next one learned: nobody loses one they have." },
  { key: "trainerRange", section: "Professions", label: "Trainer reach (px)", kind: "number", default: 120, min: 1, max: 1200, integer: true,
    help: "How far from a trainer a player may stand and still learn from it; applies from the next trainer action." },

  // Activities
  { key: "timingBarLagMs", section: "Activities", label: "Timing bar: slowest connection (ms)", kind: "number", default: 1000, min: 100, max: 5000, integer: true,
    help: "How late a press of a timing bar may come in and still count for when the player made it. Higher is kinder to slow connections; applies from the next timing bar." },

  // Auction house
  { key: "auctionCutPercent", section: "Auction house", label: "Auction cut (%)", kind: "number", default: 5, min: 0, max: 50, integer: true,
    help: "The share of a sale price the house keeps; applies to auctions listed from now on: listings keep the cut they were listed with." },
  { key: "auctionDepositPercent", section: "Auction house", label: "Auction deposit (% per 12h)", kind: "number", default: 1, min: 0, max: 50, integer: true,
    help: "The share of the price taken as a deposit for each 12 hours a listing runs; applies to auctions listed from now on." },
  { key: "auctionDepositMinCopper", section: "Auction house", label: "Least auction deposit (copper)", kind: "number", default: 10, min: 0, max: 100, integer: true,
    help: "The least deposit for each 12 hours a listing runs; applies to auctions listed from now on." },
  { key: "auctionListingsMax", section: "Auction house", label: "Auctions per player", kind: "number", default: 20, min: 1, max: 200, integer: true,
    help: "How many auctions one player may have listed at once; applies to auctions listed from now on." },
  { key: "auctionPriceMaxGold", section: "Auction house", label: "Highest auction price (gold)", kind: "number", default: 100000, min: 1, max: 1000000, integer: true,
    help: "The highest price a listing may ask, in gold; applies to auctions listed from now on." },

  // Social and chat
  { key: "chatMaxLength", section: "Social and chat", label: "Chat message length", kind: "number", default: 500, min: 50, max: 2000, integer: true,
    help: "The longest chat message, in characters; applies from the next message." },
  { key: "chatRateMax", section: "Social and chat", label: "Chat messages per window", kind: "number", default: 5, min: 1, max: 100, integer: true,
    help: "How many chat messages a player may send in one rate window; applies from the next message." },
  { key: "chatRateWindowMs", section: "Social and chat", label: "Chat rate window (ms)", kind: "number", default: 3000, min: 100, max: 60000, integer: true,
    help: "The length of the chat rate window, in milliseconds; applies from the next message." },
  { key: "partySize", section: "Social and chat", label: "Party size", kind: "number", default: 5, min: 2, max: 40, integer: true,
    help: "How many members a party holds before it must become a raid; applies from the next invite." },
  { key: "raidSize", section: "Social and chat", label: "Raid size", kind: "number", default: 20, min: 2, max: 200, integer: true,
    help: "How many members a raid holds; applies from the next invite." },

  // Loot and corpses
  { key: "lootPickupRadius", section: "Loot and corpses", label: "Loot pickup radius (px)", kind: "number", default: 100, min: 10, max: 1000,
    help: "How close a player must stand to pick up ground loot; applies from the next pickup." },
  { key: "groundLootDespawnMinutes", section: "Loot and corpses", label: "Ground loot lifetime (minutes)", kind: "number", default: 30, min: 1, max: 1440,
    help: "How long dropped loot stays on the ground; applies to loot dropped from now on." },
  { key: "lootListSeconds", section: "Loot and corpses", label: "Loot list row (seconds)", kind: "number", default: 5, min: 1, max: 60,
    help: "How long an item or money a player gets stays in the loot list on their screen; applies to the next one." },
  { key: "lootListRows", section: "Loot and corpses", label: "Loot list rows", kind: "number", default: 6, min: 1, max: 20, integer: true,
    help: "The most rows the loot list shows at once; the oldest goes when another comes in." },
  { key: "corpseWithLootSeconds", section: "Loot and corpses", label: "Corpse with loot (seconds)", kind: "number", default: 300, min: 10, max: 3600,
    help: "How long a creature corpse with loot left on it stays; applies to creatures killed from now on." },
  { key: "corpseEmptySeconds", section: "Loot and corpses", label: "Empty corpse (seconds)", kind: "number", default: 60, min: 10, max: 3600,
    help: "How long a looted or empty creature corpse stays; applies to creatures killed from now on." },
  { key: "spiritHealerName", section: "Loot and corpses", label: "Spirit Healer name", kind: "text", default: "Spirit Healer", maxLength: 40,
    help: "What the NPC that resurrects ghosts at a graveyard is called: under it, on its window and in its messages. Applies at once." },
  { key: "spiritHealerBody", section: "Loot and corpses", label: "Spirit Healer body", kind: "sheet", slot: "body", default: "",
    help: "The body sprite sheet the Spirit Healer wears, as an NPC's; with neither body nor head the default NPC image is drawn. Ghosts released after the change see it." },
  { key: "spiritHealerHead", section: "Loot and corpses", label: "Spirit Healer head", kind: "sheet", slot: "head", default: "",
    help: "The head sprite sheet the Spirit Healer wears, as an NPC's. Ghosts released after the change see it." },
  { key: "spiritHealerRange", section: "Loot and corpses", label: "Spirit Healer reach (px)", kind: "number", default: 120, min: 10, max: 1000, integer: true,
    help: "How close a ghost must stand to its Spirit Healer (at the graveyard it was sent to) to be resurrected there; applies from the next try." },
  { key: "ghostSightRadius", section: "Loot and corpses", label: "Ghost sight from body (px)", kind: "number", default: 800, min: 0, max: 10000, integer: true,
    help: "A ghost is shown only the players and creatures this close to its body (its party and other ghosts always); with its body on another map, none. 0 shows a ghost everything. Applies at once." },
  { key: "respawnMultiplier", section: "Loot and corpses", label: "Respawn time multiplier", kind: "number", default: DEFAULT_RESPAWN_MULTIPLIER, min: 0.05, max: 20,
    help: "Multiplies every creature respawn time; applies to the next respawn scheduled." },

  // World
  { key: "layerReturnMinutes", section: "World", label: "Return to layer (minutes)", kind: "number", default: 30, min: 0, max: 1440, integer: true,
    help: "Cluster mode: a player who leaves a map (into a house or a dungeon) and comes back to it within this time is put "
      + "back on the layer they left when it has room, so they see the same players again. Their party's layer comes "
      + "first. 0 seats them as anyone arriving." },
  { key: "warpPreloadRange", section: "World", label: "Warp preload range (px)", kind: "number", default: 500, min: 0, max: 5000, integer: true,
    help: "How near a warp, portal or dungeon entrance (or the way out) a player comes before the map on its far side is sent ahead, "
      + "so stepping through does not wait for it. 0: nothing is sent ahead. Applies at once." },
  { key: "npcTalkPause", section: "World", label: "NPC talk pause (seconds)", kind: "number", default: 8, min: 0, max: 300, integer: true,
    help: "How long an NPC that walks a path stops and faces a player who talks to it before walking on. 0: it does not stop." },
  { key: "npcReach", section: "World", label: "NPC talk reach (pixels)", kind: "number", default: 60, min: 16, max: 400, integer: true,
    help: "How near a player must stand to an NPC to talk to it. A tile is usually 16 pixels. Too little, and nobody reaches a shopkeeper across a counter. Applies at once." },
  { key: "dragLift", section: "World", label: "Dragged player height (pixels)", kind: "number", default: 14, min: 0, max: 100, integer: true,
    help: "How high over the ground a player hangs while an admin drags them. 0: they stay on the ground. Applies at once." },
  { key: "dragWiggle", section: "World", label: "Dragged player wiggle (degrees)", kind: "number", default: 9, min: 0, max: 45, integer: true,
    help: "How far a player swings from side to side while an admin carries them about. 0: they do not wiggle. Applies at once." },
  { key: "dragSway", section: "World", label: "Dragged player sway when held still (degrees)", kind: "number", default: 1.5, min: 0, max: 45,
    help: "How far a player sways, slowly, while an admin holds them in one place. 0: they hang still. Applies at once." },
  { key: "npcGiveWay", section: "World", label: "NPC give way distance (pixels)", kind: "number", default: 32, min: 0, max: 200, integer: true,
    help: "How close an NPC that walks a path comes to another walking NPC before it stops a moment to let it pass. Two "
      + "heading into each other do not both stop. 0: they walk through each other." },
  { key: "npcDayHour", section: "World", label: "NPC day begins (hour)", kind: "number", default: 6, min: 0, max: 24,
    help: "The hour of the game's clock at which NPCs with a night path come back out to their day path, 0 to 24; 6.5 is "
      + "half past six. The same as the night hour: they keep to their day path. Applies at once." },
  { key: "npcNightHour", section: "World", label: "NPC night begins (hour)", kind: "number", default: 20, min: 0, max: 24,
    help: "The hour of the game's clock at which NPCs with a night path finish their round and walk to it. Applies at once." },
  { key: "npcHourSpread", section: "World", label: "NPC hours spread (minutes)", kind: "number", default: 60, min: 0, max: 240, integer: true,
    help: "NPCs do not all go at once: each goes up to this many minutes after the hour, always at its own time." },
  { key: "partyMapSeconds", section: "World", label: "Party on the world map (seconds)", kind: "number", default: 1, min: 0, max: 60, integer: true,
    help: "How often an open world map asks where the player's party members are. 0: the world map does not show them." },
  { key: "shadowDay", section: "World", label: "Character shadows by day (%)", kind: "number", default: 35, min: 0, max: 100, integer: true,
    help: "How dark the shadows of players, NPCs and creatures are in full daylight, and close to a light at night. Applies at once." },
  { key: "shadowNight", section: "World", label: "Character shadows in the dark (%)", kind: "number", default: 12, min: 0, max: 100, integer: true,
    help: "How dark they are at night and on dark maps, away from any light; they fade to this as the day ends. Applies at once." },
  { key: "shadowLights", section: "World", label: "Shadows thrown by lights (%)", kind: "number", default: 85, min: 0, max: 100, integer: true,
    help: "How dark the shadow is that falls away from a torch, lantern or window nearby. 0: lights throw none. Applies at once." },
  { key: "shadowLength", section: "World", label: "Character shadow length (%)", kind: "number", default: 60, min: 0, max: 200, integer: true,
    help: "How long the shadows are that fall away from the sun and from lights. At 100 the longest is about as long as a player is tall. "
      + "0 leaves only the shade under the feet. Applies at once." },
  { key: "shadowSoftness", section: "World", label: "Character shadow softness (pixels)", kind: "number", default: 2.5, min: 0, max: 10,
    help: "How blurred the edge of those shadows is. 0 gives a sharp edge. Applies at once." },
  { key: "zoomFarthest", section: "World", label: "Farthest zoom", kind: "number", default: 2, min: 1, max: 4,
    help: "How far players can zoom out on a computer, as times the world's normal size. 1 shows the most of the world; at 2 they see "
      + "half as much of it across and down. Only pixel-perfect zooms are used: on most screens those are whole numbers, and 1.5 becomes 2. Applies at once." },
  { key: "zoomFarthestTouch", section: "World", label: "Farthest zoom on phones and tablets", kind: "number", default: 1, min: 1, max: 4,
    help: "The same for touch screens, which are smaller and show less of the world at any zoom. Applies at once." },
  { key: "zoomClosest", section: "World", label: "Closest zoom", kind: "number", default: 3, min: 1, max: 6,
    help: "How far players can zoom in, as times the world's normal size. Below the farthest zoom, players cannot zoom at all. Applies at once." },
  { key: "nameplateSize", section: "World", label: "Nameplate text size (pixels)", kind: "number", default: 17, min: 8, max: 32, integer: true,
    help: "How big the name and the level are on the nameplates over the heads of players, NPCs and creatures, in pixels of the screen: the same at every zoom. The health, the spell being cast and the guild or title under the feet are a little smaller. Applies at once." },
  { key: "nameplateSizeTouch", section: "World", label: "Nameplate text size on phones and tablets (pixels)", kind: "number", default: 12, min: 8, max: 32, integer: true,
    help: "The same for touch screens, which are smaller. Applies at once." },
  { key: "nameplateWidth", section: "World", label: "Nameplate width (pixels)", kind: "number", default: 150, min: 40, max: 300, integer: true,
    help: "How wide the health bar and the cast bar on a nameplate are, in pixels of the screen. A name that is too long for it is cut off with dots. Applies at once." },
  { key: "nameplateWidthTouch", section: "World", label: "Nameplate width on phones and tablets (pixels)", kind: "number", default: 104, min: 40, max: 300, integer: true,
    help: "The same for touch screens, which are smaller. Applies at once." },
  { key: "nameplateOthers", section: "World", label: "Other nameplates while a player has a target (%)", kind: "number", default: 20, min: 0, max: 100, integer: true,
    help: "How clear the nameplates of everyone but the target are while a player has one, so the target stands out. 100 does not fade them. Applies at once." },
  { key: "speechSize", section: "World", label: "Chat bubble size (pixels)", kind: "number", default: 18, min: 8, max: 32,
    help: "How big the words are that players and NPCs say over their heads, in pixels of the screen: the same at every zoom. Applies at once." },
  { key: "speechSizeTouch", section: "World", label: "Chat bubble size on phones and tablets (pixels)", kind: "number", default: 13, min: 8, max: 32,
    help: "The same for touch screens, which are smaller. Applies at once." },
  { key: "weatherCycleMinutes", section: "World", label: "Weather cycle (minutes)", kind: "number", default: 30, min: 1, max: 1440, integer: true,
    help: "How long a random-weather world keeps the weather it settled on; applies from the next weather change." },

  // Maps
  iconColor("mapDungeonColor", "Dungeon", "#1448be", SWIRL_SHADES),
  iconColor("mapRaidColor", "Raid", "#0e7a2c", SWIRL_SHADES),
  iconColor("mapHouseColor", "House", "#c8553d", " Towns are marked in it too."),
  iconColor("mapCaveColor", "Cave", "#5b6270"),
  iconColor("mapInnColor", "Inn", "#d99a2b"),
  iconColor("mapMerchantColor", "Merchant", "#3d8f62"),
  iconColor("mapGroupColor", "Group destination", "#d8362a", " It stands at the entrance of the dungeon the group finder made a group for."),
  // Duels
  { key: "duelCountdownSeconds", section: "Duels", label: "Duel countdown (seconds)", kind: "number", default: 5, min: 1, max: 30, integer: true,
    help: "How many seconds the countdown lasts before a duel begins; applies from the next duel." },
  { key: "duelAllowInWorld", section: "Duels", label: "Allow duels in the open world (1 yes, 0 no)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "Whether players may duel where PvP is allowed, outside dungeons; applies from the next duel request." },
  { key: "duelAllowInTown", section: "Duels", label: "Allow duels in towns (1 yes, 0 no)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "Whether players may duel inside no-PvP areas (towns), outside dungeons; applies from the next duel request." },
  { key: "duelAllowInDungeon", section: "Duels", label: "Allow duels in dungeons (1 yes, 0 no)", kind: "number", default: 0, min: 0, max: 1, integer: true,
    help: "Whether players may duel inside dungeon instances; applies from the next duel request." },
  { key: "duelAvoidanceEnabled", section: "Duels", label: "Avoidance rules (1 on, 0 off)", kind: "number", default: 1, min: 0, max: 1, integer: true,
    help: "Whether the radius and inactivity forfeit rules are active; applies from the next duel." },
  { key: "duelRadiusTiles", section: "Duels", label: "Duel radius (tiles)", kind: "number", default: 15, min: 5, max: 100, integer: true,
    help: "How far from the duel's center a duelist may go before forfeiting, and how far apart two players may stand to begin one; applies from the next duel." },
  { key: "duelInactivitySeconds", section: "Duels", label: "No-action forfeit (seconds)", kind: "number", default: 30, min: 0, max: 300, integer: true,
    help: "How long a duelist may go without an offensive action before forfeiting. 0: no inactivity rule; applies from the next duel." },
  { key: "duelCenterMarker", section: "Duels", label: "Center marker", kind: "text", default: "flag", maxLength: 200,
    help: "What marks the center of a duel: \"flag\" for the built-in flag, or the path of an image to draw there instead; applies from the next duel." },

  { key: "mapZoneColors", section: "Maps", label: "Zone colors by kind", kind: "colors", maxLength: 2000,
    default: "grassland #6f9a45, forest #3f7440, rock #8a6848, desert #dcb96e, snow #dfe8ee",
    help: "The color the world map paints zones in, by their kind: each kind with its color, with commas between them. The zone map offers "
      + "these kinds. A zone with a color of its own keeps that one, and a kind that is not listed shows the map's own tiles. Applies at once." },
];

const BY_KEY = new Map(SETTINGS.map((d) => [d.key, d]));

export const defOf = (key: string): SettingDef | undefined => BY_KEY.get(key);

const currentOf = (key: string, ctx: SettingContext): number | string | undefined =>
  ctx.current ? ctx.current(key) : defOf(key)?.default;

/**
 * Work done again on every save, reload and preview of the same rows (up to LEVEL_CEILING evaluations each), kept by
 * formula text: the result depends on nothing else. Each map is emptied when it grows past MEMO_LIMIT.
 */
const MEMO_LIMIT = 256;
const capMemo = new Map<string, number>([[DEFAULT_XP, DEFAULT_CURVE_REACH]]);
const formulaMemo = new Map<string, ValidateResult>();
const remember = <T>(memo: Map<string, T>, key: string, value: T): T => {
  if (memo.size >= MEMO_LIMIT) memo.clear();
  memo.set(key, value);
  return value;
};

/** The XP curve's text in `ctx`, trimmed; the default's when the text there does not compile. */
function xpTextOf(ctx: SettingContext): string {
  const text = currentOf("xpToNextLevel", ctx);
  return typeof text === "string" && compileFormula(text.trim()).ok ? text.trim() : DEFAULT_XP;
}

/** maxLevelCap of the XP curve `text` (one that compiles), worked out once per text. */
function capOfXpText(text: string): number {
  const known = capMemo.get(text);
  if (known !== undefined) return known;
  const compiled = compileFormula(text);
  return remember(capMemo, text, compiled.ok ? maxLevelCap(compiled.fn) : DEFAULT_CURVE_REACH);
}

const STAT_FORMULAS = ["maxHealth", "maxMana"];

/**
 * The highest level the health and mana formulas are checked to: the level cap, or with none the level the XP curve
 * lets a character reach (maxLevelCap, itself bounded at LEVEL_CEILING), and never less than formulaCheckTop(0).
 */
export const statCheckTop = (ctx: SettingContext): number =>
  ctx.maxLevel > 0 ? ctx.maxLevel : Math.max(formulaCheckTop(0), capOfXpText(xpTextOf(ctx)));

/**
 * Compiles `text` and runs it at every level from 1 to the check top: each result must be finite and, floored, within
 * the def's range. With no level cap, the XP curve's range is checked only to DEFAULT_CURVE_REACH: it must reach as far
 * as today's curve, and a steeper one needs a max level set. Health and mana are checked to statCheckTop.
 */
export function validateFormula(def: SettingDef, text: string, ctx: SettingContext): ValidateResult {
  if (typeof text !== "string") return { ok: false, error: "A formula must be text." };
  const trimmed = text.trim();
  const top = STAT_FORMULAS.includes(def.key) ? statCheckTop(ctx) : formulaCheckTop(ctx.maxLevel);
  const rangeTop = def.key === "xpToNextLevel" && !(ctx.maxLevel > 0) ? DEFAULT_CURVE_REACH : top;
  // The outcome depends only on these: the same check asked again (a reload, a preview) is not run again.
  const memoKey = `${def.key}\u0000${def.min}\u0000${def.max}\u0000${top}\u0000${rangeTop}\u0000${trimmed}`;
  const known = formulaMemo.get(memoKey);
  if (known) return { ...known };
  const compiled = compileFormula(trimmed);
  if (!compiled.ok) return remember(formulaMemo, memoKey, { ok: false, error: compiled.error });
  for (let level = 1; level <= top; level++) {
    const result = compiled.fn(level);
    const floored = Math.floor(result);
    const inRangeCheck = level <= rangeTop;
    const bad = !Number.isFinite(result)
      || (inRangeCheck && def.min !== undefined && floored < def.min)
      || (inRangeCheck && def.max !== undefined && floored > def.max);
    if (bad) return remember(formulaMemo, memoKey, { ok: false, error: `At level ${level} the formula gives ${result}.` });
  }
  return remember(formulaMemo, memoKey, { ok: true, value: trimmed });
}

const SPEED_KEYS = ["walkSpeed", "mountSpeedMultiplier", "ghostSpeedMultiplier"];

/** A plain decimal: an optional sign, digits, and an optional fraction (no hex, exponent, Infinity or blank). */
const PLAIN_DECIMAL = /^[+-]?\d+(?:\.\d+)?$/;

function toNumber(raw: unknown): number {
  if (typeof raw === "number") return raw;
  if (typeof raw === "string" && PLAIN_DECIMAL.test(raw.trim())) return Number(raw.trim());
  return NaN;
}

/** The refusal when the health or mana formula in `ctx` does not fit under level cap `cap` (0: none). */
function statFormulasMisfit(ctx: SettingContext, cap: number): string | undefined {
  const under: SettingContext = { ...ctx, maxLevel: cap };
  for (const key of STAT_FORMULAS) {
    const formulaDef = defOf(key)!;
    const text = currentOf(key, ctx);
    const usable = typeof text === "string" && compileFormula(text.trim()).ok ? text : String(formulaDef.default);
    const fits = validateFormula(formulaDef, usable, under);
    if (fits.ok) continue;
    const where = cap > 0 ? `up to level ${cap}` : `with no level cap (checked to level ${statCheckTop(under)})`;
    return `${formulaDef.label} formula does not fit ${where}: ${fits.error} Change it first.`;
  }
  return undefined;
}

/** The longest sprite sheet name a "sheet" setting holds (the NPC sprite columns are VARCHAR(255)). */
export const SHEET_NAME_MAX = 255;

/** A color as the settings hold it. */
const COLOR = /^#[0-9a-f]{6}$/;
/** A zone's kind, as modules/zones.ts takes one. */
const KIND_WORD = /^[a-z]{1,32}$/;

/** A "colors" value read: each word with its color, or why it cannot be. Empty text is an empty list. */
export function parseColors(text: string): { ok: true; colors: Record<string, string> } | { ok: false; error: string } {
  const colors: Record<string, string> = {};
  for (const part of text.split(/[,\n]/).map((p) => p.trim().toLowerCase()).filter(Boolean)) {
    const [word = "", color = "", ...more] = part.split(/[\s:=]+/);
    if (!KIND_WORD.test(word) || !COLOR.test(color) || more.length) return { ok: false, error: `"${part}" is not a kind and a color. One looks like forest #3f7440.` };
    if (Object.hasOwn(colors, word)) return { ok: false, error: `${word} is listed twice.` };
    colors[word] = color;
  }
  return { ok: true, colors };
}

/** The checks of the settings that are words or colors. */
function validateText(def: SettingDef, raw: unknown): ValidateResult {
  if (typeof raw !== "string") return { ok: false, error: `${def.label} must be text.` };
  const text = raw.trim();
  if (def.kind === "color") {
    const color = text.toLowerCase();
    return COLOR.test(color) ? { ok: true, value: color } : { ok: false, error: `${def.label} must be a color such as #3f7440.` };
  }
  if (def.maxLength !== undefined && text.length > def.maxLength) return { ok: false, error: `${def.label} is ${def.maxLength} characters at most.` };
  if (def.kind === "colors") {
    const read = parseColors(text);
    return read.ok ? { ok: true, value: Object.entries(read.colors).map(([word, color]) => `${word} ${color}`).join(", ") } : read;
  }
  if (!text) return { ok: false, error: `${def.label} cannot be empty.` };
  if (/[\u0000-\u001f]/.test(text)) return { ok: false, error: `${def.label} is one line of plain text.` };
  return { ok: true, value: text };
}

export function validateValue(def: SettingDef, raw: unknown, ctx: SettingContext): ValidateResult {
  if (def.kind === "text" || def.kind === "color" || def.kind === "colors") return validateText(def, raw);
  if (def.kind === "sheet") {
    if (typeof raw !== "string") return { ok: false, error: `${def.label} must be a sprite sheet name.` };
    const name = String(raw ?? "").trim();
    if (name.length > SHEET_NAME_MAX) return { ok: false, error: `${def.label} is ${SHEET_NAME_MAX} characters at most.` };
    if (/[\u0000-\u001f]/.test(name)) return { ok: false, error: `${def.label} has a character a sprite sheet name cannot.` };
    return { ok: true, value: name };
  }
  if (def.kind === "formula") {
    const result = validateFormula(def, raw as string, ctx);
    if (!result.ok || def.key !== "xpToNextLevel" || ctx.maxLevel > 0) return result;
    // With no cap the XP curve sets how far levelling goes: the health and mana formulas must fit that far.
    const withCurve: SettingContext = { ...ctx, current: (key) => (key === "xpToNextLevel" ? result.value : currentOf(key, ctx)!) };
    const misfit = statFormulasMisfit(withCurve, 0);
    return misfit ? { ok: false, error: misfit } : result;
  }

  const value = toNumber(raw);
  if (!Number.isFinite(value)) return { ok: false, error: `${def.label} must be a number.` };
  if (def.integer && !Number.isInteger(value)) return { ok: false, error: `${def.label} must be a whole number.` };

  if (def.min !== undefined && value < def.min) return { ok: false, error: `${def.label} must be at least ${def.min}.` };
  let max = def.max;
  if (def.key === "maxLevel") {
    const xpDef = defOf("xpToNextLevel")!;
    const curve = xpTextOf(ctx);
    max = capOfXpText(curve);
    if (value === 0) {
      // Turning the cap off puts the curve under the no-cap rules, so recheck it as they would.
      const fits = validateFormula(xpDef, curve, { ...ctx, maxLevel: 0 });
      if (!fits.ok) return { ok: false, error: `Remove the level cap only after the XP curve fits without one: ${fits.error}` };
    } else {
      if (max === 0) {
        const compiled = compileFormula(curve);
        const first = compiled.ok ? compiled.fn(1) : NaN;
        return { ok: false, error: `The XP formula is invalid at level 1 (it gives ${first}), so no level cap fits under it; change the XP formula first.` };
      }
      // The XP curve must fit every level up to the new cap, whoever saves it.
      const fits = validateFormula(xpDef, curve, { ...ctx, maxLevel: value });
      if (!fits.ok) return { ok: false, error: `The XP curve does not fit up to level ${value}: ${fits.error}` };
    }
  }
  if (max !== undefined && value > max) return { ok: false, error: `${def.label} must be at most ${max}.` };

  // The health and mana formulas were checked only to the cap they were saved under: hold them to the new one.
  if (def.key === "maxLevel") {
    const misfit = statFormulasMisfit(ctx, value);
    if (misfit) return { ok: false, error: misfit };
  }

  if (SPEED_KEYS.includes(def.key)) {
    const of = (key: string): number => (key === def.key ? value : Number(currentOf(key, ctx)));
    const fastest = of("walkSpeed") * Math.max(of("mountSpeedMultiplier"), of("ghostSpeedMultiplier"));
    if (Number.isFinite(fastest) && fastest > MAX_MOVE_SPEED) {
      return { ok: false, error: `Walk speed times the larger of the mount and ghost multipliers must be at most ${MAX_MOVE_SPEED} px/s (30 px a tick); this gives ${Math.round(fastest * 100) / 100}.` };
    }
  }

  if (def.key === "raidSize") {
    const party = Number(currentOf("partySize", ctx));
    if (Number.isFinite(party) && value < party) return { ok: false, error: `Raid size must be at least the party size (${party}).` };
  }
  if (def.key === "partySize") {
    const raid = Number(currentOf("raidSize", ctx));
    if (Number.isFinite(raid) && value > raid) return { ok: false, error: `Party size must be at most the raid size (${raid}).` };
  }
  return { ok: true, value };
}
