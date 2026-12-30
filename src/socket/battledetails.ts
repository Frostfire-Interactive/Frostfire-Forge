import { getWorldMap } from "../modules/worldmaps";
import { byMap } from "../modules/lookup";
import assetCache from "../services/assetCache";
import { objectivesOf, type Objective } from "../systems/battlegrounds/objectives";
import type { Battleground } from "../systems/battlegrounds/types";
import creatures from "../systems/creatures";

/** What a battleground is about, as players are shown it in its window and when they come in. */
export interface BattleDetails {
  id: number; name: string; description: string; teamSize: number; reinforcements: number;
  sides: Array<{ name: string; color: string }>;
  /** Its map and how large that is (px of the world); null when it is not known. */
  map: { name: string; width: number; height: number } | null;
  objectives: Array<Objective<ReturnType<typeof creatures.headOf>>>;
}

/** A map and how large it is (px of the world); null when it is not known. */
export async function mapOf(name: string): Promise<BattleDetails["map"]> {
  const data: any = getWorldMap(name)?.map.data ?? byMap((await assetCache.get("maps")) as any[] | null, name)?.data;
  const width = Number(data?.width) * Number(data?.tilewidth), height = Number(data?.height) * Number(data?.tileheight);
  return width > 0 && height > 0 ? { name, width, height } : null;
}

export async function detailsOf(def: Battleground): Promise<BattleDetails> {
  return {
    id: def.id, name: def.name, description: def.description, teamSize: def.rules.teamSize, reinforcements: def.rules.reinforcements,
    sides: def.sides.map(({ name, color }) => ({ name, color })), map: await mapOf(def.map), objectives: objectivesOf(def, creatures.headOf),
  };
}
