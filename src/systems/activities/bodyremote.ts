// Bodies near the border of a neighboring server: what a player's own server asks the one a body lies on, and what that
// answers. It holds the body, uses it up and parks what it gives; the player's own server writes it (gathering/remote.ts).
import log from "../../modules/logger";
import { callerOf, givesOf, parkGives, requestHanded, strayed, type CallerDeps, type RemoteGatherer } from "../gathering/remote";
import { hinderedAt, said, type Spot } from "../gathering/service";
import { bodyBars, done, hold, holdFor, letGo, offersOn, useUp, type BodyOf, type BodyState } from "./bodies";
import { BLANK, type TextKey } from "./model";
import { couldGive, type Given } from "./rulesets";

export interface BodyRequest {
  /** start: a try begins, and holds the body. finish: it is used up. leave: the try is over, nothing is taken. */
  phase: "start" | "finish" | "leave";
  creatureId: number;
  activity: number;
  gatherer: RemoteGatherer;
  /** What their server settled they get. This one asks its own rule set whether that can be. */
  gives: Given[];
}

export interface BodyAnswer {
  ok: boolean;
  /** A text of the activity. */
  reason?: TextKey;
  gives?: Given[];
  /** What a finish hands over, parked here (cluster/grants.ts). */
  grantId?: string;
}

/** A body of this server's own. */
export interface BodyHere extends Spot {
  of: BodyOf;
  state: BodyState;
}

export interface BodyDeps extends CallerDeps {
  bodyOn(creatureId: number): BodyHere | null;
  /** How late a press of a timing bar may come in (ms). */
  lag(): number;
}

const no = (reason: TextKey): BodyAnswer => ({ ok: false, reason });

export async function answerBody(request: BodyRequest, from: string, deps: BodyDeps): Promise<BodyAnswer> {
  const caller = callerOf(request?.gatherer, from, deps);
  if (!caller) return no("gone");
  const { gatherer } = caller, { phase } = request, id = Number(request.creatureId), who = `${gatherer.username} of ${from}`;
  if (phase === "leave") return letGo(id, gatherer.id), { ok: true };
  if (phase !== "start" && phase !== "finish") {
    log.warn(`BODY_REQUEST for ${who} has no phase: refused`);
    return no("failed");
  }
  const missing = phase === "start" ? "gone" : "lost", body = deps.bodyOn(id);
  const offer = body && offersOn(body.of, body.state).find(({ activity }) => activity.id === request.activity);
  if (!offer?.rule || strayed(caller.mirror, gatherer)) return no(missing);
  const { activity, rule } = offer;
  // at its own cast a player is casting, and whether they moved their own server watches
  const hindered = hinderedAt(gatherer, body!, activity, false);
  if (hindered) return no(hindered === "gone" ? missing : (hindered as TextKey));
  const why = bodyBars(activity, body!.state, gatherer.username) ?? (gatherer.hasRoom ? null : "full");
  if (why) return no(why);
  if (phase === "start") return hold(id, gatherer.id, holdFor(activity.steps, deps.lag())), { ok: true };

  const gives = givesOf(request.gives);
  if (!gives || !couldGive(rule, gives)) {
    log.warn(`BODY_REQUEST finish of creature ${id} for ${who}: ${activity.name} cannot give ${gives ? said(gives) : "what is no list"}, refused`);
    return no("failed");
  }
  if (!useUp(id, activity.id)) return no("lost");
  if (activity.body.goes) done(id);
  letGo(id, gatherer.id);
  log.info(`BODY_REQUEST: ${who} (${gatherer.id}) was handed ${said(gives)} from creature ${id}`);
  const grantId = await parkGives(gatherer.username, gives, "BODY_REQUEST");
  return { ok: true, gives, ...(grantId && { grantId }) };
}

export const requestBody = (owner: string, request: BodyRequest): Promise<BodyAnswer> =>
  requestHanded<TextKey, BodyAnswer>(owner, { call: "BODY_REQUEST", thing: `creature ${request.creatureId}` }, request);

/** The reason another server answered with: one there is a text for. */
export const reasonOf = ({ reason }: BodyAnswer): TextKey => (reason && reason in BLANK.texts ? reason : "failed");
