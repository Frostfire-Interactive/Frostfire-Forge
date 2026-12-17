import assetCache from '../services/assetCache';

const assetServerUrl = process.env.ASSET_SERVER_URL || 'http://localhost:8000';

/** Each item's sheet by its lowercased name, worked out once per item list held. */
const sheetsByList = new WeakMap<object, Map<string, string>>();

const SHEETS_TTL_MS = 5000;
let held: { sheets: Map<string, string>; at: number } | null = null;
let loading: Promise<Map<string, string>> | null = null;
let version = 0;

// Registered with whichever cache is current when the sheets are asked for (one listener, once per cache).
let listeningTo: object | null = null;
function listen(): void {
  if (listeningTo === assetCache) return;
  listeningTo = assetCache;
  assetCache.onChange?.('items', () => {
    version++;
    held = null;
    loading = null;
  });
}

/** The sheets in memory, or null when they are to be read (the sprite packets of a spawn flush ask for this on every miss). */
function heldSheets(): Map<string, string> | null {
  listen();
  return held && Date.now() - held.at < SHEETS_TTL_MS ? held.sheets : null;
}

function equipmentSheets(): Promise<Map<string, string>> {
  if (loading) return loading;
  const seen = version;
  // Started on a microtask, so `mine` is set before the read runs (and fails, say) and clears itself below.
  const mine: Promise<Map<string, string>> = Promise.resolve().then(async () => {
    try {
      const items = ((await assetCache.get('items')) || []) as Item[];
      let sheets = sheetsByList.get(items);
      if (!sheets) {
        sheets = new Map();
        for (const item of items) {
          if (item?.name && item.sprite_sheet) sheets.set(item.name.toLowerCase(), item.sprite_sheet);
        }
        sheetsByList.set(items, sheets);
      }
      // Not kept if the items were written while they were read: that read may be the old list.
      if (seen === version) held = { sheets, at: Date.now() };
      return sheets;
    } finally {
      if (loading === mine) loading = null;
    }
  });
  loading = mine;
  return mine;
}

export function equipmentSheetsToken(): object | null {
  return heldSheets();
}

export interface SpriteUrl {
  name: string;
  templateUrl: string | null;
  imageUrl: string | null;
}

export async function getPlayerSpriteSheetData(
  animationName: string,
  equipment?: Equipment | null
): Promise<{
  bodySprite: SpriteUrl | null;
  headSprite: SpriteUrl | null;
  armorHelmetSprite: SpriteUrl | null;
  armorShoulderguardsSprite: SpriteUrl | null;
  armorNeckSprite: SpriteUrl | null;
  armorHandsSprite: SpriteUrl | null;
  armorChestSprite: SpriteUrl | null;
  armorFeetSprite: SpriteUrl | null;
  armorLegsSprite: SpriteUrl | null;
  armorWeaponSprite: SpriteUrl | null;
  armorOffHandWeaponSprite: SpriteUrl | null;
  armorBeltSprite: SpriteUrl | null;
  armorCapeSprite: SpriteUrl | null;
  armorWristguardsSprite: SpriteUrl | null;
  animationState: string;
}> {

  const animationState = parseAnimationState(animationName);

  // Helper function to generate sprite URLs with animation templates
  function generateSpriteUrlWithTemplate(name: string): SpriteUrl {
    return {
      name,
      templateUrl: `${assetServerUrl}/sprite-sheet-template?name=${encodeURIComponent(name)}`,
      imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(name)}`
    };
  }

  const sheets = equipment ? (heldSheets() ?? await equipmentSheets()) : null;

  function generateEquipmentSpriteUrl(item: string): SpriteUrl {
    const name = sheets?.get(item.toLowerCase()) ?? item.toLowerCase();
    return {
      name,
      templateUrl: `${assetServerUrl}/sprite-sheet-template?name=${encodeURIComponent(name)}`,
      imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(name)}`
    };
  }

  const bodySprite = generateSpriteUrlWithTemplate('player_body_base');

  const headSprite = generateSpriteUrlWithTemplate('player_head_base');

  let armorHelmetSprite: SpriteUrl | null = null;
  if (equipment?.helmet && equipment.helmet !== 'null') {
    armorHelmetSprite = generateEquipmentSpriteUrl(equipment.helmet);
  }

  let armorShoulderguardsSprite: SpriteUrl | null = null;
  if (equipment?.shoulderguards && equipment.shoulderguards !== 'null') {
    armorShoulderguardsSprite = generateEquipmentSpriteUrl(equipment.shoulderguards);
  }

  let armorNeckSprite: SpriteUrl | null = null;
  if (equipment?.necklace && equipment.necklace !== 'null') {
    armorNeckSprite = generateEquipmentSpriteUrl(equipment.necklace);
  }

  let armorHandsSprite: SpriteUrl | null = null;
  if (equipment?.gloves && equipment.gloves !== 'null') {
    armorHandsSprite = generateEquipmentSpriteUrl(equipment.gloves);
  }

  let armorChestSprite: SpriteUrl | null = null;
  if (equipment?.chestplate && equipment.chestplate !== 'null') {
    armorChestSprite = generateEquipmentSpriteUrl(equipment.chestplate);
  }

  let armorFeetSprite: SpriteUrl | null = null;
  if (equipment?.boots && equipment.boots !== 'null') {
    armorFeetSprite = generateEquipmentSpriteUrl(equipment.boots);
  }

  let armorLegsSprite: SpriteUrl | null = null;
  if (equipment?.pants && equipment.pants !== 'null') {
    armorLegsSprite = generateEquipmentSpriteUrl(equipment.pants);
  }

  let armorWeaponSprite: SpriteUrl | null = null;
  if (equipment?.weapon && equipment.weapon !== 'null') {
    armorWeaponSprite = generateEquipmentSpriteUrl(equipment.weapon);
  }

  let armorOffHandWeaponSprite: SpriteUrl | null = null;
  if (equipment?.off_hand_weapon && equipment.off_hand_weapon !== 'null') {
    armorOffHandWeaponSprite = generateEquipmentSpriteUrl(equipment.off_hand_weapon);
  }

  let armorBeltSprite: SpriteUrl | null = null;
  if (equipment?.belt && equipment.belt !== 'null') {
    armorBeltSprite = generateEquipmentSpriteUrl(equipment.belt);
  }

  let armorCapeSprite: SpriteUrl | null = null;
  if (equipment?.cape && equipment.cape !== 'null') {
    armorCapeSprite = generateEquipmentSpriteUrl(equipment.cape);
  }

  let armorWristguardsSprite: SpriteUrl | null = null;
  if (equipment?.wristguards && equipment.wristguards !== 'null') {
    armorWristguardsSprite = generateEquipmentSpriteUrl(equipment.wristguards);
  }

  return {
    bodySprite,
    headSprite,
    armorHelmetSprite,
    armorShoulderguardsSprite,
    armorNeckSprite,
    armorHandsSprite,
    armorChestSprite,
    armorFeetSprite,
    armorLegsSprite,
    armorWeaponSprite,
    armorOffHandWeaponSprite,
    armorBeltSprite,
    armorCapeSprite,
    armorWristguardsSprite,
    animationState
  };
}

function parseAnimationState(animationName: string): string {
  const lower = animationName.toLowerCase();

  let cleaned = lower.replace(/\.png$/, '');

  cleaned = cleaned.replace(/^player_/, '');

  cleaned = cleaned.replace(/^mount_[a-z]+_/, '');

  return cleaned;
}

export interface Equipment {
  body?: string;
  head?: string;
  helmet?: string;
  shoulderguards?: string;
  necklace?: string;
  gloves?: string;
  chestplate?: string;
  boots?: string;
  pants?: string;
  weapon?: string;
  off_hand_weapon?: string;
  belt?: string;
  cape?: string;
  wristguards?: string;
}

// Generate icon URLs for items, spells, and other assets
export function getIconUrl(iconName: string | null): string | null {
  if (!iconName) return null;
  return `${assetServerUrl}/icon?name=${encodeURIComponent(iconName.replace(/\.(png|jpg|jpeg|gif)$/i, ''))}`;
}

export function getSpriteUrl(spriteName: string | null): string | null {
  if (!spriteName) return null;
  return `${assetServerUrl}/sprite?name=${encodeURIComponent(spriteName.replace(/\.(png|jpg|jpeg|gif)$/i, ''))}`;
}

// Generate mount sprite URLs
export function getMountSpriteUrl(mountType: string | null): SpriteUrl | null {
  if (!mountType) return null;

  // Mount sprites use shared template (player_mount_base) but mount-specific images
  const mountImageName = `mount_${mountType.toLowerCase()}`;

  return {
    name: mountImageName,
    templateUrl: `${assetServerUrl}/sprite-sheet-template?name=${encodeURIComponent('player_mount_base')}`,
    imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(mountImageName)}`
  };
}

export interface NpcSpriteLayers {
  body: SpriteUrl | null;
  head: SpriteUrl | null;
  helmet: SpriteUrl | null;
  shoulderguards: SpriteUrl | null;
  neck: SpriteUrl | null;
  hands: SpriteUrl | null;
  chest: SpriteUrl | null;
  feet: SpriteUrl | null;
  legs: SpriteUrl | null;
  weapon: SpriteUrl | null;
  offHandWeapon: SpriteUrl | null;
  belt: SpriteUrl | null;
  cape: SpriteUrl | null;
  wristguards: SpriteUrl | null;
}

export function getNpcSpriteLayers(npc: {
  sprite_type: string;
  sprite_body?: string | null;
  sprite_head?: string | null;
  sprite_helmet?: string | null;
  sprite_shoulderguards?: string | null;
  sprite_neck?: string | null;
  sprite_hands?: string | null;
  sprite_chest?: string | null;
  sprite_feet?: string | null;
  sprite_legs?: string | null;
  sprite_weapon?: string | null;
  sprite_off_hand_weapon?: string | null;
  sprite_belt?: string | null;
  sprite_cape?: string | null;
  sprite_wristguards?: string | null;
}): NpcSpriteLayers | null {
  const spriteType = npc.sprite_type || 'animated';
  if (spriteType === 'static') {
    // Static: body is a plain icon, no template needed
    return {
      body: npc.sprite_body ? { name: npc.sprite_body, templateUrl: null, imageUrl: `${assetServerUrl}/icon?name=${encodeURIComponent(npc.sprite_body)}` } : null,
      head: null, helmet: null, shoulderguards: null, neck: null,
      hands: null, chest: null, feet: null, legs: null, weapon: null, offHandWeapon: null, belt: null, cape: null, wristguards: null,
    };
  }

  const bodyUrl = (name: string): SpriteUrl => ({
    name,
    templateUrl: `${assetServerUrl}/sprite-sheet-template?name=npc_body_base`,
    imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(name)}`,
  });
  const headUrl = (name: string): SpriteUrl => ({
    name,
    templateUrl: `${assetServerUrl}/sprite-sheet-template?name=npc_head_base`,
    imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(name)}`,
  });
  const equipUrl = (name: string): SpriteUrl => ({
    name,
    templateUrl: `${assetServerUrl}/sprite-sheet-template?name=${encodeURIComponent(name)}`,
    imageUrl: `${assetServerUrl}/sprite-sheet-image?name=${encodeURIComponent(name)}`,
  });

  return {
    body: npc.sprite_body ? bodyUrl(npc.sprite_body) : null,
    head: npc.sprite_head ? headUrl(npc.sprite_head) : null,
    helmet: npc.sprite_helmet ? equipUrl(npc.sprite_helmet) : null,
    shoulderguards: npc.sprite_shoulderguards ? equipUrl(npc.sprite_shoulderguards) : null,
    neck: npc.sprite_neck ? equipUrl(npc.sprite_neck) : null,
    hands: npc.sprite_hands ? equipUrl(npc.sprite_hands) : null,
    chest: npc.sprite_chest ? equipUrl(npc.sprite_chest) : null,
    feet: npc.sprite_feet ? equipUrl(npc.sprite_feet) : null,
    legs: npc.sprite_legs ? equipUrl(npc.sprite_legs) : null,
    weapon: npc.sprite_weapon ? equipUrl(npc.sprite_weapon) : null,
    offHandWeapon: npc.sprite_off_hand_weapon ? equipUrl(npc.sprite_off_hand_weapon) : null,
    belt: npc.sprite_belt ? equipUrl(npc.sprite_belt) : null,
    cape: npc.sprite_cape ? equipUrl(npc.sprite_cape) : null,
    wristguards: npc.sprite_wristguards ? equipUrl(npc.sprite_wristguards) : null,
  };
}

export async function isSpriteSheetSystemAvailable(): Promise<boolean> {
  return true;
}
