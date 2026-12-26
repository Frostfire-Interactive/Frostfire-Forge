import { packetManager } from "../socket/packet_manager";
import playerCache from "../services/playermanager";
import { modifierFlag } from "./modifiers";
import subclasses, { type SubclassResource } from "./subclasses";

// What a subclass fills with its spells and spends on others (the resource of the subclass editor). Kept while the
// character is in the world; it starts empty at each login.

interface Held { value: number; lostAt: number; resource: string }

const held = new Map<string, Held>();
const DECAY_CHECK_MS = 500;
let timer: ReturnType<typeof setInterval> | null = null;

/** Told whether a player holds all they can, at each change and while they do; set by spellextras.ts. */
let onResource: ((player: any, resource: string, full: boolean) => void) | null = null;
export const setOnResource = (fn: typeof onResource): void => { onResource = fn; };

const keyOf = (player: any) => String(player?.username ?? "").toLowerCase();

export const resourceOf = (player: any): SubclassResource | null => subclasses.held(player)?.resource ?? null;

export function resourceValue(player: any): number {
  const resource = resourceOf(player);
  const now = held.get(keyOf(player));
  return resource && now && now.resource === resource.name ? Math.min(now.value, resource.max) : 0;
}

/** Shows the player what they have of it, or that they have none to fill. */
export function sendResource(player: any): void {
  if (player?.wt?.readyState !== 1) return;
  const resource = resourceOf(player);
  const packets = packetManager.resource(resource ? { name: resource.name, value: resourceValue(player), max: resource.max, color: resource.color } : null);
  try { for (const p of packets) player.wt.send(p); } catch { /* closing */ }
}

function set(player: any, value: number): void {
  const resource = resourceOf(player);
  const key = keyOf(player);
  if (!resource || !key) return;
  const next = Math.max(0, Math.min(resource.max, Math.floor(value)));
  const before = resourceValue(player);
  if (next > 0) held.set(key, { value: next, lostAt: Date.now(), resource: resource.name });
  else held.delete(key);
  if (next !== before) {
    sendResource(player);
    onResource?.(player, resource.name, next >= resource.max);
  }
  if (held.size > 0 && !timer) {
    timer = setInterval(() => decay(Date.now()), DECAY_CHECK_MS);
    timer.unref?.();
  }
}

export function gainResource(player: any, amount: number): void {
  if (amount > 0) set(player, resourceValue(player) + amount);
}

/** Takes all of it, or none while something keeps it. How much there was. */
export function spendResource(player: any): number {
  const spent = resourceValue(player);
  if (spent > 0 && !modifierFlag(player, "keep_resource")) set(player, 0);
  return spent;
}

export function dropResource(player: any): void {
  held.delete(keyOf(player));
}

/** Outside combat it runs down, one at a time. */
export function decay(now: number): void {
  for (const [key, state] of held) {
    const player = (playerCache as any).getByUsername?.(key);
    const resource = resourceOf(player);
    if (!player || !resource || resource.name !== state.resource) { held.delete(key); continue; }
    if (state.value >= resource.max) onResource?.(player, resource.name, true);
    if (player.combat || !resource.decaySeconds || modifierFlag(player, "keep_resource")) { state.lostAt = now; continue; }
    if (now - state.lostAt >= resource.decaySeconds * 1000) set(player, state.value - 1);
  }
  if (held.size === 0 && timer) {
    clearInterval(timer);
    timer = null;
  }
}
