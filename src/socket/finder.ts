import { randomUUID } from "node:crypto";
import { askPlayer, deliverToPlayer, registerPlayerAction, runOnPlayer, whetherOnline } from "../cluster/deliver";
import log from "../modules/logger";
import { getPlayerSpriteSheetData } from "../modules/spriteSheetManager";
import playerCache from "../services/playermanager";
import creatures from "../systems/creatures";
import { copyBook } from "../systems/dungeons/copybook";
import { dungeonDefs } from "../systems/dungeons/definitions";
import { Events, listener } from "../systems/events";
import { createFinder, finderKeep } from "../systems/finder";
import type { Who } from "../systems/finder/board";
import { freePlaces, makeParty, partyById } from "../systems/finder/group";
import { setting } from "../systems/gamesettings/store";
import parties from "../systems/parties";
import { roleOfCharacter } from "../systems/subclasschoice";
import { mapOf } from "./battledetails";
import { enterWithGroup } from "./dungeons";
import { announceJoin } from "./handlers/social";
import { wayInto } from "./mapways";
import { packetManager } from "./packet_manager";
import { sendPacket, titleOfMap } from "./receiver";

/** The group finder in the running game: it reads parties, characters and dungeons here, and tells players how things stand. */

/** How long another node has to say what level a player is (ms). */
const LEVEL_WAIT_MS = 1500;
registerPlayerAction("finder-level", (p: any): number => Number(p?.stats?.level) || 1);
registerPlayerAction("finder-who", async (p: any): Promise<Pick<Who, "level" | "head">> => {
  const sheet = await getPlayerSpriteSheetData("idle_down", p?.equipment || null);
  return { level: Number(p?.stats?.level) || 1, head: sheet.headSprite && { type: "animated", head: sheet.headSprite, helmet: sheet.armorHelmetSprite, body: null } };
});
registerPlayerAction("finder-enter", (p: any, { dungeonId }) => enterWithGroup(p, Number(dungeonId)));

export const finder = createFinder({
  now: Date.now,
  newId: randomUUID,
  rules: () => ({
    open: setting("finderOpen") === 1,
    slots: { tank: setting("finderTanks"), healer: setting("finderHealers"), damage: setting("finderDamage") },
    raid: { tank: setting("finderRaidTanks"), healer: setting("finderRaidHealers") },
    readyMs: setting("finderReadySeconds") * 1000, awayMs: setting("finderAwaySeconds") * 1000, levelsAbove: setting("finderLevelsBelow"),
  }),
  dungeons: () => dungeonDefs.all(),
  look: async (name) => {
    const bosses = creatures.bossDetails(name), last = bosses.at(-1), map = await mapOf(name);
    return { bosses: bosses.map(({ x: _x, y: _y, ...boss }) => boss), picture: map && { map, x: last?.x ?? map.width / 2, y: last?.y ?? map.height / 2 } };
  },
  levels: (map) => creatures.levelsOn(map),
  entrance: async (def) => {
    const way = await wayInto(def.map);
    return way && { ...way, place: titleOfMap(way.map) };
  },
  level: async (name) => {
    const answer = await askPlayer<number>(name, "finder-level", null, LEVEL_WAIT_MS);
    return answer.status === "answered" ? answer.value : null;
  },
  role: async (name) => (await roleOfCharacter(name))?.role ?? null,
  who: async (name) => {
    const answer = await askPlayer<Pick<Who, "level" | "head">>(name, "finder-who", null, LEVEL_WAIT_MS), calling = await roleOfCharacter(name);
    return answer.status === "answered" ? { ...answer.value, className: calling?.className ?? "", spec: calling?.subclass ?? null } : null;
  },
  party: async (name) => {
    const id = await parties.getPartyId(name);
    return id === null ? null : partyById(id);
  },
  partyById,
  online: whetherOnline,
  tell: (name, status) => deliverToPlayer(name, packetManager.finderStatus(status)),
  say: (name, message) => deliverToPlayer(name, packetManager.notify({ message })),
  makeParty: (entries) => makeParty(entries, {
    online: whetherOnline,
    // Everyone is shown the party as for any join.
    joined: async (name, partyId, members) => {
      await announceJoin(name, null, partyId, members);
      listener.emit(Events.PARTY_CHANGED, { type: "join", username: name, members } as any);
    },
  }),
  copies: (dungeonId) => copyBook().list(dungeonId),
  freePlaces,
  enter: (name, dungeonId) => runOnPlayer(name, "finder-enter", { dungeonId }),
  keep: finderKeep,
});

/** The difficulty and size a player's group was made for at a dungeon's door. */
export async function madeFor(p: any, dungeonId: number): ReturnType<typeof finder.madeFor> {
  return finder.madeFor(p.party_id ?? await parties.getPartyId(p.username), dungeonId);
}

/** Shows a player who has just come into the game where they stand. */
export async function sendFinderStatus(username: string): Promise<void> {
  await deliverToPlayer(username, packetManager.finderStatus(await finder.statusOf(username)));
}

/** Who on this node has the window open: they are shown the list as it changes. */
const watching = new Set<string>();
let shownList = "";

async function sendBoard(username: string): Promise<void> {
  const p = playerCache.getByUsername(username) as any;
  if (p?.wt) sendPacket(p.wt, packetManager.finderBoard(await finder.board.view(username)));
  else watching.delete(username);
}
/** Shows the list to everyone here who looks at it, when it is another than before. */
async function showBoard(): Promise<void> {
  if (!watching.size) return;
  const list = JSON.stringify((await finderKeep.read()).listings);
  if (list === shownList) return;
  shownList = list;
  for (const name of [...watching]) await sendBoard(name);
}
/** A player opened or closed the window. */
export async function watchBoard(username: string, on: boolean): Promise<void> {
  if (!on) return void watching.delete(username);
  watching.add(username);
  await sendBoard(username);
}
/** The player did something to the list: they and the others see it at once. */
export async function boardChanged(username: string): Promise<void> {
  await showBoard();
  await sendBoard(username);
}

/** Starts the finder's part of the server's tick, and its watch on the parties. */
export function startFinder(): void {
  let running = false;
  listener.on(Events.SERVER_TICK, async () => {
    if (running) return;
    running = true;
    try {
      await finder.tick();
      // (what was listed on another node is seen here a tick later)
      await showBoard();
    } catch (error) {
      log.error(`The group finder's tick failed: ${error}`);
    } finally {
      running = false;
    }
  });
  listener.on(Events.PARTY_CHANGED, (event: any) => {
    const names = [...new Set([event?.username, event?.kickedUsername, ...(event?.members ?? [])].filter((name): name is string => typeof name === "string" && !!name))];
    finder.partyChanged(names).catch((error) => log.error(`The group finder could not follow a party's change: ${error}`));
  });
}
