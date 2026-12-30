import { deliverToPlayer } from "../cluster/deliver";
import { sharedState } from "../cluster/sharedstate";
import log from "../modules/logger";
import playerCache from "../services/playermanager";
import { canUseEditor, DENIED } from "../systems/dungeoneditor";
import { comeOut, goInside, insideOf, noWatchers, watch, watchersOf, type Watchers } from "../systems/battlegrounds/watchers";
import { Events, listener } from "../systems/events";
import { matchIdOf } from "../systems/battlegrounds/sides";
import { battlesHere, setSpectators, setWatcherExit, strayed, watchedBattle, watchesInside, watchSpot } from "./battlefield";
import { battleNow, battlesNow, takeIn, type BattleRunning } from "./battlegrounds";
import { sendToPortal } from "./dungeons";
import { packetManager } from "./packet_manager";
import { forceStopPlayerMovement, sendPacket } from "./receiver";
import { showStealth } from "./stealthshown";

/** The Live battles tab of the instance editor: staff see a running battle from above, or go onto its map to watch it from there, unseen. They take no place in it, and nobody in it is told. */

const keep = sharedState<Watchers>("battle-watchers", noWatchers);

/** The battles that run, and the one that is watched from here on. The permission is asked every time. */
export async function listBattles(p: any, wanted: unknown): Promise<{ battles: BattleRunning[]; inside: string | null } | null> {
  if (!(await canUseEditor(p))) {
    await keep.change(async (state) => watch(state, p.username, null, Date.now()));
    return null;
  }
  const battles = await battlesNow(), battle = battles.find((one) => one.id === wanted)?.id ?? null;
  const state = await keep.read(), known = state.of[p.username];
  if (battle || known) await keep.change(async (state) => watch(state, p.username, battle, Date.now()));
  // The first look does not wait for the next second.
  if (battle && known?.battle !== battle) await show(battle, [p.username]);
  return { battles, inside: watchesInside(p) ? state.inside[p.username]?.battle ?? null : null };
}

export async function answerWatcher(p: any, wanted: unknown): Promise<void> {
  const list = await listBattles(p, wanted);
  sendPacket(p.wt, list ? packetManager.liveBattleData(list) : packetManager.liveBattleResult({ ok: false, errors: [DENIED] }));
}

/** Only the node a battle is fought on knows it, and shows it to whoever watches, wherever they are. */
async function show(battle: string, names: string[]): Promise<void> {
  const view = names.length ? await watchedBattle(battle) : null;
  if (!view) return;
  const packet = packetManager.liveBattleView(view);
  await Promise.all(names.map((name) => deliverToPlayer(name, packet)));
}

/** Who is on their way in: not on the map yet. */
const entering = new Set<string>();

/** Someone goes onto the map of a battle to watch it: hidden, beside the player they name or in the middle. Why not, or null. The permission is asked before (answerSpectator). */
export async function goWatch(p: any, id: unknown, beside: unknown): Promise<string | null> {
  const battle = await battleNow(id);
  if (!battle) return "This battle is over.";
  if (matchIdOf(p.username)) return "You are fighting in a battle yourself.";
  if (p.isDead || p.isGhost) return "You cannot spectate while dead.";
  if (p.combat && !p.isStealth) return "You cannot spectate while in combat.";
  // What is left of a battle that closed while they were away says nothing about them now.
  if (!watchesInside(p)) await keep.change(async (state) => comeOut(state, p.username));
  const hidden = !!p.isStealth, name = String(p.username).toLowerCase();
  entering.add(name);
  try {
    await keep.change(async (state) => goInside(state, p.username, battle.id, hidden));
    await setSpectators(battle.id, insideOf(await keep.read(), battle.id));
    // Hidden before they come: nobody there sees them arrive.
    if (!hidden) { p.isStealth = true; await showStealth(p); }
    const spot = watchSpot(battle.def, battle.id, typeof beside === "string" ? beside : null);
    if (await takeIn(p, battle.key, spot).catch((error) => { log.error(`${p.username} could not go to watch a battle: ${error}`); return false; })) return null;
  } finally {
    entering.delete(name);
  }
  await stopWatching(p, false);
  return "You could not be taken to the battle. Try again.";
}

/** Someone stops watching from the map, and goes back to where they were. False when they did not watch. */
export async function stopWatching(p: any, back = true): Promise<boolean> {
  const battle = (await keep.read()).inside[p.username]?.battle, was = await keep.change(async (state) => comeOut(state, p.username));
  if (!battle || !was) return false;
  sendPacket(p.wt, packetManager.battleState(null));
  if (back) {
    await forceStopPlayerMovement(p);
    await sendToPortal(p);
  }
  await setSpectators(battle, insideOf(await keep.read(), battle));
  // Seen again only once they are back.
  if (!was.hidden) { p.isStealth = false; await showStealth(p); }
  return true;
}

/** The Spectate button, and the one that ends it. */
export async function answerSpectator(p: any, data: { battle?: unknown; beside?: unknown; watch?: unknown }): Promise<void> {
  const why = data.battle === null ? ((await stopWatching(p)) ? null : "You are not spectating a battle.") : !(await canUseEditor(p)) ? DENIED : await goWatch(p, data.battle, data.beside);
  if (why) return sendPacket(p.wt, packetManager.liveBattleResult({ ok: false, errors: [why] }));
  await answerWatcher(p, data.battle ?? data.watch);
}

let running = false;
export function startBattleWatch(): void {
  setWatcherExit((p) => stopWatching(p));
  listener.on(Events.SERVER_TICK, async () => {
    const here = running ? [] : battlesHere();
    if (!here.length) return;
    running = true;
    try {
      const state = await keep.read(), now = Date.now();
      for (const battle of here) {
        await setSpectators(battle, insideOf(state, battle));
        // Warped away on their own: they are where they want to be.
        for (const name of strayed(battle)) { const p = playerCache.getByUsername(name) as any; if (p && !entering.has(name)) await stopWatching(p, false); }
        await show(battle, watchersOf(state, battle, now));
      }
    } catch (error) {
      log.error(`The battles could not be shown to those who watch them: ${error}`);
    } finally {
      running = false;
    }
  });
}
