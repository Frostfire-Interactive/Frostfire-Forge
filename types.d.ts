type Nullable<T> = T | null;

type DatabaseEngine = "mysql" | "postgres" | "sqlite";

declare interface Packet {
  type: string;
  data: PacketData;
  id: Nullable<string>;
  useragent: Nullable<string>;
  language: Nullable<string>;
  publicKey: Nullable<string>;
  chatDecryptionKey: Nullable<string>;
  /** With AUTH on a resumed handoff: what the client did in the gap (socket/arrival.ts gapInputOf). */
  gap?: unknown;
}

declare interface PacketType {
  [key: string]: string;
}

declare interface PacketData {
  data: Array<any>;
}

declare interface Identity {
  id: string;
  useragent: string;
  chatDecryptionKey: string;
}

declare interface ClientRateLimit {
  id: string;
  requests: number;
  rateLimited: boolean;
  time: Nullable<number>;
  windowTime: number;
}

declare interface RateLimitOptions {
  maxRequests: number;
  time: number;
  maxWindowTime: number;
}

declare interface MapData {
  name: string;
  data: any;
  compressed: Buffer;
  chunks: any;
}

declare interface TilesetData {
  name: string;
  data: Buffer;
}

declare interface ScriptData {
  name: string;
  data: string;
}

declare interface Player {
  id: Nullable<string>;
  /** The character's name. */
  username: Nullable<string>;
  /** characters.id of the character played. */
  characterId?: number;
  accountId?: number;
  /** The account's username. */
  accountUsername?: string;
  position: PositionData;
  location: Nullable<LocationData>;
  map: Nullable<string>;
  layer: Nullable<string>;
  stats: Nullable<StatsData>;
  isStealth: boolean;
  isAdmin: Nullable<boolean>;
  isGuest: Nullable<boolean>;
  /** Paid for the game (accounts.subscribed). Only read by the subscription locks; true for all when subscriptions are off. */
  isSubscribed: Nullable<boolean>;
  isNoclip: Nullable<boolean>;
  pvp: Nullable<boolean>;
  last_attack: Nullable<number>;
  animation: Nullable<string>;
  friends: Nullable<string[]>;
  invitiations: Nullable<string[]>;
  mounted: boolean;
  mount_type: Nullable<string>;
}

type QuestObjectiveType = "kill" | "collect" | "talk" | "explore";
type QuestRepeatable = "none" | "repeatable" | "daily";
type QuestState = "active" | "ready" | "completed";

declare interface QuestObjective {
  id: number;
  quest_id: number;
  sort_order: number;
  type: QuestObjectiveType;
  target: string;
  required_count: number;
  target_x: Nullable<number>;
  target_y: Nullable<number>;
  target_radius: Nullable<number>;
  /** A kill or collect objective's area (with target_x, target_y and target_radius): where the quest markers point. */
  target_map: Nullable<string>;
  description: Nullable<string>;
}

declare interface QuestReward {
  id: number;
  quest_id: number;
  item_name: string;
  quantity: number;
  is_choice: boolean;
  sort_order: number;
  /** The item's details, added when a quest is sent to a client (quests/rewards.ts withRewardItems): its quest windows show an item the player does not hold as the bags would. */
  item?: Item & { iconUrl: string | null };
}

declare interface Quest {
  id: number;
  name: string;
  zone: Nullable<string>;
  offer_text: string;
  description: string;
  progress_text: string;
  completion_text: string;
  required_level: number;
  quest_level: number;
  xp_reward: number;
  copper_reward: number;
  repeatable: QuestRepeatable;
  next_quest_id: Nullable<number>;
  sort_order: number;
  /** Hydrated at asset-load time, not columns on the quests row. */
  objectives: QuestObjective[];
  rewards: QuestReward[];
  prerequisites: number[];
}

declare interface QuestLogEntry {
  quest_id: number;
  state: QuestState;
  accepted_at: number;
  completed_at: number;
  times_completed: number;
  /** objective_id -> current count */
  progress: Record<number, number>;
}

declare interface QuestLogData {
  active: QuestLogEntry[];
  completed: number[];
}

declare interface QuestOffer {
  questId: number;
  name: string;
  questLevel: number;
  requiredLevel: number;
  marker: QuestMarkerState;
  action: "offer" | "incomplete" | "turnin";
  reason: QuestEligibility;
}

declare interface ObjectiveUpdate {
  questId: number;
  objectiveId: number;
  type: QuestObjectiveType;
  target: string;
  count: number;
  required: number;
  /** This update pushed the whole quest to 'ready'. */
  questReady: boolean;
}

type QuestMarkerState =
  | "available"
  | "available_future"
  | "in_progress"
  | "ready"
  | "none";

type QuestEligibility =
  | "available"
  | "active"
  | "ready"
  | "completed"
  | "level_too_low"
  | "missing_prerequisite"
  | "log_full"
  | "daily_not_reset"
  | "unknown_quest";

declare type ParticleDirections = Partial<Record<"up" | "down" | "left" | "right", { x: number; y: number } | null>>;
type ParticleShape = "round" | "star" | "ring" | "spark" | "flame" | "drop" | "bolt" | "shard" | "slash" | "orb" | "nova" | "wisp" | "leaf" | "chip" | "smolder" | "ray" | "rune" | "toll";

declare interface Particle {
  name: string | null;
  size: number;
  color: string | null;
  velocity: {
      x: number;
      y: number;
  };
  lifetime: number;
  opacity: number;
  visible: boolean;
  gravity: {
      x: number;
      y: number;
  };
  localposition: {
    x: number | 0;
    y: number | 0;
  } | null;
  interval: number;
  amount: number;
  staggertime: number;
  currentLife: number | null;
  initialVelocity: {
    x: number;
    y: number;
  } | null;
  spread: {
    x: number;
    y: number;
  };
  weather: WeatherData | 'none';
  affected_by_weather: Nullable<boolean>;
  zIndex: number;
  /** Brightness of the glow (0 = none). */
  glow_intensity: number;
  /** How far the glow reaches past the particle, in px (0 = derived from size and intensity, the old look). */
  glow_radius?: number;
  /** One steady light at the particle's position instead of an emitted stream (no lifetime, movement or spread). */
  static_light?: boolean;
  /** Where it sits when the character it is on faces each way, in place of localposition: null leaves it out, a missing way is as usual. */
  directions?: ParticleDirections | null;
  /** How much light the whole particle (core and glow) gives off, day and night: 1 = as drawn, 0 = none, above 1 brighter. */
  brightness?: number;
  affected_by_time: Nullable<boolean>;
  time_on: Nullable<string>;
  time_off: Nullable<string>;
  /** The sprite (asset server, assets/sprites) emitted in place of the round dot, `size` px wide; null = the dot. */
  image?: Nullable<string>;
  /** How it is drawn over what is behind it: "light" (the default) adds its light, "normal" lays its colour over it, so it
   *  shows on bright ground too (smoke over snow). An image is always laid over. */
  blend?: "light" | "normal";
  /** The color it has at the end of its life, reached little by little; null = the one it starts with. */
  color_end?: Nullable<string>;
  /** Its size at the end of its life, in px; 0 = the one it starts with. */
  size_end?: number;
  /** How unsteady it is, 0 to 1, as a flame is: it sways, and the light it gives rises and falls. */
  flicker?: number;
  /** How much of the dark the light on the ground lifts, 0 to 1, over the tint every glow gives it. */
  ground_light?: number;
  /** The share of its life it takes to appear, 0 to 1; 0 = it is there at once. */
  fade_in?: number;
  /** Each starts on the edge of the oval its spread makes, not anywhere within it. */
  ring?: boolean;
  /** What it is drawn as without an image: a soft round dot, a glint with four points, a whole ring, or a shape with a hard edge. */
  shape?: ParticleShape;
  /** px a second it sets off with away from the middle, on top of its velocity; less than 0 = toward it, 0 = none. */
  burst?: number;
  /** How quickly the air slows it: each second its speed falls to 1 / e^drag. */
  drag?: number;
  /** Degrees a second a shape that does not point its way tumbles. */
  spin?: number;
  /** How much smaller some are than others, 0 to 1. */
  vary?: number;
  /** How much of a shape with a hard edge is white hot, 0 to 1. */
  core?: number;
  /** How much what bursts out of a hit flies on the way the spell came, 0 to 1; 0 = all round. */
  aim?: number;
  /** Degrees a second one that starts on a ring goes around it; less than 0 = the other way. */
  orbit?: number;
  /** px to each side that the trail of a spell in flight winds, as two strands that cross. */
  weave?: number;
  /** ms after an effect begins that it is first given off. */
  delay?: number;
  /** How far it floats up and down from its place (px), and the seconds one float up and down takes. */
  hover?: number;
  hover_time?: number;
}

type NullablePlayer = Player | null;

declare interface InventoryItem {
  name: string;
  quantity: Nullable<number>;
}

type ItemType = "consumable" | "equipment" | "material" | "quest" | "miscellaneous";
type ItemQuality = "common" | "uncommon" | "rare" | "epic" | "legendary";
type ItemSlot = "helmet" | "necklace" | "shoulderguards" | "cape" | "chestplate" | "wristguards" | "gloves" | "belt" | "pants" | "boots" | "ring_1" | "ring_2" | "trinket_1" | "trinket_2" | "weapon" | "off_hand_weapon" | "bag";

declare interface Item {
  name: string;
  quality: ItemQuality;
  type: ItemType;
  description: string;
  icon: Nullable<string>;
  stat_armor: Nullable<number>;
  stat_damage: Nullable<number>;
  /** Added to the wearer's heals (Damage adds nothing to them). */
  stat_healing?: Nullable<number>;
  stat_critical_chance: Nullable<number>;
  stat_critical_damage: Nullable<number>;
  stat_health: Nullable<number>;
  stat_mana: Nullable<number>;
  stat_avoidance: Nullable<number>;
  /** Takes damage off what other players do to the wearer. */
  stat_resilience?: Nullable<number>;
  level_requirement: Nullable<number>;
  equipable: boolean;
  equipment_slot: Nullable<ItemSlot>;
  bag_slots: Nullable<number>;
  /** What a vendor pays for one, in copper. Nothing set is 1; 0 is an item vendors do not buy. */
  sell_price?: Nullable<number>;
  /** What a vendor charges for one, in copper, where the NPC sets no price of its own. */
  buy_price?: Nullable<number>;
  /** Consumables: the health and mana using one gives back, at once. */
  restore_health?: Nullable<number>;
  restore_mana?: Nullable<number>;
  /** Consumables: one that cannot be used in combat. */
  no_combat?: boolean;
  /** The home item: a consumable that is never used up and takes its player to their home inn. One item is it. */
  teleports_home?: boolean;
  /** Soulbound: stays with whoever has it. It cannot be traded or mailed (it can still be sold or deleted). */
  soulbound?: boolean | number;
  /** How it binds: never, soulbound as soon as it is had, or bound the first time it is equipped. */
  binding?: "none" | "soulbound" | "equip";
  /** Whether vendors buy it (the table holds 1 or 0). Not set: they do. */
  sellable?: boolean | number;
  /** Consumables: how long (seconds) one gives its stats to who uses it. 0 is one that gives no effect. */
  effect_seconds?: Nullable<number>;
  /** Consumables that give an effect: those of one group replace each other. Nothing set is a group of its own. */
  effect_group?: Nullable<string>;
  /** A consumable that teaches this crafting recipe (its id) when used. */
  teaches_recipe?: Nullable<number>;
  /** Equipment: the sprite sheet it is drawn with when worn. Nothing set is the sheet named after the item. */
  sprite_sheet?: Nullable<string>;
}

/** One thing a vendor stocks: the item's name, and what one costs to buy there, in copper. */
declare interface VendorItem {
  item: string;
  /** What one costs at this NPC, in copper. Null: the item's own buy price. */
  price: number | null;
}

declare interface Equipment {
  chest_sprite: any;
  legs_sprite: any;
  head_sprite: any;
  username: string;
  helmet: Nullable<string>;
  head: Nullable<string>;
  body: Nullable<string>;
  necklace: Nullable<string>;
  shoulderguards: Nullable<string>;
  cape: Nullable<string>;
  chestplate: Nullable<string>;
  wristguards: Nullable<string>;
  gloves: Nullable<string>;
  belt: Nullable<string>;
  pants: Nullable<string>;
  boots: Nullable<string>;
  ring_1: Nullable<string>;
  ring_2: Nullable<string>;
  trinket_1: Nullable<string>;
  trinket_2: Nullable<string>;
  weapon: Nullable<string>;
  off_hand_weapon: Nullable<string>;
}

declare interface Icon {
  name: string;
  data: Buffer;
}

/**
 * One stop on a walking NPC's path, in pixels, and how long it waits there in ms. `map` names the map it is on when that
 * is not the NPC's own: an NPC goes from a point to one on another map at once, as through a door.
 */
declare interface NpcWalkPoint { x: number; y: number; wait: number; map?: string }
/**
 * A walking NPC's path: a loop of points walked at `speed` pixels a second. With a `night` it is where the NPC is by day:
 * at the night hour it walks `way`, from its first point to the first of the night's points, spends the night on those,
 * and comes back the same way in the morning (systems/npcroutine.ts). With one point it stands there, facing `face`.
 */
declare interface NpcWalk { speed: number; points: NpcWalkPoint[]; face?: string; night?: NpcNight }
declare interface NpcNight { way: NpcWalkPoint[]; points: NpcWalkPoint[]; face?: string }

declare interface Npc {
  id: Nullable<number>;
  last_updated: Nullable<number>;
  map: string;
  name: Nullable<string>;
  /** The title under its name, such as Innkeeper: as a creature's subname. */
  subname?: Nullable<string>;
  position: PositionData;
  hidden: boolean;
  script: Nullable<string>;
  dialog: Nullable<string>;
  /** Gossip chain, one line per conversation step. Cycles into dialog. */
  gossip?: Nullable<string>;
  particles: Nullable<Particle[]>;
  /** Whether quests can be assigned to this NPC in the editors. */
  quest_giver: boolean;
  /** What this NPC sells. An NPC with something in stock is a vendor, and buys what players sell. */
  vendor_items?: Nullable<VendorItem[]>;
  /** Whether players can make this NPC's inn their home. */
  innkeeper?: boolean;
  /** Whether players can use the auction house through this NPC. */
  auctioneer?: boolean;
  /** The id of the profession this NPC teaches. */
  trainer_profession?: Nullable<number>;
  /** How many of its ranks it teaches: every one when there is none said. */
  trainer_ranks?: Nullable<number>;
  /** A sound NPC: draws nothing and plays `sound` to players within `sound_radius` pixels, louder toward its middle. */
  sound_npc?: boolean;
  /** The audio file it plays (a name in the asset server's audio folder). */
  sound?: Nullable<string>;
  /** How far it is heard, in pixels. */
  sound_radius?: number;
  /** A path it walks round and round, stopping a while for a player who talks to it (systems/npcwalk.ts); null for none. */
  walk?: Nullable<NpcWalk>;
  sprite_type: 'none' | 'static' | 'animated';
  sprite_body: Nullable<string>;
  sprite_head: Nullable<string>;
  sprite_helmet: Nullable<string>;
  sprite_shoulderguards: Nullable<string>;
  sprite_neck: Nullable<string>;
  sprite_hands: Nullable<string>;
  sprite_chest: Nullable<string>;
  sprite_feet: Nullable<string>;
  sprite_legs: Nullable<string>;
  sprite_weapon: Nullable<string>;
  sprite_off_hand_weapon?: Nullable<string>;
  sprite_belt?: Nullable<string>;
  sprite_cape?: Nullable<string>;
  sprite_wristguards?: Nullable<string>;
}

declare interface LocationData {
  [key: string]: string;
}

declare interface PositionData {
  x: number;
  y: number;
  direction: string | null;
}

declare interface StatsData {
  health: number;
  max_health: number;
  total_max_health: number;
  mana: number;
  max_mana: number;
  total_max_mana: number;
  level: number;
  xp: number;
  max_xp: number;
  stat_critical_damage: number;
  stat_critical_chance: number;
  stat_armor: number;
  stat_damage: number;
  stat_healing: number;
  stat_health: number;
  stat_mana: number;
  stat_avoidance: number;
  /** From worn items alone. */
  stat_resilience?: number;
  absorbtion: number;
}

declare interface WeaponData {
  name: string;
  damage: number;
  mana: number;
  range: number;
  quality: string;
  type: string;
  description: string;
}

declare interface SoundData {
  name: string;
  data: Buffer;
  pitch: Nullable<number>;
}

declare interface SpriteSheetData {
  name: string;
  width: number;
  height: number;
  data: Buffer;
}

declare interface SpriteData {
  name: string;
  data: Buffer;
  hash: Nullable<string>;
}

declare interface SpellEffect {
  type: string;
  value: number;
  duration?: number;
  interval?: number;
  stackable?: boolean;
  max_stacks?: number;
  target_particles?: string;
  radius?: number;
  count?: number;
  threshold?: number;
  state?: string;
  stat?: string;
  spell?: string;
  required?: boolean;
  consume?: boolean;
  /** Which spell another one readies or adds, what is better about it, and what a broken shield does. */
  cast?: string;
  gives?: string;
  does?: string;
  /** Who gets a changed stat, where a step goes, what a push is away from, what a cleanse is limited to. */
  who?: string;
  to?: string;
  from?: string;
  only?: string;
  delay?: number;
  alone?: number;
  only_alone?: boolean;
  same_target?: boolean;
  carries?: boolean;
  /** What the target has to be for the effect to happen, and for "my_spell" which spell it has to be under. */
  when?: string;
  of?: string;
  /** Set by a cast, never stored: added by a talent; the spot a push is away from; what damage over time makes of its target. */
  added?: boolean;
  at?: { x: number; y: number };
  brings?: import("./src/systems/modifierstats").BroughtStat[];
  /** Set by a cast, never stored: how many times its own strength a periodic amount has. */
  power?: number;
  /** Set by a cast, never stored: when damage over time is stronger, and what its target's death gives the caster's resource. */
  later?: import("./src/systems/modifierstats").LaterDot[];
  pays?: number;
  /** Set by a cast, never stored: damage over time that stays while its target has less health than this percent. */
  holds?: number;
  /** Who else is hit harder, when, and how long a readied slow lasts. */
  how?: string;
  moment?: string;
  seconds?: number;
  /** Damage over time: the spell it counts as, and how many stacks one cast gives. */
  as?: string;
  /** A heal in need: how often it moves on, how far, and what it is worth unused. What comes afterwards: for how long. What a talent adds to a shield. */
  hops?: number;
  reach?: number;
  unused?: number;
  lasts?: number;
  more?: number;
  stacks?: number;
  /** For a spell whose area stays: only the first time somebody is caught in it. */
  once?: boolean;
  /** A cleanse: the healing is stronger by this when it took something off, and what it took is thrown at an enemy this near. */
  stronger?: number;
  throws?: number;
  below?: number;
  second?: number;
  every?: number;
  /** Of damage given back: how much of it a player takes, in percent. */
  players?: number;
  /** Of shared healing: only what a share of the caster's own damage heals them by. */
  drained?: boolean;
  over?: number;
  /** How much of the damage put off never comes, in percent. */
  gone?: number;
  /** Before the spell of "later" lands, its caster appears behind the target. */
  behind?: boolean;
  /** A step: the spell hits those it passes. */
  passes?: boolean;
  /** A minion: creatures near attack it (px), and whether it is the body its caster left. */
  lures?: number;
  own?: boolean;
  body?: boolean;
  /** How far a river carries those in it (px). */
  pushes?: number;
  with?: string;
  /** Minions. */
  creature?: string;
  health?: number;
  most?: number;
  draws?: boolean;
  stays?: boolean;
  copy?: boolean;
  /** What is extended, for each of the resource used up, and whether it starts over first. */
  what?: string;
  each?: boolean;
  restart?: boolean;
  /** Set off without ending it; not the target itself; as the spell itself; how much it slows; how near; how long nothing removes it. */
  keeps?: boolean;
  skip?: boolean;
  whole?: boolean;
  slow?: number;
  near?: number;
  sealed?: number;
}

declare interface SpellData {
  /** Its damage is what it is: level and Damage add nothing (health_damage). */
  exact?: boolean;
  id: Nullable<number>;
  name: string;
  damage: number;
  mana: number;
  range: number;
  type: string;
  cast_time: number;
  description: string;
  can_move: number;
  cooldown: number;
  icon: Nullable<string>;
  sprite: Nullable<string>;
  particles: Nullable<string>;
  effects: SpellEffect[];
  aoe_radius: Nullable<number>;
  ground_aoe: Nullable<number>;
  ground_duration: Nullable<number>;
  is_thrown: Nullable<number>;
  charge_distance: Nullable<number>;
  teleport_behind: Nullable<number>;
  /** The spell this one is the next rank of, by name (systems/spellranks.ts): a player who knows both has only this one. */
  replaces?: Nullable<string>;
  /** What its damage to players is worth in percent of that to creatures; 100 when absent. */
  player_strength?: Nullable<number>;
}

declare interface LearnedSpell {
  spell: string;
  username: string;
}

type NPCScript = {
  onCreated: (this: Npc) => void;
  say: (this: Npc, message: string) => void;
};

declare interface WeatherData {
  name: string;
  temperature: number;
  humidity: number;
  wind_speed: number;
  wind_direction: string;
  precipitation: number;
  ambience: number;
  /** How much of the sky is cloud, 0 to 100: a real place's reading (systems/weatherapi.ts), or what the Weather Editor
   * set; the client shades the ground with drifting cloud shadows by day from it, and guesses it from the look when null. */
  clouds?: number | null;
  /** What the weather sounds like (systems/weathersounds.ts); none when absent. */
  sounds?: WeatherSounds | null;
}

/** An audio file of the asset server heard while a weather's intensity is from `from` to `to`, at `volume` (0 to 1). */
declare interface WeatherSound {
  name: string;
  from: number;
  to: number;
  volume: number;
}

/** An audio file of the asset server heard at a lightning strike, at `volume` (0 to 1): thunder has no range. */
declare interface WeatherThunder {
  name: string;
  volume: number;
}

/** A weather's sounds of each kind (systems/weathersounds.ts). */
declare interface WeatherSounds {
  rain: WeatherSound[];
  wind: WeatherSound[];
  thunder: WeatherThunder[];
}

/** What a weather reads, as the control panel shows it: degrees Fahrenheit, percent, miles an hour, where the wind blows to on screen, and how much falls (0 to 100). */
declare interface WeatherConditions {
  temperature: number;
  humidity: number;
  wind_speed: number;
  wind_direction: string;
  precipitation: number;
}

declare interface WorldData {
  name: string;
  weather: string;
  players: Nullable<number>;
}

declare interface LegacyQuest {
  id: number;
  name: string;
  description: string;
  reward: number;
  xp_gain: number;
  required_quest: number;
  required_level: number;
}

declare interface MapProperties {
  name: string;
  width: number;
  height: number;
  tileWidth: number;
  tileHeight: number;
  warps: Nullable<WarpObject[]>;
  graveyards: Nullable<GraveyardObject[]>;
  shadowLayerNames?: Nullable<string[]>;
  chests?: import("./src/systems/dungeons/types").MapChestObject[];
  dungeonPortals?: import("./src/systems/dungeons/types").DungeonPortalObject[];
  summoningStones?: import("./src/systems/mapobjects").SummoningStoneObject[];
  version: string;
  /** Worlds only: where new players start, in pixels. */
  spawn?: Nullable<{ x: number; y: number }>;
}

declare interface PlayerProperties {
  width: number;
  height: number;
}

declare interface WarpObject {
  name: string;
  map: string;
  x: number;
  y: number;
  position: {
    x: number;
    y: number;
  };
  size: {
    width: number;
    height: number;
  };
  layer: Nullable<string>;
}

declare interface GraveyardObject {
  name: string;
  position: {
    x: number;
    y: number;
  };
  layer: Nullable<string>;
}

declare interface Currency {
  copper: number;
  silver: number;
  gold: number;
}

declare interface Mount {
  name: string;
  description: string;
  particles: string | null;
  icon: string | null |Buffer<any>;
}

declare interface Authentication {
  authenticated: boolean;
  completed: boolean;
  error: Nullable<string>;
  data: Nullable<PlayerData>;
  /** The token was checked and the rows were read before it (socket/loginprefetch.ts): `data` is null. */
  prefetched?: boolean;
  /** The account has no active character to play (none chosen, deleted, or another account's): `data` is null. */
  characterRequired?: boolean;
}

declare interface PlayerData {
  /** The account's id. */
  id: string;
  /** The character's name. */
  username: string;
  accountId: number;
  /** The account's username (permissions, whitelist, subscriptions are the account's). */
  accountUsername: string;
  characterId: number;
  /** The character's class id (systems/classes.ts); null while the account has made no character. */
  characterClass?: number | null;
  /** The id of their subclass (systems/subclasses.ts). */
  subclassId?: number | null;
  location: {
    map: string;
    position: {
      x: number;
      y: number;
      direction: string;
    };
  };
  permissions: string[];
  stats: statsData;
  currency: {
    copper: number;
    silver: number;
    gold: number;
  };
  friends: string[];
  party_id: string;
  guild_id: string;
  guild_name: string;
  guild: string[];
  config: Array<{
    fps: number;
    music_volume: number;
    effects_volume: number;
    ambience_volume: number;
    weather_volume: number;
    auto_loot: boolean;
    epilepsy_mode: boolean;
    muted: boolean;
    hotbar_config: any[];
  }>;
  questlog: QuestLogData;
  isAdmin: boolean;
  isGuest: boolean;
  isSubscribed: boolean;
  isStealth: boolean;
  isNoclip: boolean;
  isDead: number;
  corpse: { map: string; x: number; y: number } | null;
  inventory: any;
  party: string[];
  friends: string[];
  collectables: object[Collectable];
  learnedSpells: {[key: string]: { sprite: Nullable<string> }};
  hotbarConfig: string | null;
  equipment: Equipment;
}

declare interface Collectable {
  type: string;
  item: string;
  username: string;
  icon: Nullable<string | null | Buffer<any>>;
}

declare interface SpriteSheetTemplate {
  name: string;
  imageSource: string;
  frameWidth: number;
  frameHeight: number;
  columns: number;
  rows: number;
  animations: {
    [animationName: string]: SpriteSheetAnimation;
  };
}

declare interface SpriteSheetAnimation {
  directions: any;
  frames: number[];
  frameDuration: number;
  loop: boolean;
  offset: Nullable<{
    x: number;
    y: number;
  }>;
}

declare interface AnimationFrame {
  imageElement: HTMLImageElement;
  width: number;
  height: number;
  delay: number;
  offset: Nullable<{
    x: number;
    y: number;
  }>;
}

declare interface AnimationLayer {
  type: 'mount' | 'body' | 'head' | 'armor_helmet' | 'armor_shoulderguards' | 'armor_neck' | 'armor_hands' | 'armor_chest' | 'armor_feet' | 'armor_legs' | 'armor_weapon';
  spriteSheet: Nullable<SpriteSheetTemplate>;
  frames: AnimationFrame[];
  currentFrame: number;
  lastFrameTime: number;
  zIndex: number;
  visible: boolean;
}

declare interface SpriteSheetCache {
  [spriteSheetName: string]: {
    imageElement: HTMLImageElement;
    template: SpriteSheetTemplate;
    extractedFrames: {
      [frameIndex: number]: HTMLImageElement;
    };
  };
}

declare interface ServerRegistrationConfig {
  gatewayUrl: string;
  assetServerUrl: Nullable<string>;
  serverId: string;
  description: Nullable<string>;
  host: string;
  publicHost: Nullable<string>;
  port: number;
  wtPort?: number;
  wtEnabled?: boolean;
  maxConnections: number;
  heartbeatInterval: number;
  /** Cluster mode only: this node's id (the registration id, instead of serverId) and the region it serves. */
  nodeId?: string;
  regionId?: string;
}

declare interface LootTableEntry {
  itemName: string; minQuantity: number; maxQuantity: number; dropChance: number; quality?: string;
}
declare interface LootRollResult {
  index: number; itemName: string; quantity: number; quality: string; iconUrl: string;
}

/** The stats the player editor sets: what the stats table holds, before equipment. */
declare interface PlayerEditorStats {
  level: number;
  xp: number;
  max_xp: number;
  health: number;
  max_health: number;
  mana: number;
  max_mana: number;
  stat_damage: number;
  stat_healing: number;
  stat_armor: number;
  stat_critical_chance: number;
  stat_critical_damage: number;
  stat_avoidance: number;
}

declare interface PlayerEditorItem {
  name: string;
  quantity: number;
  equipped: boolean;
  quality: Nullable<string>;
  type: Nullable<string>;
  icon: Nullable<string>;
  equipment_slot: Nullable<string>;
  level_requirement: Nullable<number>;
  /** False when the item's definition has been deleted: the row can only be removed. */
  known: boolean;
}

/** One player as the server holds them; the player editor is sent a fresh one after every change. */
declare interface PlayerEditorSnapshot {
  /** The character's name. */
  username: string;
  /** Its account's id. */
  userid: number;
  /**
   * The account the character is of: its characters, and what is the account's rather than the character's (the ban,
   * the mute, the role and the permissions). The top-level isAdmin, banned and permissions are the same values.
   */
  account: {
    id: number;
    characters: Array<{ name: string; classId: number | null; level: number }>;
    banned: boolean;
    mutes: Nullable<{ muted_by: string; reason: Nullable<string>; created_at: number; expires_at: Nullable<number> }>;
    role: number;
    permissions: string[];
  };
  online: boolean;
  /** The connection id while online: what the other admin commands take as an id. */
  sessionId: Nullable<string>;
  isAdmin: boolean;
  isGuest: boolean;
  banned: boolean;
  /** 0 alive, 1 a corpse awaiting release, 2 a ghost. */
  dead: number;
  location: { map: string; x: number; y: number; direction: string };
  stats: PlayerEditorStats;
  /** Totals with equipment and effects applied, known only while the player is online. */
  totals: Nullable<Record<string, number>>;
  currency: Currency;
  inventory: PlayerEditorItem[];
  inventorySlots: number;
  equipment: Record<string, Nullable<string>>;
  bags: Record<string, Nullable<string>>;
  collectables: Array<{ type: string; item: string; icon: Nullable<string>; known: boolean }>;
  spells: string[];
  friends: string[];
  /** `rank` is the name of the player's rank in the guild. */
  guild: Nullable<{ id: number; name: string; leader: string; members: string[]; rank: string }>;
  party: Nullable<{ id: number; leader: string; members: string[] }>;
  quests: {
    active: Array<{
      id: number;
      name: string;
      state: QuestState;
      objectives: Array<{ id: number; label: string; count: number; required: number }>;
    }>;
    completed: Array<{ id: number; name: string }>;
  };
  permissions: string[];
}

/** What the player editor offers in its pickers, and the limits it validates against. */
declare interface PlayerEditorOptions {
  /** The admin using the editor: their own permissions and admin status are not theirs to change. */
  editor: string;
  slots: string[];
  directions: string[];
  collectableTypes: string[];
  /** Map sizes are in pixels, the unit positions are stored in. */
  maps: Array<{ name: string; width: number; height: number }>;
  mounts: Array<{ name: string; icon: Nullable<string> }>;
  /** `of` is the first rank of the spell (itself when it has no ranks), `rank` counts from 1. */
  spells: Array<{ name: string; icon: Nullable<string>; rank: number; of: string }>;
  quests: Array<{ id: number; name: string; level: number }>;
  guilds: Array<{ id: number; name: string; leader: string; members: number }>;
  permissionTypes: string[];
  limits: { level: number; value: number; currency: Currency };
}

/** One online player as the control panel lists them. */
declare interface ControlPanelPlayer {
  /** The connection id: what the admin commands take as an id. */
  id: string;
  username: string;
  level: number;
  map: string;
  isAdmin: boolean;
  isStealth: boolean;
  isGuest: boolean;
  /** 0 alive, 1 a corpse awaiting release, 2 a ghost. */
  dead: number;
  /** Seconds since they logged in, or null where that is not known. */
  onlineFor: Nullable<number>;
  /** The node that holds them. Only in a cluster. */
  node?: string;
  /** Their account. Only in what a node tells the others. */
  userid?: number;
}

/** One node of a cluster as the control panel lists it. */
declare interface ControlPanelNode {
  id: string;
  /** Players on it. */
  online: number;
  /** Seconds since its process started, or null where that is not known. */
  uptime: Nullable<number>;
  memoryMb: Nullable<number>;
  eventLoopLagMs: Nullable<number>;
  /** Creatures awake on it. */
  awake: Nullable<number>;
  /** False when it did not answer in time: the figures are those of its last load report. */
  answered: boolean;
}

/**
 * One reading of the control panel's history: seconds since the epoch, players
 * online, server lag in ms, memory in MB, creatures awake, event loop
 * delay in ms, its longest delay in ms. A figure that
 * was not known is null.
 */
declare type ControlPanelReading = Array<Nullable<number>>;

/** One thing an admin did through the control panel. */
declare interface ControlPanelActivity {
  /** Counts up from 1: the panel asks for what came after the last one it holds. */
  seq: number;
  /** When, in milliseconds since the epoch. */
  at: number;
  /** The admin, as stored. */
  by: string;
  action: string;
  /** The player it was done to, as stored. */
  target: Nullable<string>;
  /** The values that went with it: the item, the map, the message. */
  details: Record<string, string | number | boolean>;
  /** What the command answered. */
  said: string;
}

/** What the control panel's Server insights card shows. In a cluster: the event loop furthest behind, and every node's problems. */
declare interface ControlPanelInsights {
  /** How late the event loop ran on average, and the longest it was held up at once, both in ms, since the last reading. */
  loop: { delayMs: Nullable<number>; stallMs: Nullable<number> };
  /** How many the server logged since it started. */
  errors: number;
  warnings: number;
  /** The latest of each kind, repeats counted together. Times are in milliseconds since the epoch. */
  problems: Array<{ level: "error" | "warn"; message: string; count: number; first: number; last: number; node?: string }>;
}

/** What the control panel shows. It is rebuilt from memory every time the panel asks. */
declare interface ControlPanelData {
  /** The admin looking at the panel. */
  viewer: { id: string; username: string; map: string; isNoclip: boolean; isStealth: boolean };
  /** Everyone online the viewer may see. */
  players: ControlPanelPlayer[];
  status: {
    /** Seconds since the server process started. */
    uptime: number;
    online: number;
    /** The most players online at once since the server started, and when (ms since the epoch). */
    peak: { online: number; at: number };
    memoryMb: number;
    eventLoopLagMs: Nullable<number>;
    restartScheduled: boolean;
    whitelist: { enabled: boolean; size: number };
    /** What the /creature-stats route reports. */
    creatures: Nullable<Record<string, unknown>>;
    /** Each node of a cluster. The figures above are then the cluster's: added up, the worst lag, the oldest node's uptime. */
    nodes?: ControlPanelNode[];
  };
  /** The viewer's map with its weather, and every world. `showing` is the weather a "random" world has settled on. */
  world: {
    map: string; weather: string; showing: string;
    /** The readings of the weather the viewer's map has now. Null under a clear sky, or when there is nothing to read. */
    conditions: WeatherConditions | null;
    worlds: Array<{ name: string; weather: string; showing: string; conditions: WeatherConditions | null; players: number }>;
  };
  /** For a viewer who handles reports: how many are open. */
  reports?: { open: number };
  /** Sent when asked in full: which controls the viewer's permissions allow, by action. */
  can?: Record<string, boolean>;
  /** Sent when asked in full: what the map and weather controls pick from. */
  options?: { maps: string[]; weathers: string[] };
  /** Sent when asked in full: how many accounts there are, guests aside, and how many are banned. Null if that could not be read. */
  accounts?: Nullable<{ registered: number; banned: number }>;
  /**
   * The readings the charts are drawn from: every 15 seconds for the last hour,
   * every minute for the last 24. All of them when asked in full; on a refresh,
   * the ones newer than the panel says it holds.
   */
  history?: { recent: ControlPanelReading[]; day: ControlPanelReading[] };
  /** What admins did through the panel, oldest first: sent as the history is. */
  activity?: ControlPanelActivity[];
  /**
   * Player subscriptions, on every load and after every action. `enabled`: the locks bite (the Gateway has
   * its Stripe settings); `locks`: the ids ticked, in `options` order; `options`: every id with its label.
   */
  subscription: { enabled: boolean; locks: string[]; options: Array<{ id: string; label: string }> };
  /** The server's errors and how busy it is, on every load and refresh. */
  insights: ControlPanelInsights;
}

/** A list the control panel asked for. */
declare type ControlPanelResults =
  | { kind: "players"; query: string; players: Array<{ username: string; userid: number; online: boolean }>; truncated: number }
  | { kind: "items"; query: string; items: Array<Pick<Item, "name" | "quality" | "type" | "icon" | "equipment_slot" | "level_requirement">>; truncated: number }
  | { kind: "permissions"; target: string; held: string[]; types: string[]; isAdmin: boolean }
  | { kind: "moderation"; target: string; mute: Nullable<import("./src/systems/mutes").Mute>; openReports: number }
  | { kind: "reports"; open: import("./src/systems/reports").Report[]; resolved: import("./src/systems/reports").Report[] }
  | { kind: "trades"; target: string; trades: import("./src/systems/tradelog").TradeRecord[] }
  /** Null when there is no such account or subscriptions are not set up on the database. */
  | { kind: "subscription"; target: string; subscription: Nullable<import("./src/systems/subscriptions").AccountSubscription> }
  | { kind: "stripe"; settings: import("./src/systems/subscriptions").StripeSettingsView }
  | { kind: "auction_list"; text: string; seller: string; state: string; page: number; pages: number; rows: import("./src/systems/auctions").AuctionRow[] }
  | { kind: "lootTables"; tables: Array<{ id: number; name: string; items: Array<{ id: number; item_name: string; min_quantity: number; max_quantity: number; drop_chance: number; quality: string }> }> };

/** The answer to one control panel request. */
declare interface ControlPanelResult {
  ok: boolean;
  /** Why it was refused. */
  errors: string[];
  /** What the command said when it ran. */
  replies: string[];
  action: string;
  /** The id the panel gave the request, to match the answer to it. */
  requestId: Nullable<string>;
  /** The player may not use the panel at all. */
  denied?: boolean;
  /** The same request had already arrived: it was not run a second time. */
  duplicate?: boolean;
  /** How things stand after an action. */
  data?: ControlPanelData;
}

declare interface PluginHandlerFn {
  (wt: any, currentPlayer: any, data: any, sendPacketFn: (wt: any, packets: any[]) => void): Promise<void>;
}

declare interface EngineAPI {
  addPacketTypes(types: string[]): void;
  addPacketBuilders(builders: Record<string, (...args: any[]) => any[]>): void;
  registerHandlers(handlers: Record<string, PluginHandlerFn>): void;
  onWarpCollision(interceptor: (warp: any, wt: any, player: any, sendPacket: any) => Promise<boolean>): void;
  onPacket(interceptor: (type: string, data: any, wt: any, player: any) => boolean): void;
  addHttpRoute(method: string, route: string, handler: (req: Request) => Promise<Response>): void;
  /** False when the move was refused (in cluster mode, the player is being handed off to another node). */
  teleportPlayer(playerObj: any, mapName: string, x: number, y: number): Promise<boolean>;
  /**
   * Plays a saved cutscene (made in /cutsceneeditor) to a player. False when it did not begin: there is no such scene,
   * the player is dead, in a scene already, changing server node, or not on the scene's map.
   */
  playCutscene(playerObj: any, name: string): Promise<boolean>;
  registerSpell(spell: SpellData): Promise<void>;
}

declare interface GamePlugin {
  register: (engine: EngineAPI, manifest: PluginManifest) => void | Promise<void>;
  unregister?: (manifest: PluginManifest) => void | Promise<void>;
}

declare interface PluginManifest {
    name: string;
    version: string;
    description?: string;
    entry: string;
    requires?: {
        engine?: string;
    };
    provides: string[];
    spells?: SpellData[];
}

declare interface LoadedPlugin {
    manifest: PluginManifest;
    module: GamePlugin;
    dirPath: string;
}
