import { askPlayer, registerPlayerAction } from "../cluster/deliver";
import { getWorldMap } from "../modules/worldmaps";
import { hasName } from "../modules/names";
import { templateOf } from "../systems/dungeons/copykey";
import { dungeonDefs } from "../systems/dungeons/definitions";
import { setting } from "../systems/gamesettings/store";
import { partySpots, waysIn, type WayIn } from "../systems/mapways";
import { packetManager } from "./packet_manager";
import { inParty } from "./partystate";
import { isInteriorMap, mapPropertiesCache, sendPacket, shownName } from "./receiver";

/** How long the ways in are kept before they are read again (an admin may have moved a portal or a warp). */
const WAYS_KEPT_MS = 5000;
let kept: { at: number; ways: Promise<Map<string, WayIn>> } | null = null;

const outdoors = (map: string) => !!getWorldMap(map);

async function readWays(): Promise<Map<string, WayIn>> {
  const dungeons = new Map((await dungeonDefs.all()).map((def) => [def.id, def.map]));
  return waysIn(mapPropertiesCache as any[], outdoors, (id) => dungeons.get(id) ?? null);
}

function wayList(): Promise<Map<string, WayIn>> {
  const now = Date.now();
  if (!kept || now - kept.at >= WAYS_KEPT_MS) {
    const ways = readWays();
    const made = (kept = { at: now, ways });
    ways.catch(() => { if (kept === made) kept = null; });
  }
  return kept.ways;
}

/** The way into a map from the world it is in, a building's rooms too; null for a world, and for a map nothing leads to. */
export async function wayInto(map: unknown): Promise<WayIn | null> {
  return (await wayList()).get(templateOf(String(map ?? "").replaceAll(".json", ""))) ?? null;
}

/** The world a dungeon is in and the way into it, for its world map; null for a world, a building, and a map nothing leads to. */
export async function parentOf(map: unknown): Promise<WayIn | null> {
  const name = templateOf(String(map ?? ""));
  if (!name || outdoors(name) || isInteriorMap(name)) return null;
  return (await wayList()).get(name) ?? null;
}

/** How long another node has to say where a party member is (ms): one that does not is left out until the next time. */
const PLACE_WAIT_MS = 900;

interface Place { username: string; map: string; x: number; y: number }

// Runs where the member is: only their own party is told.
registerPlayerAction("party-place", (member: any, args: any): Place | null => {
  const at = member?.location?.position;
  if (!at || !hasName(member.party, args?.by)) return null;
  return { username: member.username, map: String(member.location.map ?? ""), x: Number(at.x), y: Number(at.y) };
});

/** Tells a player where the members of their party are, for the world map, and how soon to ask again. */
export async function sendPartyPlaces(p: any): Promise<void> {
  const every = setting("partyMapSeconds") * 1000;
  const names = every > 0 ? ((p.party ?? []) as string[]).filter((name) => String(name).toLowerCase() !== String(p.username).toLowerCase()) : [];
  const ways = names.length ? await wayList() : null;
  const answers = await Promise.all(names.map((name) => askPlayer<Place | null>(name, "party-place", { by: p.username }, PLACE_WAIT_MS)));
  const members = answers.flatMap((answer) => {
    const place = answer.status === "answered" ? answer.value : null;
    // (the party may have changed while the answers came in)
    if (!place || !inParty(p, place.username) || !Number.isFinite(place.x) || !Number.isFinite(place.y)) return [];
    return [{ name: shownName(place.username), spots: partySpots({ map: String(p.location?.map ?? "") }, place, (map) => ways!.get(map) ?? null) }];
  });
  sendPacket(p.wt, packetManager.partyPlaces({ members, every }));
}
