import { askPlayer, deliverToPlayer, registerPlayerAction } from "../cluster/deliver";
import { sameName } from "../modules/names";
import { changedChoice, choiceNotice, choiceOf, keepChoice, modeWithin, optionsIn, sizeWithin, type ChoiceOptions, type DungeonChoice } from "../systems/dungeons/choice";
import { copyBook } from "../systems/dungeons/copybook";
import { bareName, isCopyKey } from "../systems/dungeons/copykey";
import { dungeonDefs } from "../systems/dungeons/definitions";
import parties from "../systems/parties";
import { packetManager } from "./packet_manager";

/** The difficulty and raid size that a player, or the leader of their party, sets in the menu of their own portrait. */

export interface DungeonSettings { dungeon: string; raid: string; size: number | null; options: ChoiceOptions; mayChange: boolean }

/** How long another node has to say whether a player is in a dungeon (ms). */
const INSIDE_WAIT_MS = 1500;
registerPlayerAction("dungeon-inside", async (p: any): Promise<boolean> => {
  const map = String(p?.location?.map ?? "");
  // (a battle is fought on a copy too)
  return isCopyKey(map) && !(await copyBook().get(bareName(map)))?.battle;
});

async function partyOf(username: string): Promise<{ leads: boolean; members: string[] }> {
  const id = await parties.getPartyId(username);
  if (id === null) return { leads: true, members: [username] };
  return { leads: sameName((await parties.getPartyLeader(id)) ?? "", username), members: await parties.getPartyMembers(id) };
}

export async function sendDungeonSettings(username: string): Promise<void> {
  const [choice, party, defs] = await Promise.all([choiceOf(username), partyOf(username), dungeonDefs.all()]), options = optionsIn(defs);
  await deliverToPlayer(username, packetManager.dungeonSettings({
    dungeon: modeWithin(options.dungeon.map(({ mode }) => mode), choice.dungeon), raid: modeWithin(options.raid.map(({ mode }) => mode), choice.raid),
    size: options.sizes.length ? sizeWithin(options.sizes, choice.size) : null, options, mayChange: party.leads,
  }));
}

async function set(username: string, members: string[], before: DungeonChoice, now: DungeonChoice): Promise<void> {
  await keepChoice(username, now);
  const message = choiceNotice(before, now);
  await Promise.all(members.map(async (name) => {
    await sendDungeonSettings(name);
    await deliverToPlayer(name, packetManager.notify({ message }));
  }));
}

/** DUNGEON_SETTINGS_SET. What stands in the way, or null. */
export async function changeDungeonSettings(username: string, asked: { dungeon?: unknown; raid?: unknown; size?: unknown }): Promise<string | null> {
  const { leads, members } = await partyOf(username);
  if (!leads) return "Only the party leader can change this.";
  const before = await choiceOf(username), now = changedChoice(before, optionsIn(await dungeonDefs.all()), asked);
  if (!now) return null;
  const inside = await Promise.all(members.map(async (name) => {
    const answer = await askPlayer<boolean>(name, "dungeon-inside", null, INSIDE_WAIT_MS);
    return answer.status === "answered" && answer.value;
  }));
  if (inside.includes(true)) return members.length > 1 ? "You cannot change this while anyone in your party is inside a dungeon or raid." : "You cannot change this inside a dungeon or raid.";
  await set(username, members, before, now);
  return null;
}

/** A group is listed for a dungeon or raid at a difficulty: its leader's choice is that one now. */
export async function chooseListed(username: string, dungeonId: number, mode: unknown): Promise<void> {
  const def = await dungeonDefs.get(dungeonId), { leads, members } = await partyOf(username);
  if (!def || !leads) return;
  const before = await choiceOf(username);
  const now = changedChoice(before, optionsIn([def]), { [def.type]: mode, ...(def.type === "raid" ? { size: Math.max(...def.sizes) } : {}) });
  if (now) await set(username, members, before, now);
}
