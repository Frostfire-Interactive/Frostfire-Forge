import log from "../modules/logger";
import assetCache from "../services/assetCache";
import { battlegroundDefs, battlegroundOf, problemsOf } from "./battlegrounds/definitions";
import { DEFAULT_REWARDS, DEFAULT_RULES, PLACE_KINDS, REWARD_LIMITS, RULE_LIMITS, type Battleground } from "./battlegrounds/types";
import classes from "./classes";
import creatures from "./creatures/repository";
import { canUseEditor, DENIED, mapOptions, NAME_MAX, type MapOption } from "./dungeoneditor";

/** The Battlegrounds tab of the instance editor: what a battleground is made of, saved whole. It takes the tool's permission. */

export interface BattlegroundEditorData {
  battlegrounds: Array<Battleground & { problems: string[] }>;
  maps: MapOption[];
  creatures: Array<{ id: number; name: string }>;
  particles: string[]; classes: string[];
  items: Array<{ name: string; type: string; quality: string }>;
  kinds: readonly string[];
  rules: typeof DEFAULT_RULES; rewards: typeof DEFAULT_REWARDS;
  ruleLimits: typeof RULE_LIMITS; rewardLimits: typeof REWARD_LIMITS;
  nameMax: number;
  /** Where the admin stands, for "my position". */
  here: { map: string; x: number; y: number } | null;
}

async function editorData(admin: any): Promise<BattlegroundEditorData> {
  const [defs, maps, templates, particles, held, items] = await Promise.all([
    battlegroundDefs.all(), mapOptions(), creatures.listTemplates(), assetCache.get("particles"), classes.list(), assetCache.get("items"),
  ]);
  const at = admin?.location?.position;
  return {
    battlegrounds: defs.map((def) => ({ ...def, problems: problemsOf(def) })), maps,
    creatures: templates.map(({ id, name }) => ({ id, name })).sort((a, b) => a.name.localeCompare(b.name)),
    particles: ((particles as any[]) ?? []).map((one) => String(one.name)).sort(), classes: held.map((one) => one.name),
    items: ((items as any[]) ?? []).filter((one) => one.type === "equipment" || one.type === "consumable" || one.type === "mount").map((one) => ({ name: String(one.name), type: String(one.type), quality: String(one.quality) })),
    kinds: PLACE_KINDS, rules: DEFAULT_RULES, rewards: DEFAULT_REWARDS, ruleLimits: RULE_LIMITS, rewardLimits: REWARD_LIMITS, nameMax: NAME_MAX,
    here: at ? { map: String(admin.location.map), x: Math.round(Number(at.x)), y: Math.round(Number(at.y)) } : null,
  };
}

/** What is wrong with a battleground the editor sent, by field where it is one field's. */
export function checkBattleground(def: Battleground, others: Battleground[], maps: MapOption[]): { errors: string[]; fields: Record<string, string> } {
  const fields: Record<string, string> = {}, errors = def.enabled ? problemsOf(def) : [], map = maps.find((one) => one.name === def.map);
  if (!def.name) fields.name = "Name is required.";
  else if (others.some((one) => one.name.toLowerCase() === def.name.toLowerCase())) fields.name = "A battleground with that name already exists.";
  if (!map) fields.map = "Pick a map.";
  const outside = map && def.places.find((place) => place.x < 0 || place.y < 0 || place.x >= map.widthPx || place.y >= map.heightPx);
  if (outside) errors.push(`${outside.name} is outside the map.`);
  return { errors: [...Object.values(fields), ...errors], fields };
}

export interface BattlegroundEditorResult { kind: "data" | "result"; ok: boolean; errors: string[]; fields?: Record<string, string>; name?: string; id?: number; denied?: boolean; data: BattlegroundEditorData | null }

/** Changes run one at a time: each is a check followed by a write. */
let changes: Promise<unknown> = Promise.resolve();
const oneAtATime = <T>(work: () => Promise<T>): Promise<T> => {
  const run = changes.then(work, work);
  changes = run.catch(() => {});
  return run;
};

type Outcome = Pick<BattlegroundEditorResult, "errors" | "fields" | "name" | "id">;
const GONE: Outcome = { errors: ["That battleground no longer exists. It may have been deleted by someone else."] };

async function save(admin: any, data: any): Promise<Outcome> {
  const all = await battlegroundDefs.all(), id = data?.id === null || data?.id === undefined ? null : Number(data.id);
  if (id !== null && !all.some((one) => one.id === id)) return GONE;
  const { name, map, enabled, ...config } = data ?? {}, def = battlegroundOf({ id: id ?? 0, name, map, enabled, config });
  const { errors, fields } = checkBattleground(def, all.filter((one) => one.id !== id), await mapOptions());
  if (errors.length) return { errors, fields };
  const saved = await battlegroundDefs.save({ ...def, id });
  log.info(`[INSTANCE EDITOR] ${admin.username} ${id === null ? "created" : "saved"} battleground ${def.name} (#${saved})`);
  return { errors: [], name: def.name, id: saved };
}

async function remove(admin: any, data: any): Promise<Outcome> {
  const def = await battlegroundDefs.get(Number(data?.id));
  if (!def) return GONE;
  await battlegroundDefs.remove(def.id);
  log.info(`[INSTANCE EDITOR] ${admin.username} deleted battleground ${def.name}`);
  return { errors: [], name: def.name };
}

/** Dispatch for every BATTLEGROUND_EDITOR_* packet. Permission is checked here, on each one. */
export async function handleBattlegroundEditorPacket(admin: any, type: string, data: any): Promise<BattlegroundEditorResult> {
  if (!(await canUseEditor(admin))) return { kind: "result", ok: false, errors: [DENIED], denied: true, data: null };
  if (type === "BATTLEGROUND_EDITOR_LIST") return { kind: "data", ok: true, errors: [], data: await editorData(admin) };
  return oneAtATime(async () => {
    const outcome = await (type === "BATTLEGROUND_EDITOR_SAVE" ? save(admin, data) : remove(admin, data)).catch((error): Outcome => {
      log.error(`Battleground editor ${type} failed: ${error}`);
      return { errors: [`The server could not do that: ${(error as Error)?.message ?? error}`] };
    });
    return { kind: "result", ok: outcome.errors.length === 0, ...outcome, data: await editorData(admin) };
  });
}
