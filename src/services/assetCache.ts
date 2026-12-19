import { sharedRedis } from "./redisclient";

type RedisValue = any;

const changeListeners = new Map<string, Set<(elsewhere: boolean) => void>>();
// Who wants to know of every write made through this process's cache, whatever its key.
const writeListeners = new Set<(key: string | null) => void>();

/** The listeners of `key` hear that it was written, here or (`elsewhere`) by another process. */
function heard(key: string, elsewhere = false): void {
  for (const listener of changeListeners.get(key) ?? []) {
    try {
      listener(elsewhere);
    } catch {
      // A listener must not undo a write.
    }
  }
}

function written(key: string | null): void {
  for (const listener of writeListeners) {
    try {
      listener(key);
    } catch {
      // A listener must not undo a write.
    }
  }
}

function changed(key: string): void {
  heard(key);
  written(key);
}

function changedAll(): void {
  for (const key of changeListeners.keys()) heard(key);
  written(null);
}

/** Calls `listener` with the key of each write made through this process's cache (null for a clear: every key). */
export function onWrite(listener: (key: string | null) => void): () => void {
  writeListeners.add(listener);
  return () => void writeListeners.delete(listener);
}

export function changedElsewhere(key: string | null): void {
  if (key === null) for (const each of changeListeners.keys()) heard(each, true);
  else heard(key, true);
}

const stampOf = (fullKey: string) => `{${fullKey}}#stamp`;

const digestOf = (text: string) => `${text.length}:${Bun.hash(text)}`;

/**
 * Values at least this long (the NPC and map lists run to a hundred megabytes) are kept parsed by the Redis cache: read
 * again whole on every get, each one held up every Redis command behind it on the shared connection for seconds.
 */
export const KEEP_PARSED_MIN = 64 * 1024;

interface CacheService {
  add(key: string, value: any): Promise<void>;
  get(key: string): Promise<any>;
  remove(key: string): Promise<void>;
  clear(): Promise<void>;
  list(): Promise<Record<string, RedisValue>>;
  addNested(key: string, nestedKey: string, value: RedisValue): Promise<void>;
  getNested(key: string, nestedKey: string): Promise<RedisValue>;
  removeNested(key: string, nestedKey: string): Promise<void>;
  /** Every entry of the hash at `key`, or null when there is none. */
  getNestedAll(key: string): Promise<Record<string, RedisValue> | null>;
  /** The hash at `key` made exactly `entries`, in one step: a reader sees the old hash or the new one, never a part. */
  replaceNested(key: string, entries: Array<[string, RedisValue]>): Promise<void>;
  set(key: string, value: any): Promise<void>;
  setNested(key: string, nestedKey: string, value: RedisValue): Promise<void>;
  getAll(): Promise<Record<string, RedisValue>>;
  close(): void;
  onChange(key: string, listener: (elsewhere: boolean) => void): void;
}

class MemoryCacheService implements CacheService {
  private cache = new Map<string, any>();
  private hashes = new Map<string, Map<string, any>>();
  private prefix: string;

  constructor(prefix = "asset:") {
    this.prefix = prefix;
  }

  private prefixed(key: string) {
    return `${this.prefix}${key}`;
  }

  async add(key: string, value: any): Promise<void> {
    this.cache.set(this.prefixed(key), value);
    changed(key);
  }

  async get(key: string): Promise<any> {
    return this.cache.get(this.prefixed(key)) ?? null;
  }

  async remove(key: string): Promise<void> {
    this.cache.delete(this.prefixed(key));
    this.hashes.delete(this.prefixed(key));
    changed(key);
  }

  async clear(): Promise<void> {
    const keysToDelete: string[] = [];
    for (const key of this.cache.keys()) {
      if (key.startsWith(this.prefix)) {
        keysToDelete.push(key);
      }
    }
    for (const key of keysToDelete) {
      this.cache.delete(key);
    }

    const hashesToDelete: string[] = [];
    for (const key of this.hashes.keys()) {
      if (key.startsWith(this.prefix)) {
        hashesToDelete.push(key);
      }
    }
    for (const key of hashesToDelete) {
      this.hashes.delete(key);
    }
    changedAll();
  }

  async list(): Promise<Record<string, RedisValue>> {
    const out: Record<string, RedisValue> = {};
    for (const [key, value] of this.cache.entries()) {
      if (key.startsWith(this.prefix)) {
        const shortKey = key.slice(this.prefix.length);
        out[shortKey] = value;
      }
    }
    return out;
  }

  async addNested(key: string, nestedKey: string, value: RedisValue): Promise<void> {
    const prefixedKey = this.prefixed(key);
    if (!this.hashes.has(prefixedKey)) {
      this.hashes.set(prefixedKey, new Map());
    }
    this.hashes.get(prefixedKey)!.set(nestedKey, value);
  }

  async getNested(key: string, nestedKey: string): Promise<RedisValue> {
    const prefixedKey = this.prefixed(key);
    const hash = this.hashes.get(prefixedKey);
    return hash?.get(nestedKey) ?? undefined;
  }

  async removeNested(key: string, nestedKey: string): Promise<void> {
    const prefixedKey = this.prefixed(key);
    const hash = this.hashes.get(prefixedKey);
    if (hash) {
      hash.delete(nestedKey);
    }
  }

  async getNestedAll(key: string): Promise<Record<string, RedisValue> | null> {
    const hash = this.hashes.get(this.prefixed(key));
    return hash && hash.size > 0 ? Object.fromEntries(hash) : null;
  }

  async replaceNested(key: string, entries: Array<[string, RedisValue]>): Promise<void> {
    this.hashes.set(this.prefixed(key), new Map(entries));
  }

  async set(key: string, value: any): Promise<void> {
    await this.add(key, value);
  }

  async setNested(key: string, nestedKey: string, value: RedisValue): Promise<void> {
    await this.addNested(key, nestedKey, value);
  }

  async getAll(): Promise<Record<string, RedisValue>> {
    return await this.list();
  }

  close(): void {
    this.cache.clear();
    this.hashes.clear();
  }

  onChange(key: string, listener: (elsewhere: boolean) => void): void {
    (changeListeners.get(key) ?? changeListeners.set(key, new Set()).get(key)!).add(listener);
  }
}

export class RedisCacheService implements CacheService {
  private client: any;
  private prefix: string;
  /** Large values read here, parsed, with the stamp they were read under (see get). */
  private kept = new Map<string, { stamp: string; length: number; value: any }>();
  /**
   * Counts writes made here, per key and (a clear) for all: a read that began before a write of its key does not hold
   * what it read. Per key: a hundred-megabyte read outlasts many writes of other keys, and would never be held.
   */
  private writesOf = new Map<string, number>();
  private allWrites = 0;
  /** The whole read of each key under way, shared by every get that asks while it runs (with its write count). */
  private reading = new Map<string, { generation: string; value: Promise<any> }>();

  constructor(prefix = "asset:", client: any = sharedRedis()) {
    this.prefix = prefix;
    // Not Bun's `redis` singleton: that one stops reconnecting after a long outage (services/redisclient.ts).
    this.client = client;
  }

  private prefixed(key: string) {
    return `${this.prefix}${key}`;
  }

  /**
   * JSON text parsed, with the Buffers in it (JSON.stringify writes them as {"type":"Buffer","data":[...]}) made Buffers
   * again. Text with no Buffer is not gone over a second time: making them again copies every object, which for the
   * largest lists (the npcs list is well over 100 MB) held the loop for most of a second on every read.
   */
  private revive(text: string): any {
    const parsed = JSON.parse(text);
    return text.includes('"Buffer"') ? this.reconstructBuffers(parsed) : parsed;
  }

  private reconstructBuffers(obj: any, depth: number = 0): any {
    if (!obj || typeof obj !== 'object') return obj;

    if (obj.type === 'Buffer' && Array.isArray(obj.data)) {
      return Buffer.from(obj.data);
    }

    if (Array.isArray(obj)) {
      return obj.map(item => this.reconstructBuffers(item, depth + 1));
    }

    const result: any = {};
    for (const key in obj) {
      if (Object.prototype.hasOwnProperty.call(obj, key)) {
        result[key] = this.reconstructBuffers(obj[key], depth + 1);
      }
    }
    return result;
  }

  private async safeSend<T = any>(cmd: string, args: string[]): Promise<T> {
    const key = args[0];
    try {
      return await this.client.send(cmd, args);
    } catch (e: any) {
      let type: string | null = null;
      try {
        type = await this.client.send("TYPE", [key]);
      } catch {
        type = "unknown";
      }

      console.error(
        `[RedisDebug] ERROR on ${cmd} ${args.join(" ")} | key=${key} | type=${type}`
      );
      console.error(new Error("[RedisDebug] stack trace").stack);
      throw e;
    }
  }

  /**
   * A command on the hash at `key`. A key that holds something else is deleted and the command sent again. A TYPE
   * before every command used to check this; now it is done only when Redis answers WRONGTYPE. Per-player rows go
   * through here (services/datacache.ts): a login sends sixty of these, and a TYPE each was half its round trips.
   */
  private async hashSend<T = any>(cmd: string, key: string, rest: string[]): Promise<T> {
    const full = this.prefixed(key);
    try {
      return await this.client.send(cmd, [full, ...rest]);
    } catch (error: any) {
      if (!String(error?.message ?? error).includes("WRONGTYPE")) throw error;
      this.forget(full);
      await this.safeSend("DEL", [full]);
      return await this.safeSend<T>(cmd, [full, ...rest]);
    }
  }

  async add(key: string, value: any) {
    const data = typeof value === "string" ? value : JSON.stringify(value);
    this.forget(this.prefixed(key));
    await this.client.send("MSET", [this.prefixed(key), data, stampOf(this.prefixed(key)), digestOf(data)]);
    this.forget(this.prefixed(key));
    changed(key);
  }

  /** Drops what is held for `full` (every key when null), and marks reads under way as too old to be held. */
  private forget(full: string | null): void {
    if (full === null) {
      this.allWrites++;
      this.kept.clear();
    } else {
      this.writesOf.set(full, (this.writesOf.get(full) ?? 0) + 1);
      this.kept.delete(full);
    }
  }

  private generationOf(full: string): string {
    return `${this.allWrites}:${this.writesOf.get(full) ?? 0}`;
  }

  async get(key: string) {
    const full = this.prefixed(key);
    // A large value held here parsed: only its stamp is read, and the value again only once another write changed it.
    const held = this.kept.get(full);
    if (held) {
      // Its length too: a write that kept no stamp still shows in it (as getIfChanged reads it).
      const [stamp, length] = await Promise.all([this.client.get(stampOf(full)), this.client.send("STRLEN", [full])]);
      if (stamp === held.stamp && Number(length) === held.length && this.kept.get(full) === held) return held.value;
      if (this.kept.get(full) === held) this.kept.delete(full);
    }
    // One whole read at a time per key: the gets that ask while it runs (a crowd logging in) share it.
    const generation = this.generationOf(full);
    const flight = this.reading.get(full);
    if (flight && flight.generation === generation) return flight.value;
    const value = this.readWhole(full, generation).finally(() => {
      if (this.reading.get(full)?.value === value) this.reading.delete(full);
    });
    this.reading.set(full, { generation, value });
    return value;
  }

  /** Reads `full` whole and parses it; a large value is held, unless its key was written here while it was read. */
  private async readWhole(full: string, generation: string): Promise<any> {
    // The value and its stamp together: MSET wrote them together (add), so the stamp is the one of this text.
    const [data, stamp] = (await this.client.send("MGET", [full, stampOf(full)])) as [string | null, string | null];
    if (!data) return null;
    let value: any;
    try {
      value = this.revive(data);
    } catch {
      return data;
    }
    if (stamp && data.length >= KEEP_PARSED_MIN && generation === this.generationOf(full)) this.kept.set(full, { stamp, length: data.length, value });
    return value;
  }

  async getIfChanged(key: string, digest: string | null): Promise<{ digest: string; same: boolean; value?: any }> {
    const [stamp, length] = await Promise.all([
      this.client.get(stampOf(this.prefixed(key))),
      this.client.send("STRLEN", [this.prefixed(key)]),
    ]);
    let now: string;
    let data: string | null;
    if (stamp) {
      now = `${stamp}:${length}`;
      if (now === digest) return { digest: now, same: true };
      data = await this.client.get(this.prefixed(key));
    } else {
      // A value written without a stamp: its text is hashed.
      data = await this.client.get(this.prefixed(key));
      now = data ? digestOf(data) : "";
      if (now === digest) return { digest: now, same: true };
    }
    if (!data) return { digest: now, same: false, value: null };
    let value: any;
    try {
      value = this.revive(data);
    } catch {
      value = data;
    }
    return { digest: now, same: false, value };
  }

  async remove(key: string): Promise<void> {
    this.forget(this.prefixed(key));
    await this.safeSend("DEL", [this.prefixed(key), stampOf(this.prefixed(key))]);
    this.forget(this.prefixed(key));
    changed(key);
  }

  async clear(): Promise<void> {
    const pattern = this.prefix + "*";
    this.forget(null);
    const keys = (await this.safeSend<string[]>("KEYS", [pattern])) ?? [];
    if (keys.length === 0) return;

    const chunkSize = 500;
    for (let i = 0; i < keys.length; i += chunkSize) {
      const chunk = keys.slice(i, i + chunkSize);
      await this.safeSend("DEL", [...chunk, ...chunk.map(stampOf)]);
    }
    changedAll();
  }

  async list(): Promise<Record<string, RedisValue>> {
    const pattern = this.prefix + "*";
    const keys = (await this.safeSend<string[]>("KEYS", [pattern])) ?? [];
    const out: Record<string, RedisValue> = {};
    if (keys.length === 0) return out;

    const stringKeys: string[] = [];
    for (const k of keys) {
      const type = await this.safeSend("TYPE", [k]);
      if (type === "string") stringKeys.push(k);
    }

    const values = (await this.safeSend<(string | null)[]>("MGET", stringKeys)) ?? [];
    for (let i = 0; i < stringKeys.length; i++) {
      const shortKey = stringKeys[i].slice(this.prefix.length);
      if (values[i] === null) {
        out[shortKey] = undefined;
      } else {
        out[shortKey] = this.revive(values[i] as string);
      }
    }
    return out;
  }

  async addNested(key: string, nestedKey: string, value: RedisValue): Promise<void> {
    await this.hashSend("HSET", key, [nestedKey, JSON.stringify(value)]);
  }

  async getNested(key: string, nestedKey: string): Promise<RedisValue> {
    const raw = await this.hashSend<string | null>("HGET", key, [nestedKey]);
    if (raw === null) return undefined;
    return this.revive(raw);
  }

  async removeNested(key: string, nestedKey: string): Promise<void> {
    await this.hashSend("HDEL", key, [nestedKey]);
  }

  async getNestedAll(key: string): Promise<Record<string, RedisValue> | null> {
    const raw = await this.hashSend<Record<string, string> | string[] | null>("HGETALL", key, []);
    const pairs: Array<[string, string]> = Array.isArray(raw)
      ? Array.from({ length: Math.floor(raw.length / 2) }, (_, i) => [raw[i * 2]!, raw[i * 2 + 1]!])
      : Object.entries(raw ?? {});
    if (pairs.length === 0) return null;
    const out: Record<string, RedisValue> = {};
    for (const [field, text] of pairs) out[field] = this.revive(text);
    return out;
  }

  async replaceNested(key: string, entries: Array<[string, RedisValue]>): Promise<void> {
    const full = this.prefixed(key);
    if (entries.length === 0) {
      await this.safeSend("DEL", [full]);
      return;
    }
    // Built aside and renamed over the old one: RENAME is one step, so nobody reads a hash half written.
    const building = `${full}#building:${process.pid}:${Math.random().toString(36).slice(2)}`;
    try {
      for (let at = 0; at < entries.length; at += 500) {
        const args: string[] = [building];
        for (const [field, value] of entries.slice(at, at + 500)) args.push(field, JSON.stringify(value));
        await this.safeSend("HSET", args);
      }
      this.forget(full);
      await this.safeSend("RENAME", [building, full]);
    } catch (error) {
      await this.client.send("DEL", [building]).catch(() => {});
      throw error;
    }
  }

  async set(key: string, value: any) {
    await this.add(key, value);
  }

  async setNested(key: string, nestedKey: string, value: RedisValue): Promise<void> {
    await this.addNested(key, nestedKey, value);
  }

  close(): void {
    if (typeof (this.client as any).close === "function") {
      (this.client as any).close();
    }
  }

  onChange(key: string, listener: (elsewhere: boolean) => void): void {
    (changeListeners.get(key) ?? changeListeners.set(key, new Set()).get(key)!).add(listener);
  }

  async getAll(): Promise<Record<string, RedisValue>> {
    return await this.list();
  }
}

const cacheType = process.env.CACHE?.toLowerCase() || "memory";
const assetCache: CacheService = cacheType === "redis"
  ? new RedisCacheService()
  : new MemoryCacheService();

export default assetCache;