import assetCache from "../services/assetCache";
import playerCache from "../services/playermanager";
import query from "../controllers/sqldatabase";
import log from "../modules/logger";
import { loopLoad, problemsNow, readLoop, watchServer, type LoopLoad, type Problem } from "../modules/serverinsights";
import player from "./player";
import permissions from "./permissions";
import lootTable from "./lootTable";
import mutes, { parseDuration } from "./mutes";
import reports from "./reports";
import tradeLog from "./tradelog";
import auctions from "./auctions";
import { findOnline, freshOrNull, NOT_READ, oneAtATime, search as searchEditor } from "./playereditor";
import { subscriptionState, isLockId, readAccountSubscription, grantSubscription, revokeSubscription, stripeSettingsView, saveStripeSettings, clearStripeSettings, setSubscriptionMode } from "./subscriptions";
import { clusterSelf, peerReports, peerRoster, peersOnline, servePanelFrom, sharePanelActivity } from "../cluster/index";
import type { NodeAnswer } from "../cluster/census";

export const DENIED = "You don't have permission to use the control panel.";
const NOT_ALLOWED = "You don't have permission to do that.";
const UNCONFIRMED = "That has to be confirmed in the control panel first.";
const NO_ANSWER = "The server gave no answer, so that may not have been done.";
const NO_TARGET = "Pick a player first.";
const NOT_FOUND = "Player not found.";

/** Longest broadcast: the length chat messages are held to. */
const BROADCAST_MAX = 500;
/** /drop's own ceiling for one stack. */
const DROP_MAX = 9999;
/** Ceiling for an item stack, as the player editor's. */
const GIVE_MAX = 1000000;
/** Rows of an inline chest. */
const CHEST_ENTRIES_MAX = 20;
/** The permissions column is 255 characters wide. */
const PERMISSIONS_MAX = 255;
/** Longest reason for a mute, or note on a report. */
const NOTE_MAX = 200;
/** How long a request id is remembered: a repeat inside this window is not run again. */
const REPEAT_WINDOW_MS = 60000;

/** Usernames are letters, digits and underscores; nothing else is looked up. */
const USERNAME = /^[a-zA-Z0-9_]{1,64}$/;
const PERMISSION_NAME = /^[a-zA-Z0-9_.*]{1,64}$/;
const AUDIENCES = ["ALL", "MAP", "ADMINS"];

/** Everything the server does at once: restart, shutdown, whitelist, broadcast, weather. */
const SERVER_KEY = "@server";
const LOOT_KEY = "@loot";
const STRIPE_KEY = "@stripe";
/** What a request may carry that is never written to the log or the activity list: the Stripe secrets. */
const SECRET_FIELDS = ["secretKey", "webhookSecret"];
const REPORTS_KEY = "@reports";

const lower = (s: unknown): string => String(s ?? "").toLowerCase();
const normMap = (map: unknown): string => String(map ?? "").replaceAll(".json", "");
/** A username as it is shown: the server stores them lower case. */
const shown = (username: unknown): string => {
  const name = String(username ?? "");
  return name.charAt(0).toUpperCase() + name.slice(1);
};

// ------------------------------------------------------------------ bridge

export interface ControlPanelBridge {
  /** Whether /restart has a countdown running. */
  restartScheduled(): boolean;
  /** Counters the server already keeps: the event loop delay, the whitelist, what /creature-stats reports. */
  status(): { eventLoopLagMs: number; whitelistEnabled: boolean; whitelisted: number; creatures: Record<string, unknown> };
  /** Every world with the weather it is set to, the one it has now, and what that one reads (worldWeather, below). */
  worlds(): Promise<Array<{ name: string; weather: string; showing: string; conditions: WeatherConditions | null; players: number }>>;
  /** Tells a player online, on this server or another, that mail came (the auction house's notice). */
  mailNotice?(username: string): Promise<void>;
}

export function worldWeather(
  set: string,
  settled: { weather: string; weatherData: WeatherData | null } | undefined,
  live: { look: string; row: WeatherData },
  rows: WeatherData[],
): { weather: string; showing: string; conditions: WeatherConditions | null } {
  const weather = set || "clear";
  const read = (row: WeatherData | null | undefined): WeatherConditions | null => row
    ? { temperature: Number(row.temperature) || 0, humidity: Number(row.humidity) || 0, wind_speed: Number(row.wind_speed) || 0, wind_direction: String(row.wind_direction || "none"), precipitation: Number(row.precipitation) || 0 }
    : null;
  if (weather === "weather_api") return { weather, showing: live.look === "sandstorm" ? "clear" : live.look, conditions: read(live.row) };
  if (weather === "random") return { weather, showing: settled?.weather || weather, conditions: read(settled?.weatherData) };
  if (weather === "clear") return { weather, showing: weather, conditions: null };
  return { weather, showing: weather, conditions: read(rows.find((row) => String(row.name).toLowerCase() === weather.toLowerCase())) };
}

let bridge: ControlPanelBridge | null = null;

export function setControlPanelBridge(next: ControlPanelBridge | null): void {
  bridge = next;
  // The readings the dashboard charts are taken for as long as there is a server to read.
  keepReadings(!!next);
  servePanelFrom(next ? { answer: nodeAnswer, activity: (entry) => keepActivity(entry as ControlPanelActivity) } : null);
}

export type PanelRun = { command: string; args: string[] } | { packet: "NOCLIP" | "STEALTH" };
/** `awaitReply`: the panel has no answer of its own, so a command that ended without a word is waited on. */
export type PanelRunOptions = { awaitReply?: boolean };
/** Runs it for the admin and resolves with what the command told them. */
export type RunCommand = (run: PanelRun, options?: PanelRunOptions) => Promise<string[]>;

const NOTIFY_HEAD = new TextEncoder().encode('{"type":"NOTIFY",');
const decoder = new TextDecoder();

export function collectReplies(replies: string[] | undefined, packets: any[]): void {
  if (!replies) return;
  for (const packet of packets) {
    if (!(packet instanceof Uint8Array) || packet.length <= NOTIFY_HEAD.length) continue;
    if (!NOTIFY_HEAD.every((byte, i) => packet[i] === byte)) continue;
    try {
      const message = JSON.parse(decoder.decode(packet))?.data?.message;
      if (typeof message === "string" && message) replies.push(message);
    } catch {
      // Not a notification after all.
    }
  }
}

// -------------------------------------------------------------- permission

type Rule = (actor: any) => boolean | Promise<boolean>;

/** The commands' own check: one of these names, in the permissions copied at login. */
const holds = (...names: string[]): ((actor: any) => boolean) => (actor) =>
  Array.isArray(actor?.permissions) && actor.permissions.some((p: string) => names.includes(p));
/** NOCLIP and STEALTH ask only for the admin role. */
const isAdmin = (actor: any): boolean => !!actor?.isAdmin;
/** /reports asks for this, whatever it is asked to do. */
const handlesReports = holds("admin.reports", "admin.*");
/** The auction house listings and cancelling one: the admin.auction permission. */
const canAuctions = holds("admin.auction", "admin.*");
/** A player's subscription, read and changed: the permission of the lock switches. */
const canSubscriptions = holds("admin.subscription", "admin.*");
/** The Stripe keys: a permission of their own, as they control payments. */
const canStripe = holds("admin.stripe", "admin.*");
/** /permission asks for the command itself, then for the permission of the mode. */
const permissionMode = (...names: string[]): ((actor: any) => boolean) => (actor) =>
  holds("admin.permission", "admin.*")(actor) && holds(...names)(actor);

export function canUsePanel(actor: any): boolean {
  return !!actor?.username && !actor.isGuest && !!actor.isAdmin;
}

export function canSee(viewer: any, other: any): boolean {
  return !other?.isStealth || !!viewer?.isAdmin || other === viewer;
}

// ----------------------------------------------------------------- reading

/** A trimmed line of text no longer than `max`, or null for anything else a client can send. */
function text(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  // Line breaks and other control characters become spaces.
  const line = Array.from(value, (c) => (c < " " || c === "\u007f" ? " " : c)).join("").trim();
  return line && line.length <= max ? line : null;
}

/** A whole number within [min, max], or null for anything else a client can send. */
function wholeNumber(value: unknown, min: number, max: number): number | null {
  if (typeof value === "string" ? value.trim() === "" : typeof value !== "number") return null;
  const n = Number(value);
  return Number.isInteger(n) && n >= min && n <= max ? n : null;
}

/** The player a request names, as the commands look them up: by username, lower case. */
function targetOf(data: any): string | null {
  const name = typeof data?.target === "string" ? data.target.trim() : "";
  return USERNAME.test(name) ? lower(name) : null;
}

async function cached<T>(key: string): Promise<T[]> {
  const value = await assetCache.get(key);
  return Array.isArray(value) ? (value as T[]) : [];
}

export function onlinePlayers(viewer: any): ControlPanelPlayer[] {
  const list: ControlPanelPlayer[] = [];
  const now = performance.now();
  for (const p of Object.values(playerCache.list() as Record<string, any>)) {
    if (!p?.username || !canSee(viewer, p)) continue;
    list.push({
      id: String(p.id),
      username: lower(p.username),
      level: Number(p.stats?.level) || 1,
      map: normMap(p.location?.map),
      isAdmin: !!p.isAdmin,
      isStealth: !!p.isStealth,
      isGuest: !!p.isGuest,
      dead: p.isDead ? 1 : p.isGhost ? 2 : 0,
      // The receiver stamps a player with the clock's reading when they log in.
      onlineFor: typeof p.created === "number" ? Math.max(0, Math.floor((now - p.created) / 1000)) : null,
    });
  }
  return list.sort((a, b) => a.username.localeCompare(b.username));
}

/** How a node stands, in its own words. */
type NodeStatus = Pick<ControlPanelNode, "uptime" | "memoryMb" | "eventLoopLagMs"> & { creatures: Record<string, any> | null; insights: Insights };
type Insights = { loop: LoopLoad; errors: number; warnings: number; problems: Problem[] };
/** How many errors and warnings the panel lists. */
const PROBLEMS_SHOWN = 25;

/** The errors first to be sent, then the warnings, each the latest first: a flood of warnings hides no error. */
function insightsHere(): Insights {
  const { errors, warnings, problems } = problemsNow();
  const latest = (level: Problem["level"]) => problems.filter((problem) => problem.level === level).slice(0, PROBLEMS_SHOWN);
  return { loop: loopLoad(), errors, warnings, problems: [...latest("error"), ...latest("warn")] };
}

/** One set of insights from several nodes: the event loop furthest behind, and everyone's problems with the node each is of. */
function allInsights(nodes: Array<{ id: string; insights: Insights | undefined }>): ControlPanelInsights {
  const present = nodes.filter((node): node is { id: string; insights: Insights } => !!node.insights);
  const most = (figure: (loop: LoopLoad) => number | null): number | null => {
    const known = present.map((node) => figure(node.insights.loop)).filter((value): value is number => value !== null);
    return known.length ? Math.max(...known) : null;
  };
  const problems = present.flatMap(({ id, insights }) => insights.problems.map((problem) => (id ? { ...problem, node: id } : problem))).sort((a, b) => b.last - a.last);
  return {
    loop: { delayMs: most((loop) => loop.delayMs), stallMs: most((loop) => loop.stallMs) },
    errors: present.reduce((total, node) => total + node.insights.errors, 0),
    warnings: present.reduce((total, node) => total + node.insights.warnings, 0),
    problems: (["error", "warn"] as const).flatMap((level) => problems.filter((problem) => problem.level === level).slice(0, PROBLEMS_SHOWN)),
  };
}

const megabytes = (): number => Math.round(process.memoryUsage().rss / 1048576);

function statusHere(extra: ReturnType<ControlPanelBridge["status"]> | undefined): NodeStatus {
  return {
    uptime: Math.floor(process.uptime()),
    memoryMb: megabytes(),
    eventLoopLagMs: extra ? Math.round(extra.eventLoopLagMs) : null,
    creatures: extra?.creatures ?? null,
    insights: insightsHere(),
  };
}

/** What this node tells the panels open on the others: everyone, since each panel keeps what its viewer may see. */
function nodeAnswer(): NodeAnswer {
  return {
    rows: onlinePlayers({ isAdmin: true }).map((row) => ({ ...row, userid: Number(playerCache.getByUsername(row.username)?.userid) || 0 })),
    status: statusHere(bridge?.status()),
  };
}

/** One set of creature figures from several nodes: counts add up, and a round is as slow as the slowest node's. */
function allCreatures(figures: Array<Record<string, any> | null>): Record<string, any> | null {
  const present = figures.filter((c): c is Record<string, any> => !!c);
  if (present.length < 2) return present[0] ?? null;
  const merged = { ...present[0] };
  for (const key of ["creatures", "mirrors", "awake", "dormant", "observed", "inCombat"]) {
    merged[key] = present.reduce((total, c) => total + (Number(c[key]) || 0), 0);
  }
  merged.maps = Math.max(...present.map((c) => Number(c.maps) || 0));
  const ticks = present.map((c) => c.tick).filter(Boolean);
  if (ticks.length) {
    merged.tick = { ...ticks[0] };
    for (const key of ["p50", "p95", "p99", "max", "budgetPctP95"]) merged.tick[key] = Math.max(...ticks.map((t) => Number(t[key]) || 0));
  }
  return merged;
}

async function clusterView(viewer: any): Promise<{ players: ControlPanelPlayer[]; online: number; nodes: ControlPanelNode[]; creatures: Record<string, any> | null; worldCounts: Map<string, number> | null; insights: ControlPanelInsights }> {
  const players = onlinePlayers(viewer);
  const self = clusterSelf();
  const { creatures: own, insights: ownInsights, ...numbers } = statusHere(bridge?.status());
  const insights: Array<{ id: string; insights: Insights | undefined }> = [{ id: self ?? "", insights: ownInsights }];
  if (self) for (const row of players) row.node = self;
  const nodes: ControlPanelNode[] = [{ ...numbers, id: self ?? "", online: players.length, awake: Number(own?.awake) || 0, answered: true }];
  const figures = [own];
  // A player being handed over is on two nodes for a moment: this node's row stands.
  const seen = new Set(players.map((row) => row.username));
  // How many are on each map, by what the nodes say. A world counts everyone, seen by this viewer or not.
  const onMap = new Map<string, number>();
  const counted = new Set<string>();
  const count = (row: ControlPanelPlayer) => {
    if (counted.has(row.username)) return;
    counted.add(row.username);
    const map = normMap(row.map);
    onMap.set(map, (onMap.get(map) ?? 0) + 1);
  };
  onlinePlayers({ isAdmin: true }).forEach(count);
  for (const { nodeId, report, answer } of await peerRoster()) {
    const status = answer?.status as NodeStatus | null | undefined;
    nodes.push({
      id: nodeId,
      online: answer ? answer.rows.length : report?.players ?? 0,
      uptime: status?.uptime ?? null,
      memoryMb: status?.memoryMb ?? report?.memoryMb ?? null,
      eventLoopLagMs: status?.eventLoopLagMs ?? report?.lagMs ?? null,
      awake: status?.creatures ? Number(status.creatures.awake) || 0 : report?.creatures ?? null,
      answered: !!answer,
    });
    figures.push(status?.creatures ?? null);
    insights.push({ id: nodeId, insights: status?.insights });
    for (const row of (answer?.rows ?? []) as ControlPanelPlayer[]) {
      count(row);
      if (seen.has(row.username) || !canSee(viewer, row)) continue;
      seen.add(row.username);
      players.push({ ...row, node: nodeId });
    }
  }
  players.sort((a, b) => a.username.localeCompare(b.username));
  const unanswered = nodes.reduce((total, node) => total + (node.answered ? 0 : node.online), 0);
  const worldCounts = self && nodes.every((node) => node.answered) ? onMap : null;
  return { players, online: players.length + unanswered, nodes, creatures: allCreatures(figures), worldCounts, insights: allInsights(insights) };
}

/** Everyone the viewer may see online, on every node. */
export async function everyoneOnline(viewer: any): Promise<ControlPanelPlayer[]> {
  return (await clusterView(viewer)).players;
}

/** What each control's rule says for this viewer, so the panel can grey out what would be refused. */
export async function capabilities(viewer: any): Promise<Record<string, boolean>> {
  const can: Record<string, boolean> = {};
  for (const [name, action] of Object.entries(ACTIONS)) can[name] = !!(await action.allowed(viewer));
  for (const [name, rule] of Object.entries(QUERY_RULES)) can[`query.${name}`] = rule(viewer);
  // /summon refuses an admin as its target without this.
  can["player.summon.admins"] = holds("admin.summonadmins", "admin.*")(viewer);
  // The Auctions page: the list and the cancel button stand on one permission.
  can.auctions = canAuctions(viewer);
  return can;
}

// ----------------------------------------------------------------- history

export const READING_EVERY_MS = 15000;
/** An hour of readings. */
export const RECENT_KEEP = 240;
export const READINGS_PER_MINUTE = 4;
/** 24 hours of minutes. */
export const DAY_KEEP = 1440;
/** Seconds since the epoch, players online, server lag in ms, memory in MB, creatures awake, event loop delay in ms, its longest delay in ms. */
const FIELDS = 7;

/** The last `keep` rows, the oldest written over: one block of memory that never grows. */
class Readings {
  private readonly rows: Float64Array;
  private next = 0;
  private held = 0;

  constructor(private readonly keep: number) {
    this.rows = new Float64Array(keep * FIELDS);
  }

  add(row: number[]): void {
    this.rows.set(row, this.next * FIELDS);
    this.next = (this.next + 1) % this.keep;
    if (this.held < this.keep) this.held++;
  }

  /** The rows taken after `since`, oldest first. A figure that was not known is null. */
  after(since: number): ControlPanelReading[] {
    const found: ControlPanelReading[] = [];
    for (let i = 0; i < this.held; i++) {
      const at = ((this.next - this.held + i + this.keep) % this.keep) * FIELDS;
      if (this.rows[at] <= since) continue;
      found.push(Array.from(this.rows.subarray(at, at + FIELDS), (n) => (Number.isNaN(n) ? null : n)));
    }
    return found;
  }

  clear(): void {
    this.next = 0;
    this.held = 0;
  }
}

const recent = new Readings(RECENT_KEEP);
const day = new Readings(DAY_KEEP);
/** The minute being filled: the highest of each figure so far, and how many readings that is. */
let minute: number[] | null = null;
let minuteReadings = 0;
/** The most players online at once since the server started, and when. */
let peak = { online: 0, at: 0 };
let readingTimer: ReturnType<typeof setInterval> | null = null;
let readingFailed = false;

const higher = (a: number, b: number): number => (Number.isNaN(a) ? b : Number.isNaN(b) ? a : Math.max(a, b));

/** Everyone connected, here and on the other nodes. Only admins open the panel, and an admin may see a stealthed player. */
function countOnline(): number {
  let online = peersOnline();
  for (const p of Object.values(playerCache.list() as Record<string, any>)) if (p?.username) online++;
  return online;
}

function notePeak(online: number, now: number): void {
  if (online > peak.online) peak = { online, at: now };
}

/** Takes one reading. The timer calls it; the tests give it the time. */
export function takeReading(now = Date.now()): void {
  const extra = bridge?.status();
  const online = countOnline();
  const awake = Number(extra?.creatures?.awake);
  const peers = peerReports();
  const loop = readLoop();
  const lag = extra ? Math.round(extra.eventLoopLagMs * 10) / 10 : NaN;
  // The whole cluster's: lag as the worst node has it, the rest added up. The other nodes' are as of their load reports.
  const row = [
    Math.floor(now / 1000),
    online,
    peers.reduce((worst, report) => higher(worst, report.lagMs ?? NaN), lag),
    peers.reduce((total, report) => total + (report.memoryMb ?? 0), megabytes()),
    Number.isFinite(awake) ? peers.reduce((total, report) => total + report.creatures, awake) : NaN,
    // This node's own: the load reports do not carry them.
    loop.delayMs ?? NaN,
    loop.stallMs ?? NaN,
  ];
  notePeak(online, now);
  recent.add(row);
  minute = minute ? minute.map((highest, i) => (i === 0 ? row[0] : higher(highest, row[i]))) : row;
  if (++minuteReadings < READINGS_PER_MINUTE) return;
  day.add(minute);
  minute = null;
  minuteReadings = 0;
}

function keepReadings(on: boolean): void {
  if (on) watchServer();
  if (readingTimer) clearInterval(readingTimer);
  readingTimer = on
    ? setInterval(() => {
        // A reading that cannot be taken is a gap in a chart, never a reason for the server to stop.
        try {
          takeReading();
        } catch (error) {
          if (!readingFailed) log.warn(`[CONTROL_PANEL] A reading for the dashboard could not be taken: ${error}`);
          readingFailed = true;
        }
      }, READING_EVERY_MS)
    : null;
  // Never what keeps the process alive.
  readingTimer?.unref();
}

// ---------------------------------------------------------------- activity

/** How many of the latest actions the dashboard lists. */
export const ACTIVITY_KEEP = 100;
/** The values of a request that say what was done, as the actions read them. */
const SHOWN_DETAILS = ["enabled", "admin", "item", "quantity", "permission", "permissions", "audience", "message", "map", "weather", "table", "entries", "name", "id", "itemId"];
const DETAIL_MAX = 160;

const activity: ControlPanelActivity[] = [];
let activityCount = 0;

/** Remembers what an admin did through the panel: who, what, on whom, when, and what the command answered. */
function noteActivity(actor: any, action: string, target: string | undefined, data: any, said: string[]): void {
  const details: ControlPanelActivity["details"] = {};
  for (const key of SHOWN_DETAILS) {
    const value = data?.[key];
    if (typeof value === "number" || typeof value === "boolean") details[key] = value;
    else if (typeof value === "string") details[key] = value.trim().slice(0, DETAIL_MAX);
    // The names of a set of permissions; for the rows of a chest, how many.
    else if (Array.isArray(value)) details[key] = key === "permissions" ? value.map(String).join(", ").slice(0, DETAIL_MAX) : value.length;
  }
  const entry = {
    at: Date.now(),
    by: lower(actor.username),
    action,
    target: target ?? null,
    details,
    said: said.join(" ").slice(0, DETAIL_MAX * 2),
  };
  keepActivity(entry);
  sharePanelActivity(entry);
}

/** Lists an action, done here or through a panel on another node. Its place in the list is this node's own. */
function keepActivity(entry: Omit<ControlPanelActivity, "seq">): void {
  activity.push({ ...entry, seq: ++activityCount });
  if (activity.length > ACTIVITY_KEEP) activity.splice(0, activity.length - ACTIVITY_KEEP);
}

/** What the panel says it already holds, so only what is newer is sent. */
type Since = { recent: number; day: number; activity: number };

function sinceOf(data: any): Since | null {
  if (!data?.since || typeof data.since !== "object") return null;
  const held = (value: unknown): number => (typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0);
  return { recent: held(data.since.recent), day: held(data.since.day), activity: held(data.since.activity) };
}

/** How long the two counts of the accounts table are kept before they are asked for again. */
const TOTALS_FOR_MS = 60000;
let totals: { at: number; value: ControlPanelData["accounts"] } | null = null;

async function accountTotals(): Promise<ControlPanelData["accounts"]> {
  if (totals && Date.now() - totals.at < TOTALS_FOR_MS) return totals.value;
  let value: ControlPanelData["accounts"] = null;
  try {
    const [row] = (await query(
      "SELECT COUNT(*) AS registered, SUM(CASE WHEN banned = 1 THEN 1 ELSE 0 END) AS banned FROM accounts WHERE guest_mode = ?",
      [0]
    )) as any[];
    const registered = Number(row?.registered);
    if (Number.isFinite(registered)) value = { registered, banned: Number(row.banned) || 0 };
  } catch (error) {
    log.warn(`[CONTROL_PANEL] The account totals could not be read: ${error}`);
  }
  totals = { at: Date.now(), value };
  return value;
}

/** Empties the history, the activity list and the kept totals: a clean slate for the tests. */
export function forgetHistory(): void {
  recent.clear();
  day.clear();
  minute = null;
  minuteReadings = 0;
  peak = { online: 0, at: 0 };
  activity.length = 0;
  activityCount = 0;
  totals = null;
}

export async function buildData(viewer: any, full: boolean, since: Since | null = null): Promise<ControlPanelData> {
  const { players, online, nodes, creatures, worldCounts, insights } = await clusterView(viewer);
  const map = normMap(viewer.location?.map);
  const extra = bridge?.status();
  // The world's own count is shared by the nodes, but a node that dies leaves it too high: it only stands in for a node that did not answer.
  const worlds = (bridge ? await bridge.worlds() : []).map((w) => (worldCounts ? { ...w, players: worldCounts.get(w.name) ?? 0 } : w));
  const here = worlds.find((w) => w.name === map);
  notePeak(Math.max(online, countOnline()), Date.now());
  const lags = nodes.map((node) => node.eventLoopLagMs).filter((lag): lag is number => lag !== null);

  const data: ControlPanelData = {
    viewer: {
      id: String(viewer.id),
      username: lower(viewer.username),
      map,
      isNoclip: !!viewer.isNoclip,
      isStealth: !!viewer.isStealth,
    },
    players,
    status: {
      uptime: Math.max(...nodes.map((node) => node.uptime ?? 0)),
      online,
      peak: { ...peak },
      memoryMb: nodes.reduce((total, node) => total + (node.memoryMb ?? 0), 0),
      eventLoopLagMs: lags.length ? Math.max(...lags) : null,
      restartScheduled: bridge ? bridge.restartScheduled() : false,
      whitelist: { enabled: !!extra?.whitelistEnabled, size: extra?.whitelisted ?? 0 },
      creatures,
      ...(clusterSelf() ? { nodes } : {}),
    },
    world: { map, weather: here?.weather || "clear", showing: here?.showing || "clear", conditions: here?.conditions ?? null, worlds },
    subscription: subscriptionState(),
    insights,
  };
  // How many reports wait, for the count beside the page that lists them.
  if (handlesReports(viewer)) {
    // Reports that cannot be read are left out: the rest of the panel is still shown.
    const open = await reports.openCount().catch(() => null);
    if (open !== null) data.reports = { open };
  }
  if (full) {
    const [maps, weathers] = await Promise.all([cached<MapProperties>("mapProperties"), cached<WeatherData>("weather")]);
    data.can = await capabilities(viewer);
    data.options = {
      maps: maps.map((m) => normMap(m.name)).sort((a, b) => a.localeCompare(b)),
      // "clear", "random" and "weather_api" are /weather's own words, not rows of the weather table.
      weathers: [...new Set(["clear", "random", "weather_api", ...weathers.map((w) => w.name)])],
    };
    data.accounts = await accountTotals();
  }
  const from = full ? { recent: 0, day: 0, activity: 0 } : since;
  if (from) {
    const readings = { recent: recent.after(from.recent), day: day.after(from.day) };
    const done = activity.filter((entry) => entry.seq > from.activity);
    if (full || readings.recent.length || readings.day.length) data.history = readings;
    if (full || done.length) data.activity = done;
  }
  return data;
}

// ----------------------------------------------------------------- queries

/** The lists that are read on request. Each has the rule of the command it stands for. */
const QUERY_RULES: Record<string, (actor: any) => boolean> = {
  // /permission list
  permissions: permissionMode("permission.list", "permission.*"),
  // /loottable list and info
  lootTables: holds("admin.loot", "admin.*"),
  // /reports
  reports: handlesReports,
  // Whether a player is muted and how many reports name them: for whoever may act on either.
  moderation: holds("admin.mute", "admin.unmute", "admin.reports", "admin.*"),
  // /trades
  trades: holds("admin.trades", "admin.*"),
  // The auction house listings
  auction_list: canAuctions,
  // A player's subscription
  subscription: canSubscriptions,
  // The Stripe settings, never their secrets
  stripe: canStripe,
};

async function lookUp(viewer: any, data: any): Promise<ControlPanelResults | string[]> {
  const kind = String(data?.kind ?? "");

  if (kind === "players") {
    // Accounts by name, for the players who are not online. Who is online is in the panel's own list.
    const query = String(data?.query ?? "").trim();
    if (!query) return { kind, query: "", players: [], truncated: 0 };
    const found = await searchEditor({ kind: "players", query });
    if (found.kind !== "players") return { kind, query: "", players: [], truncated: 0 };
    return {
      kind,
      query: found.query,
      // A stealthed player the viewer may not see reads as offline.
      players: found.players.map((p) => ({ ...p, online: p.online && canSee(viewer, findOnline(p.username)) })),
      truncated: found.truncated,
    };
  }

  if (kind === "items") {
    const found = await searchEditor({ kind: "items", query: data?.query });
    if (found.kind !== "items") return { kind, query: "", items: [], truncated: 0 };
    return { kind, query: found.query, items: found.items, truncated: found.truncated };
  }

  const rule = Object.hasOwn(QUERY_RULES, kind) ? QUERY_RULES[kind] : null;
  if (!rule) return ["The control panel does not know that list."];
  if (!rule(viewer)) return [NOT_ALLOWED];

  if (kind === "lootTables") {
    const tables = await lootTable.list();
    return { kind, tables: tables.map((t: any) => ({ id: Number(t.id), name: String(t.name), items: t.items })) };
  }

  if (kind === "reports") return { kind, open: await reports.open(), resolved: await reports.resolved() };

  if (kind === "stripe") return { kind, settings: await stripeSettingsView() };

  if (kind === "auction_list") {
    const text = typeof data?.text === "string" ? data.text.trim().slice(0, 64) : "";
    const seller = typeof data?.seller === "string" ? data.seller.trim().slice(0, 64) : "";
    const state = typeof data?.state === "string" ? data.state : "";
    const found = await auctions.all({ text, seller, state }, data?.page);
    return { kind, text, seller, state, page: found.page, pages: found.pages, rows: found.rows };
  }

  const target = targetOf(data);
  if (!target) return [NO_TARGET];
  const account = await player.findAccount(target);
  if (!account) return [NOT_FOUND];

  if (kind === "moderation") return { kind, target, mute: await mutes.get(target), openReports: await reports.openAgainst(target) };
  if (kind === "trades") return { kind, target, trades: await tradeLog.of(target) };
  if (kind === "subscription") return { kind, target, subscription: await readAccountSubscription(target) };

  const [held, types] = await Promise.all([permissions.get(target), permissions.list()]);
  return {
    kind: "permissions",
    target,
    held: String(held || "").split(",").map((p) => p.trim()).filter(Boolean),
    types,
    isAdmin: !!(await player.isAdmin(target)),
  };
}

// ----------------------------------------------------------------- actions

interface Plan {
  /** What the action is ordered on: the player it changes, or the part of the server it touches. */
  key: string;
  run?: PanelRun;
  /** For an action with no chat command behind it, in place of `run`: does the work and says what to tell the admin. */
  direct?: () => Promise<{ ok: boolean; message: string }>;
  /** The player the answer is about, so their name reads as it is shown. */
  target?: string;
  /** Asked once it is this request's turn. An answer means things already stand as asked: nothing is run. */
  already?: () => string | null | Promise<string | null>;
  /** For a command that says nothing when it works: what to tell the admin, or null to pass its own words on. */
  answer?: (replies: string[]) => string | null;
}

interface PanelAction {
  /** The chat command (or admin packet) behind the control; none for one that does its own work (Plan.direct). */
  command?: string;
  /** That command's own rule. */
  allowed: Rule;
  /** Cannot be taken back: the panel asks first, and the request is refused here without that. */
  confirm?: boolean;
  /** The command's arguments from the request, or what is wrong with it. */
  plan(ctx: { actor: any; data: any }): Plan | string[] | Promise<Plan | string[]>;
}

const actorKey = (actor: any): string => `@actor:${actor.id}`;
/** A command that answers only when it refuses. */
const unlessRefused = (said: string) => (replies: string[]): string | null => (replies.length ? null : said);

/** A command that takes the player and nothing else. */
function onPlayer(command: string, allowed: Rule, confirm = false): PanelAction {
  return {
    command,
    allowed,
    confirm,
    plan: ({ data }) => {
      const target = targetOf(data);
      return target ? { key: target, target, run: { command, args: [target] } } : [NO_TARGET];
    },
  };
}

function ownSwitch(packet: "NOCLIP" | "STEALTH", flag: "isNoclip" | "isStealth", label: string): PanelAction {
  return {
    command: packet,
    allowed: isAdmin,
    plan: ({ actor, data }) => {
      if (typeof data?.enabled !== "boolean") return [`${label} must be on or off.`];
      const wanted: boolean = data.enabled;
      const state = wanted ? "on" : "off";
      return {
        key: actorKey(actor),
        run: { packet },
        already: () => (!!actor[flag] === wanted ? `${label} is already ${state}.` : null),
        answer: () => (!!actor[flag] === wanted ? `${label} is ${state}.` : null),
      };
    },
  };
}

/** One permission name, as /permission add and remove take them. */
function onePermission(mode: "ADD" | "REMOVE"): PanelAction["plan"] {
  return ({ data }) => {
    const target = targetOf(data);
    if (!target) return [NO_TARGET];
    const name = typeof data?.permission === "string" ? data.permission.trim() : "";
    if (!PERMISSION_NAME.test(name)) return ["Pick a permission."];
    return { key: target, target, run: { command: "PERMISSION", args: [mode, target, name] } };
  };
}

function itemAndAmount(data: any, max: number): { item: string; quantity: number } | string[] {
  const item = text(data?.item, 100);
  const quantity = wholeNumber(data?.quantity ?? 1, 1, max);
  const errors: string[] = [];
  if (!item) errors.push("Pick an item.");
  if (quantity === null) errors.push(`The amount must be a whole number from 1 to ${max}.`);
  return item && quantity !== null ? { item, quantity } : errors;
}

/** The numbers of one loot row, as /loottable and /spawnchest take them. */
function lootNumbers(data: any): { min: number; max: number; chance: number } | string[] {
  const min = wholeNumber(data?.min, 1, DROP_MAX);
  const max = wholeNumber(data?.max, 1, DROP_MAX);
  const chance = typeof data?.chance === "number" && data.chance >= 0 && data.chance <= 100 ? data.chance : null;
  const errors: string[] = [];
  if (min === null || max === null) errors.push(`Amounts must be whole numbers from 1 to ${DROP_MAX}.`);
  else if (min > max) errors.push("The smallest amount cannot be more than the largest.");
  if (chance === null) errors.push("The drop chance must be from 0 to 100.");
  return min !== null && max !== null && chance !== null && errors.length === 0 ? { min, max, chance } : errors;
}

const loot = (plan: (data: any) => string[] | { args: string[] }, confirm = false): PanelAction => ({
  command: "LOOTTABLE",
  allowed: holds("admin.loot", "admin.*"),
  confirm,
  plan: ({ data }) => {
    const built = plan(data);
    return Array.isArray(built) ? built : { key: LOOT_KEY, run: { command: "LOOTTABLE", args: built.args } };
  },
});

const QUALITY = /^[a-z_]{1,32}$/;

export const ACTIONS: Record<string, PanelAction> = {
  "self.noclip": ownSwitch("NOCLIP", "isNoclip", "Noclip"),
  "self.stealth": ownSwitch("STEALTH", "isStealth", "Stealth"),

  "player.summon": onPlayer("SUMMON", holds("admin.summon", "admin.*")),
  // /goto and /teleport ask for the summon permission.
  "player.goto": onPlayer("TELEPORT", holds("admin.summon", "admin.*")),
  "player.respawn": onPlayer("RESPAWN", holds("admin.respawn", "admin.*")),
  "player.revive": onPlayer("REVIVE", holds("admin.revive", "admin.*")),
  "player.kill": onPlayer("KILL", holds("admin.kill", "admin.*"), true),
  "player.kick": onPlayer("KICK", holds("admin.kick", "admin.*"), true),
  "player.ban": onPlayer("BAN", holds("admin.ban", "admin.*"), true),
  "player.unban": {
    command: "UNBAN",
    allowed: holds("admin.unban", "admin.*"),
    plan: async ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      // A name with no account is answered here, in the same words as every other player action.
      if (!(await player.findAccount(target))) return [NOT_FOUND];
      return {
        key: target,
        target,
        run: { command: "UNBAN", args: [target] },
        already: async () => (Number((await player.findAccount(target))?.banned) === 1 ? null : `${shown(target)} is not banned.`),
      };
    },
  },
  "player.mute": {
    command: "MUTE",
    allowed: holds("admin.mute", "admin.*"),
    plan: async ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      if (!(await player.findAccount(target))) return [NOT_FOUND];
      const asked = typeof data?.duration === "string" ? data.duration.trim().toLowerCase() : "";
      if (asked && parseDuration(asked) === null) {
        return ["A mute lasts a number and a unit, like 30m, 2h or 7d, or is left empty to last until lifted."];
      }
      const reason = data?.reason === undefined || data?.reason === "" ? "" : text(data.reason, NOTE_MAX);
      if (reason === null) return [`A reason is at most ${NOTE_MAX} characters.`];
      return { key: target, target, run: { command: "MUTE", args: [target, asked || "permanent", ...(reason ? [reason] : [])] } };
    },
  },
  "player.unmute": onPlayer("UNMUTE", holds("admin.unmute", "admin.*")),
  "report.resolve": {
    command: "REPORTS",
    allowed: handlesReports,
    plan: ({ data }) => {
      const id = wholeNumber(data?.id, 1, Number.MAX_SAFE_INTEGER);
      if (id === null) return ["Pick a report first."];
      const note = data?.note === undefined || data?.note === "" ? "" : text(data.note, NOTE_MAX);
      if (note === null) return [`A note is at most ${NOTE_MAX} characters.`];
      return { key: REPORTS_KEY, run: { command: "REPORTS", args: ["resolve", String(id), ...(note ? [note] : [])] } };
    },
  },
  // Ends a listing for the seller: the item is mailed back and the deposit refunded. No chat command is behind it.
  auction_cancel: {
    allowed: canAuctions,
    confirm: true,
    plan: ({ actor, data }) => {
      const id = wholeNumber(data?.id, 1, Number.MAX_SAFE_INTEGER);
      if (id === null) return ["Pick an auction first."];
      return {
        key: `@auction:${id}`,
        direct: async () => {
          const listing = await auctions.get(id);
          const cancelled = await auctions.cancel(String(actor.username), id, { staff: true });
          // The seller is told of the mail, as a cancel at an auctioneer tells them.
          if (cancelled.ok && listing) {
            await bridge?.mailNotice?.(listing.seller).catch((error) => log.warn(`[Auctions] The seller of auction ${id} could not be told: ${error}`));
          }
          return cancelled;
        },
      };
    },
  },
  "player.admin": {
    command: "ADMIN",
    allowed: holds("server.admin", "server.*"),
    confirm: true,
    plan: async ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      if (typeof data?.admin !== "boolean") return ["Admin must be on or off."];
      // A name with no account is answered here, before the role is read.
      if (!(await player.findAccount(target))) return [NOT_FOUND];
      const wanted: boolean = data.admin;
      return {
        key: target,
        target,
        run: { command: "ADMIN", args: [target] },
        // /admin flips the role: it is only run when that lands on what was asked for.
        already: async () => ((await player.isAdmin(target)) === wanted ? `${shown(target)} is ${wanted ? "already an admin" : "not an admin"}.` : null),
      };
    },
  },
  "player.give": {
    command: "GIVE",
    allowed: holds("admin.items", "admin.*"),
    plan: ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      const given = itemAndAmount(data, GIVE_MAX);
      if (Array.isArray(given)) return given;
      return { key: target, target, run: { command: "GIVE", args: [target, given.item, String(given.quantity)] } };
    },
  },

  "permission.add": { command: "PERMISSION", allowed: permissionMode("permission.add", "permission.*"), confirm: true, plan: onePermission("ADD") },
  "permission.remove": { command: "PERMISSION", allowed: permissionMode("permission.remove", "permission.*"), confirm: true, plan: onePermission("REMOVE") },
  "permission.set": {
    command: "PERMISSION",
    allowed: permissionMode("permission.add", "permission.*"),
    confirm: true,
    plan: ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      if (!Array.isArray(data?.permissions)) return ["No permissions were given."];
      const names = [...new Set((data.permissions as unknown[]).map((p) => String(p).trim()))];
      // /permission set has no way to say "none": that is what clear is for.
      if (names.length === 0) return ["Use Clear all to take every permission away."];
      if (names.some((name) => !PERMISSION_NAME.test(name))) return ["One of those is not a permission."];
      if (names.join(",").length > PERMISSIONS_MAX) return ["That is more permissions than one player can hold."];
      return { key: target, target, run: { command: "PERMISSION", args: ["SET", target, names.join(",")] } };
    },
  },
  "permission.clear": {
    command: "PERMISSION",
    allowed: permissionMode("permission.remove", "permission.*"),
    confirm: true,
    plan: ({ data }) => {
      const target = targetOf(data);
      return target ? { key: target, target, run: { command: "PERMISSION", args: ["CLEAR", target] } } : [NO_TARGET];
    },
  },

  "server.broadcast": {
    command: "BROADCAST",
    allowed: holds("server.notify", "server.*"),
    plan: ({ data }) => {
      const audience = String(data?.audience ?? "").toUpperCase();
      if (!AUDIENCES.includes(audience)) return ["Pick who the message is for."];
      const message = text(data?.message, BROADCAST_MAX);
      if (!message) return [`Type a message of up to ${BROADCAST_MAX} characters.`];
      return {
        key: SERVER_KEY,
        run: { command: "BROADCAST", args: [audience, message] },
        // The admin is one of the players it went to: getting it back is the proof it was sent.
        answer: (replies) => (replies.includes(message) ? "Message sent." : null),
      };
    },
  },
  "server.whitelist.on": whitelistSwitch(true),
  "server.whitelist.off": whitelistSwitch(false),
  "server.whitelist.add": whitelist("add"),
  "server.whitelist.remove": whitelist("remove"),
  "server.subscription.lock": subscriptionLock(true),
  "server.subscription.unlock": subscriptionLock(false),
  // On or off as a whole, apart from the keys: off, nobody is locked and no new subscription is taken.
  "server.subscription.mode": {
    allowed: canSubscriptions,
    plan: ({ actor, data }) => {
      if (data?.on !== true && data?.on !== false) return ["Pick on or off."];
      return { key: SERVER_KEY, direct: () => setSubscriptionMode(data.on === true, lower(actor.username)).then((r) => ({ ok: r.success, message: r.message })) };
    },
  },
  "player.subscription.grant": {
    allowed: canSubscriptions,
    plan: ({ data }) => {
      const target = targetOf(data);
      if (!target) return [NO_TARGET];
      // ms since the epoch, or null for one with no end date
      const ends = data?.ends === null ? null : wholeNumber(data?.ends, 1, Number.MAX_SAFE_INTEGER);
      if (ends === null && data?.ends !== null) return ["Pick an end date, or no end date."];
      return { key: target, target, direct: () => grantSubscription(target, ends).then((r) => ({ ok: r.success, message: r.message })) };
    },
  },
  "player.subscription.revoke": {
    allowed: canSubscriptions,
    confirm: true,
    plan: ({ data }) => {
      const target = targetOf(data);
      return target ? { key: target, target, direct: () => revokeSubscription(target).then((r) => ({ ok: r.success, message: r.message })) } : [NO_TARGET];
    },
  },
  "server.stripe.save": {
    allowed: canStripe,
    plan: ({ actor, data }) => ({
      key: STRIPE_KEY,
      direct: () => saveStripeSettings({ secretKey: data?.secretKey, webhookSecret: data?.webhookSecret, priceId: data?.priceId }, lower(actor.username))
        .then((r) => ({ ok: r.success, message: r.message })),
    }),
  },
  "server.stripe.clear": {
    allowed: canStripe,
    confirm: true,
    plan: ({ actor }) => ({ key: STRIPE_KEY, direct: () => clearStripeSettings(lower(actor.username)).then((r) => ({ ok: r.success, message: r.message })) }),
  },
  "server.restart": {
    command: "RESTART",
    allowed: holds("server.restart", "server.*"),
    confirm: true,
    plan: () => ({
      key: SERVER_KEY,
      run: { command: "RESTART", args: [] },
      // /restart starts the countdown or stops it, whichever is not the case: it is only run when that starts one.
      already: () => (bridge?.restartScheduled() ? "A restart is already scheduled." : null),
      answer: () => (bridge?.restartScheduled() ? "A restart is scheduled in 15 minutes. Players see the countdown." : null),
    }),
  },
  "server.restart.cancel": {
    command: "RESTART",
    allowed: holds("server.restart", "server.*"),
    plan: () => ({
      key: SERVER_KEY,
      run: { command: "RESTART", args: [] },
      already: () => (bridge?.restartScheduled() ? null : "No restart is scheduled."),
      answer: () => (bridge?.restartScheduled() ? null : "The restart was cancelled. Players have been told."),
    }),
  },
  "server.shutdown": {
    command: "SHUTDOWN",
    allowed: holds("server.shutdown", "server.*"),
    confirm: true,
    plan: () => ({ key: SERVER_KEY, run: { command: "SHUTDOWN", args: [] } }),
  },

  "world.reloadmap": {
    command: "RELOADMAP",
    allowed: holds("admin.reloadmap", "admin.*"),
    plan: ({ data }) => {
      const map = mapOf(data);
      return map ? { key: SERVER_KEY, run: { command: "RELOADMAP", args: [map] } } : ["Pick a map."];
    },
  },
  "world.warp": {
    command: "WARP",
    allowed: holds("admin.warp", "admin.*"),
    plan: ({ actor, data }) => {
      const map = mapOf(data);
      return map ? { key: actorKey(actor), run: { command: "WARP", args: [map] }, answer: unlessRefused(`Warped to ${map}.`) } : ["Pick a map."];
    },
  },
  "world.weather": {
    command: "WEATHER",
    allowed: holds("admin.weather", "admin.*"),
    plan: ({ data }) => {
      const weather = lower(text(data?.weather, 64));
      return weather ? { key: SERVER_KEY, run: { command: "WEATHER", args: [weather] } } : ["Pick a weather."];
    },
  },

  "item.drop": {
    command: "DROP",
    allowed: holds("admin.items", "admin.*"),
    plan: ({ actor, data }) => {
      const dropped = itemAndAmount(data, DROP_MAX);
      if (Array.isArray(dropped)) return dropped;
      return { key: actorKey(actor), run: { command: "DROP", args: [dropped.item, String(dropped.quantity)] } };
    },
  },
  "chest.spawn": {
    command: "SPAWNCHEST",
    allowed: holds("admin.items", "admin.*"),
    plan: ({ actor, data }) => {
      const key = actorKey(actor);
      if (data?.table !== undefined) {
        const table = wholeNumber(data.table, 1, Number.MAX_SAFE_INTEGER);
        return table === null ? ["Pick a loot table."] : { key, run: { command: "SPAWNCHEST", args: ["table", String(table)] } };
      }
      const entries: unknown[] = Array.isArray(data?.entries) ? data.entries : [];
      if (entries.length === 0 || entries.length > CHEST_ENTRIES_MAX) return [`A chest holds 1 to ${CHEST_ENTRIES_MAX} kinds of item.`];
      const args = ["inline"];
      for (const entry of entries as any[]) {
        const item = text(entry?.item, 100);
        const numbers = lootNumbers(entry);
        if (!item) return ["Every row needs an item."];
        if (Array.isArray(numbers)) return numbers;
        args.push(item, String(numbers.min), String(numbers.max), String(numbers.chance));
      }
      return { key, run: { command: "SPAWNCHEST", args } };
    },
  },

  "loot.create": loot((data) => {
    const name = text(data?.name, 64);
    return name ? { args: ["create", name] } : ["Give the loot table a name."];
  }),
  "loot.delete": loot((data) => {
    const id = wholeNumber(data?.id, 1, Number.MAX_SAFE_INTEGER);
    return id === null ? ["Pick a loot table."] : { args: ["delete", String(id)] };
  }, true),
  "loot.additem": loot((data) => {
    const id = wholeNumber(data?.id, 1, Number.MAX_SAFE_INTEGER);
    const item = text(data?.item, 100);
    const numbers = lootNumbers(data);
    const quality = data?.quality === undefined ? "common" : String(data.quality);
    if (id === null) return ["Pick a loot table."];
    if (!item) return ["Pick an item."];
    if (Array.isArray(numbers)) return numbers;
    if (!QUALITY.test(quality)) return ["Pick a quality."];
    return { args: ["additem", String(id), item, String(numbers.min), String(numbers.max), String(numbers.chance), quality] };
  }),
  "loot.removeitem": loot((data) => {
    const id = wholeNumber(data?.itemId, 1, Number.MAX_SAFE_INTEGER);
    return id === null ? ["Pick a row of the loot table."] : { args: ["removeitem", String(id)] };
  }),
  "loot.updateitem": loot((data) => {
    const id = wholeNumber(data?.itemId, 1, Number.MAX_SAFE_INTEGER);
    const numbers = lootNumbers(data);
    const quality = data?.quality === undefined ? "common" : String(data.quality);
    if (id === null) return ["Pick a row of the loot table."];
    if (Array.isArray(numbers)) return numbers;
    if (!QUALITY.test(quality)) return ["Pick a quality."];
    return { args: ["updateitem", String(id), String(numbers.min), String(numbers.max), String(numbers.chance), quality] };
  }),
};

function whitelist(mode: "add" | "remove"): PanelAction {
  return {
    command: "WHITELIST",
    allowed: holds("admin.whitelist", "admin.*"),
    plan: ({ data }) => {
      const target = targetOf(data);
      return target ? { key: SERVER_KEY, target, run: { command: "WHITELIST", args: [mode, target] } } : ["Type a username."];
    },
  };
}

/** /whitelist on and off: the switch itself, which lasts until the server restarts. */
function whitelistSwitch(wanted: boolean): PanelAction {
  const state = wanted ? "on" : "off";
  return {
    command: "WHITELIST",
    allowed: holds("admin.whitelist", "admin.*"),
    plan: () => ({
      key: SERVER_KEY,
      run: { command: "WHITELIST", args: [state] },
      // Two admins, or a click on a page that is behind: it is only run when it changes something.
      already: () => (!!bridge?.status().whitelistEnabled === wanted ? `The whitelist is already ${state}.` : null),
    }),
  };
}

/** /subscription lock and unlock: one box of the subscriptions card. The lock is named by `data.id`. */
function subscriptionLock(wanted: boolean): PanelAction {
  const word = wanted ? "lock" : "unlock";
  return {
    command: "SUBSCRIPTION",
    allowed: holds("admin.subscription", "admin.*"),
    plan: ({ data }) => {
      const id = typeof data?.id === "string" ? data.id.trim() : "";
      if (!isLockId(id)) return ["Pick what to change."];
      // A box clicked on a page that is behind changes nothing: the command answers that it already stands so.
      return { key: SERVER_KEY, run: { command: "SUBSCRIPTION", args: [word, id] } };
    },
  };
}

/** A map name as /warp and /reloadmap compare it: lower case, without the file extension. */
function mapOf(data: any): string | null {
  const map = lower(normMap(text(data?.map, 100))).trim();
  return map && !/\s/.test(map) ? map : null;
}

/** The commands that write the player's name as stored: it is shown with its capital. */
function withShownName(replies: string[], target: string | undefined): string[] {
  if (!target) return replies;
  const name = new RegExp(`(^|[^A-Za-z0-9_])${target}(?![A-Za-z0-9_])`, "g");
  return replies.map((reply) => reply.replace(name, (_all, before: string) => before + shown(target)));
}

// ----------------------------------------------------------------- repeats

/** Request ids seen lately, by admin: `id of the connection:request id` to when it came in. */
const seen = new Map<string, number>();

function isRepeat(actor: any, requestId: string): boolean {
  const now = Date.now();
  for (const [key, at] of seen) {
    if (now - at > REPEAT_WINDOW_MS) seen.delete(key);
  }
  const key = `${actor.id}:${requestId}`;
  if (seen.has(key)) return true;
  seen.set(key, now);
  return false;
}

// ---------------------------------------------------------------- dispatch

export type PanelResult =
  | { kind: "data"; data: ControlPanelData }
  | { kind: "results"; data: ControlPanelResults }
  | { kind: "result"; data: ControlPanelResult };

export async function handlePanelPacket(actor: any, type: string, data: any, run: RunCommand): Promise<PanelResult> {
  const action = type === "CONTROL_PANEL_ACTION" ? String(data?.action ?? "") : type === "CONTROL_PANEL_QUERY" ? "query" : "load";
  const requestId = typeof data?.requestId === "string" && data.requestId ? data.requestId.slice(0, 64) : null;
  const result = (ok: boolean, said: string[], extra: Partial<ControlPanelResult> = {}): PanelResult =>
    ({ kind: "result", data: { ok, errors: ok ? [] : said, replies: ok ? said : [], action, requestId, ...extra } });
  const fail = (errors: string[]): PanelResult => result(false, errors);

  if (!canUsePanel(actor)) {
    log.warn(`[CONTROL_PANEL] ${actor?.username} was refused ${action}`);
    return result(false, [DENIED], { denied: true });
  }

  // The fresh state with an answer: the panel shows what the server has now.
  const fresh = async (): Promise<Partial<ControlPanelResult>> => {
    const state = await freshOrNull(() => buildData(actor, false), `[CONTROL_PANEL] the state after ${action}`);
    return state ? { data: state } : {};
  };

  try {
    if (type === "CONTROL_PANEL_LOAD") return { kind: "data", data: await buildData(actor, data?.full === true, sinceOf(data)) };
    if (type === "CONTROL_PANEL_QUERY") {
      const found = await lookUp(actor, data);
      return Array.isArray(found) ? fail(found) : { kind: "results", data: found };
    }
    if (type !== "CONTROL_PANEL_ACTION") return fail([`Unknown control panel request: ${type}`]);

    const definition = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
    if (!definition) return fail([`Unknown control panel action: ${action}`]);
    if (!requestId) return fail(["That request could not be told apart from a repeat, so it was not run."]);
    if (isRepeat(actor, requestId)) return result(false, [], { duplicate: true });

    if (!(await definition.allowed(actor))) {
      log.warn(`[CONTROL_PANEL] ${actor.username} was refused ${action}`);
      return fail([NOT_ALLOWED]);
    }
    if (definition.confirm && data?.confirm !== true) return fail([UNCONFIRMED]);

    const plan = await definition.plan({ actor, data });
    if (Array.isArray(plan)) return fail(plan);

    const carryOut = async (): Promise<PanelResult> => {
      let said: string[];
      try {
        const already = plan.already ? await plan.already() : null;
        if (already) return result(true, [already], await fresh());
        let replies: string[];
        if (plan.direct) {
          const done = await plan.direct();
          if (!done.ok) return fail([done.message]);
          replies = [done.message];
        } else {
          replies = await run(plan.run!, { awaitReply: !plan.answer });
        }
        const own = plan.answer ? plan.answer(replies) : null;
        said = own ? [own] : withShownName(replies, plan.target);
      } catch (error) {
        log.error(`[CONTROL_PANEL] ${action} by ${actor.username} failed: ${error}`);
        return fail(["That failed on the server."]);
      }
      if (said.length === 0) return fail([NO_ANSWER]);
      const details = { ...data };
      delete details.action;
      delete details.requestId;
      delete details.confirm;
      // (a secret is never logged, only that one was sent)
      for (const field of SECRET_FIELDS) if (field in details) details[field] = details[field] ? "(hidden)" : "";
      log.info(`[CONTROL_PANEL] ${actor.username} (${actor.id}) ran ${action}: ${JSON.stringify(details).slice(0, 300)}`);
      noteActivity(actor, action, plan.target, details, said);
      return result(true, said, await fresh());
    };

    const mine = actorKey(actor);
    return await oneAtATime(mine, () => (plan.key === mine ? carryOut() : oneAtATime(plan.key, carryOut)));
  } catch (error) {
    // A command runs inside carryOut, which answers for itself, so nothing has been run by here.
    log.error(`[CONTROL_PANEL] ${action} by ${actor?.username} failed: ${error}`);
    return fail([NOT_READ]);
  }
}
