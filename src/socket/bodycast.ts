// A player's try at a dead creature, and at what is done anywhere (trycast.ts does the trying). What can be done on a body is
// worked out from its state (systems/activities/bodies.ts): the first to finish uses it up, and it stays as long as someone
// is at it.
import { bodyBars, done, giveBack, hold, holdFor, letGo, offersOn, useUp, type BodyOf, type BodyState } from "../systems/activities/bodies";
import { giveHanded, type Attempt, type Written } from "../systems/activities/attempt";
import { reasonOf, requestBody, type BodyAnswer, type BodyRequest } from "../systems/activities/bodyremote";
import { activityById } from "../systems/activities/store";
import { ruleHere } from "../systems/activities/tiles";
import type { Given } from "../systems/activities/rulesets";
import { receiveHanded, type RemoteGatherer } from "../systems/gathering/remote";
import { Refused } from "../systems/professions";
import { sameName } from "../modules/names";
import { castAt, free, type Target, type TryHooks } from "./trycast";

/** A dead creature as a player sees it. */
export interface SeenBody {
  id: number;
  x: number;
  y: number;
  of: BodyOf;
  state: BodyState;
  /** The server it lies on, or null for this one. */
  owner: string | null;
}

export interface BodyHooks extends TryHooks {
  /** The body of a creature on the map and layer a player is on, or null when none lies there. */
  body(player: any, creatureId: number): SeenBody | null;
  /** A player as the server a body lies on is sent them, with whether they have room for `gives`. Null when they left. */
  snapshot(player: any, gives: readonly Given[]): Promise<RemoteGatherer | null>;
}

type Around = Pick<Target, "begin" | "end" | "write">;

/** A try at a body that lies on this server. */
const ownBody = (hooks: BodyHooks, player: any, { id }: SeenBody): Around => ({
  begin: async ({ activity }) => {
    hold(id, player.id, holdFor(activity.steps, hooks.lag()));
    return null;
  },
  end: () => letGo(id, player.id),
  write: async ({ activity }, write) => {
    if (!useUp(id, activity.id)) return "lost";
    try {
      const written = await write();
      if (activity.body.goes) done(id);
      return written;
    } catch (error) {
      giveBack(id, activity.id);
      throw error;
    }
  },
});

/** A try at a body that lies on a neighboring server: held there, used up there, and written here. */
function farBody(hooks: BodyHooks, player: any, { id, owner }: SeenBody): Around {
  const about = { call: "BODY_REQUEST", thing: `creature ${id}` } as const, here = () => hooks.live(String(player.id));
  let holding = false;
  const ask = async (phase: BodyRequest["phase"], { activity, gives }: Attempt): Promise<BodyAnswer> => {
    const who = here(), gatherer = who && (await hooks.snapshot(who, gives));
    return gatherer ? requestBody(owner!, { phase, creatureId: id, activity: activity.id, gatherer, gives }) : { ok: false, reason: "lost" };
  };
  return {
    begin: async (attempt) => {
      const answer = await ask("start", attempt);
      holding = answer.ok;
      return answer.ok ? null : reasonOf(answer);
    },
    // one who left the game is let go when the hold runs out
    end: (attempt) => { if (holding) ask("leave", attempt).catch(() => {}); },
    write: async (attempt) => {
      const answer = await ask("finish", attempt);
      if (!answer.ok) return reasonOf(answer);
      holding = false;
      let written: Written | null = null, refused: string | null = null;
      const received = await receiveHanded(player.username, owner!, about, answer, {
        gives: attempt.gives,
        stillHere: () => sameName(here()?.username, player.username),
        give: async (grantId) => {
          const given = await giveHanded(here(), attempt, grantId);
          if (given.ok) written = given.written;
          else refused = given.refused;
          return given.ok || (given.refused ? "refused" : false);
        },
      });
      if (refused) throw new Refused(refused);
      return received.ok ? written : received.reason;
    },
  };
}

export async function castBody(hooks: BodyHooks, player: any, data: unknown): Promise<void> {
  const { id: rawId, activity: wanted } = (data ?? {}) as { id?: unknown; activity?: unknown };
  const id = Number(rawId), now = hooks.live(String(player.id));
  if (!Number.isInteger(id) || !free(now)) return;
  const body = hooks.body(now, id), all = body ? offersOn(body.of, body.state) : [];
  const open = all.filter(({ activity }) => !bodyBars(activity, body!.state, now.username));
  await castAt(hooks, player, {
    x: body?.x ?? 0, y: body?.y ?? 0, map: now.location.map, reach: true, choice: { creature: id },
    // what keeps them from all of it is said of the first
    offers: wanted !== undefined || !open.length ? all : open,
    bars: (activity) => {
      const who = hooks.live(String(player.id)), lying = who && hooks.body(who, id);
      return lying ? bodyBars(activity, lying.state, who.username) : "lost";
    },
    ...(body && (body.owner ? farBody : ownBody)(hooks, player, body)),
  }, wanted);
}

/** A try at an activity that is done anywhere: where the player stands, with no distance to keep. */
export async function castAnywhere(hooks: TryHooks, player: any, data: unknown): Promise<void> {
  const wanted = (data as { activity?: unknown } | null)?.activity, now = hooks.live(String(player.id));
  if (!Number.isInteger(wanted) || !free(now)) return;
  const activity = await activityById(wanted as number);
  if (activity?.where !== "anywhere") return;
  const { map, position } = now.location, x = Number(position.x), y = Number(position.y);
  await castAt(hooks, player, { x, y, map, offers: [{ activity, rule: await ruleHere(activity, map, x, y) }], reach: false, faces: false, choice: {} }, wanted);
}
