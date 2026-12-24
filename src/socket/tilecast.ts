// A player's try at a tile marked for an activity (trycast.ts does the trying).
import { isBare, useUp } from "../systems/activities/spots";
import { middleOfTile, offersAt } from "../systems/activities/tiles";
import { castAt, free, type TryChoices, type TryHooks } from "./trycast";

export type TileHooks = TryHooks;
export type TileChoices = TryChoices;

export async function castTile(hooks: TileHooks, player: any, data: unknown): Promise<void> {
  const { x: rawX, y: rawY, activity: wanted } = (data ?? {}) as { x?: unknown; y?: unknown; activity?: unknown };
  const x = Math.round(Number(rawX)), y = Math.round(Number(rawY));
  const now = hooks.live(String(player.id)), map = now?.location?.map;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !free(now)) return;
  const [offers, spot] = await Promise.all([offersAt(map, x, y), middleOfTile(map, x, y)]), { username } = player;
  await castAt(hooks, player, {
    x, y, map, offers, reach: true, choice: { x, y },
    bars: ({ id }) => (isBare(username, id, map, spot.x, spot.y) ? "bare" : null),
    write: async ({ activity: { id, spots } }, write) => {
      const written = await write();
      useUp(username, id, map, spot.x, spot.y, spots);
      return written;
    },
  }, wanted);
}
