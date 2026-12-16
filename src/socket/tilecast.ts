// A player's try at a tile marked for an activity (trycast.ts does the trying).
import { offersAt } from "../systems/activities/tiles";
import { castAt, free, type TryChoices, type TryHooks } from "./trycast";

export type TileHooks = TryHooks;
export type TileChoices = TryChoices;

export async function castTile(hooks: TileHooks, player: any, data: unknown): Promise<void> {
  const { x: rawX, y: rawY, activity: wanted } = (data ?? {}) as { x?: unknown; y?: unknown; activity?: unknown };
  const x = Math.round(Number(rawX)), y = Math.round(Number(rawY));
  const now = hooks.live(String(player.id)), map = now?.location?.map;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !free(now)) return;
  await castAt(hooks, player, { x, y, map, offers: await offersAt(map, x, y), reach: true, choice: { x, y } }, wanted);
}
