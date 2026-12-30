import creatures from "../systems/creatures";
import { dungeonDefs } from "../systems/dungeons/definitions";
import { deliverToPlayer } from "../cluster/deliver";
import { detailsOf, mapOf, type BattleDetails } from "./battledetails";
import { playable } from "./battlegrounds";
import { packetManager } from "./packet_manager";

/** What the windows of the battlegrounds and the group finder have pictures of. The client is told at login, so it has them before a window is opened. */

export interface MapSpot { map: NonNullable<BattleDetails["map"]>; x: number; y: number }
export interface WindowPictures {
  grounds: Array<{ map: BattleDetails["map"]; objectives: Array<Pick<BattleDetails["objectives"][number], "x" | "y" | "head">> }>;
  dungeons: MapSpot[];
}

/** Where a dungeon's picture is taken: at its last boss, or in the middle of its map. */
export async function dungeonSpot(name: string): Promise<MapSpot | null> {
  const last = creatures.bossDetails(name).at(-1), map = await mapOf(name);
  return map && { map, x: last?.x ?? map.width / 2, y: last?.y ?? map.height / 2 };
}

async function look(): Promise<WindowPictures> {
  const [grounds, dungeons] = await Promise.all([
    playable().then((defs) => Promise.all(defs.map(detailsOf))),
    dungeonDefs.all().then((defs) => Promise.all(defs.filter((def) => def.enabled).map((def) => dungeonSpot(def.map)))),
  ]);
  return {
    grounds: grounds.map(({ map, objectives }) => ({ map, objectives: objectives.map(({ x, y, head }) => ({ x, y, head })) })),
    dungeons: dungeons.filter((one) => one !== null),
  };
}

/** The same for everyone, so it is not gathered anew for each of many who log in together (ms). */
const KEPT_MS = 60_000;
let kept: { at: number; pictures: Promise<WindowPictures> } | null = null;

export async function sendWindowPictures(username: string): Promise<void> {
  if (!kept || Date.now() - kept.at > KEPT_MS) {
    const now = { at: Date.now(), pictures: look() };
    kept = now;
    now.pictures.catch(() => { if (kept === now) kept = null; });
  }
  await deliverToPlayer(username, packetManager.windowPictures(await kept.pictures));
}
