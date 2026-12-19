import { describe, expect, test } from "bun:test";
import { KEEP_PARSED_MIN, RedisCacheService } from "../services/assetCache";

// A Redis stand-in: string keys only, and a log of the values read whole (GET of a value key).
function fakeRedis() {
  const data = new Map<string, string>();
  const hashes = new Map<string, Map<string, string>>();
  const reads: string[] = [];
  const sent: string[] = [];
  return {
    data,
    reads,
    sent,
    async get(key: string) {
      if (!key.endsWith("#stamp")) reads.push(key);
      return data.get(key) ?? null;
    },
    async set(key: string, value: string) {
      data.set(key, value);
    },
    async send(cmd: string, args: string[]) {
      switch (cmd) {
        case "MSET":
          for (let i = 0; i < args.length; i += 2) data.set(args[i]!, args[i + 1]!);
          return "OK";
        case "MGET":
          for (const k of args) if (!k.endsWith("#stamp")) reads.push(k);
          return args.map((k) => data.get(k) ?? null);
        case "STRLEN":
          return data.get(args[0]!)?.length ?? 0;
        case "DEL":
          return args.filter((k) => data.delete(k) || hashes.delete(k)).length;
        case "TYPE":
          sent.push(cmd);
          return data.has(args[0]!) ? "string" : hashes.has(args[0]!) ? "hash" : "none";
        case "HSET":
        case "HGET":
        case "HDEL": {
          sent.push(cmd);
          if (data.has(args[0]!)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
          const h = hashes.get(args[0]!) ?? hashes.set(args[0]!, new Map()).get(args[0]!)!;
          if (cmd === "HSET") { for (let i = 1; i + 1 < args.length; i += 2) h.set(args[i]!, args[i + 1]!); return 1; }
          if (cmd === "HGET") return h.get(args[1]!) ?? null;
          return h.delete(args[1]!) ? 1 : 0;
        }
        case "HGETALL": {
          sent.push(cmd);
          if (data.has(args[0]!)) throw new Error("WRONGTYPE Operation against a key holding the wrong kind of value");
          return Object.fromEntries(hashes.get(args[0]!) ?? []);
        }
        case "RENAME": {
          sent.push(cmd);
          const moved = hashes.get(args[0]!);
          if (!moved) throw new Error("ERR no such key");
          hashes.delete(args[0]!);
          data.delete(args[1]!);
          hashes.set(args[1]!, moved);
          return "OK";
        }
        case "KEYS": {
          const prefix = args[0]!.replace(/\*$/, "");
          return [...data.keys()].filter((k) => k.startsWith(prefix));
        }
        default:
          throw new Error(`unexpected ${cmd}`);
      }
    },
  };
}

describe("RedisCacheService.getIfChanged", () => {
  test("an unchanged value is not read again", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", [{ id: 1, hp: 100 }]);
    const first = await cache.getIfChanged("npcs", null);
    expect(first.same).toBe(false);
    expect(first.value).toEqual([{ id: 1, hp: 100 }]);
    redis.reads.length = 0;
    const again = await cache.getIfChanged("npcs", first.digest);
    expect(again.same).toBe(true);
    expect(redis.reads).toEqual([]);
  });

  test("writing the same value again is not read again", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", [{ id: 1, hp: 100 }]);
    const first = await cache.getIfChanged("npcs", null);
    await cache.add("npcs", [{ id: 1, hp: 100 }]);
    redis.reads.length = 0;
    const again = await cache.getIfChanged("npcs", first.digest);
    expect(again.same).toBe(true);
    expect(redis.reads).toEqual([]);
  });

  test("a write of the same length is seen", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", [{ id: 1, hp: 100 }]);
    const first = await cache.getIfChanged("npcs", null);
    await cache.add("npcs", [{ id: 1, hp: 200 }]);
    const next = await cache.getIfChanged("npcs", first.digest);
    expect(next.same).toBe(false);
    expect(next.value).toEqual([{ id: 1, hp: 200 }]);
  });

  test("a write that kept no stamp is seen when its length differs", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", [{ id: 1 }]);
    const first = await cache.getIfChanged("npcs", null);
    await redis.set("asset:npcs", JSON.stringify([{ id: 1 }, { id: 2 }]));
    const next = await cache.getIfChanged("npcs", first.digest);
    expect(next.same).toBe(false);
    expect(next.value).toEqual([{ id: 1 }, { id: 2 }]);
  });

  test("a value without a stamp is compared by its text", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await redis.set("asset:spells", JSON.stringify([{ id: 7 }]));
    const first = await cache.getIfChanged("spells", null);
    expect(first.value).toEqual([{ id: 7 }]);
    expect((await cache.getIfChanged("spells", first.digest)).same).toBe(true);
    await redis.set("asset:spells", JSON.stringify([{ id: 8 }]));
    const next = await cache.getIfChanged("spells", first.digest);
    expect(next.same).toBe(false);
    expect(next.value).toEqual([{ id: 8 }]);
  });

  test("remove and clear drop the stamps with the values", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", [{ id: 1 }]);
    await cache.add("spells", [{ id: 2 }]);
    const held = await cache.getIfChanged("npcs", null);
    await cache.remove("npcs");
    const gone = await cache.getIfChanged("npcs", held.digest);
    expect(gone.same).toBe(false);
    expect(gone.value).toBeNull();
    await cache.clear();
    expect([...redis.data.keys()]).toEqual([]);
  });
});

// A list long enough to be kept parsed (KEEP_PARSED_MIN).
const big = (hp: number) => Array.from({ length: Math.ceil(KEEP_PARSED_MIN / 10) }, (_, id) => ({ id, hp }));

describe("RedisCacheService.get of a large value", () => {
  test("is read whole once, then only its stamp is read", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await redis.send("MSET", ["asset:npcs", JSON.stringify(big(1)), "{asset:npcs}#stamp", "x"]);
    const first = await cache.get("npcs");
    expect(first[0]).toEqual({ id: 0, hp: 1 });
    redis.reads.length = 0;
    expect(await cache.get("npcs")).toBe(first);
    expect(redis.reads).toEqual([]);
  });

  test("a write here or elsewhere is read again", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    const other = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    await cache.get("npcs");
    await cache.add("npcs", big(2));
    expect((await cache.get("npcs"))[0].hp).toBe(2);
    await other.add("npcs", big(3));
    expect((await cache.get("npcs"))[0].hp).toBe(3);
  });

  test("a write that kept no stamp is seen when its length differs", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    await cache.get("npcs");
    await redis.set("asset:npcs", JSON.stringify(big(10)));
    expect((await cache.get("npcs"))[0].hp).toBe(10);
  });

  test("remove and clear are seen", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    await cache.get("npcs");
    await cache.remove("npcs");
    expect(await cache.get("npcs")).toBeNull();
    await cache.add("npcs", big(1));
    await cache.get("npcs");
    await cache.clear();
    expect(await cache.get("npcs")).toBeNull();
  });

  test("gets asked together share one whole read", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    redis.reads.length = 0;
    const [a, b, c] = await Promise.all([cache.get("npcs"), cache.get("npcs"), cache.get("npcs")]);
    expect(redis.reads).toEqual(["asset:npcs"]);
    expect(b).toBe(a);
    expect(c).toBe(a);
  });

  test("a write of another key while it is read still leaves it held", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    const reading = cache.get("npcs");
    await cache.add("worlds", [{ name: "overworld" }]);
    const first = await reading;
    redis.reads.length = 0;
    expect(await cache.get("npcs")).toBe(first);
    expect(redis.reads).toEqual([]);
  });

  test("a write of the key while it is read is not held, and a get after it reads the new value", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("npcs", big(1));
    const reading = cache.get("npcs");
    await cache.add("npcs", big(2));
    const after = cache.get("npcs");
    expect((await reading)[0].hp).toBe(1);
    expect((await after)[0].hp).toBe(2);
  });

  test("a small value is read whole every time", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.add("worlds", [{ name: "overworld", players: 1 }]);
    await cache.get("worlds");
    redis.reads.length = 0;
    await cache.get("worlds");
    expect(redis.reads).toEqual(["asset:worlds"]);
  });
});

describe("RedisCacheService rows in a hash", () => {
  test("are written, read and dropped one command each, without a TYPE first", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.setNested("rows:bags", "hero", { v: { slots: 4 } });
    expect(await cache.getNested("rows:bags", "hero")).toEqual({ v: { slots: 4 } });
    await cache.removeNested("rows:bags", "hero");
    expect(await cache.getNested("rows:bags", "hero")).toBeUndefined();
    expect(redis.sent).toEqual(["HSET", "HGET", "HDEL", "HGET"]);
  });

  test("a key holding something else is deleted and the command sent again", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    redis.data.set("asset:rows:bags", "old text");
    await cache.setNested("rows:bags", "hero", { v: 1 });
    expect(await cache.getNested("rows:bags", "hero")).toEqual({ v: 1 });
    expect(redis.data.has("asset:rows:bags")).toBe(false);
  });
});

describe("RedisCacheService whole hashes", () => {
  test("a hash is replaced in one step: built aside, then renamed over the old one", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.setNested("rows:names", "old", { id: 0 });
    await cache.replaceNested("rows:names", [["alice", { id: 1 }], ["bob", { id: 2 }]]);
    expect(await cache.getNestedAll("rows:names")).toEqual({ alice: { id: 1 }, bob: { id: 2 } });
    expect(redis.sent.slice(-3)).toEqual(["HSET", "RENAME", "HGETALL"]);
    expect([...redis.data.keys()].some((k) => k.includes("#building"))).toBe(false);
  });

  test("a large hash is written in parts", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    const entries = Array.from({ length: 1200 }, (_, i) => [`n${i}`, { id: i }] as [string, any]);
    await cache.replaceNested("rows:names", entries);
    expect(redis.sent.filter((c) => c === "HSET")).toHaveLength(3);
    expect(Object.keys((await cache.getNestedAll("rows:names"))!)).toHaveLength(1200);
  });

  test("no hash reads as null, and replacing with nothing deletes it", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    expect(await cache.getNestedAll("rows:names")).toBeNull();
    await cache.replaceNested("rows:names", [["a", 1]]);
    await cache.replaceNested("rows:names", []);
    expect(await cache.getNestedAll("rows:names")).toBeNull();
  });
});

describe("RedisCacheService Buffers in what it reads", () => {
  test("a Buffer written comes back a Buffer, and text with none comes back as parsed", async () => {
    const redis = fakeRedis();
    const cache = new RedisCacheService("asset:", redis);
    await cache.set("withBuffer", { name: "a", bytes: Buffer.from([1, 2, 3]) } as any);
    const read: any = await cache.get("withBuffer");
    expect(Buffer.isBuffer(read.bytes)).toBe(true);
    expect([...read.bytes]).toEqual([1, 2, 3]);
    await cache.set("plain", [{ id: 1, map: "overworld" }] as any);
    expect(await cache.get("plain")).toEqual([{ id: 1, map: "overworld" }]);
    await cache.addNested("rows:b", "k", { bytes: Buffer.from([9]) } as any);
    expect(Buffer.isBuffer(((await cache.getNested("rows:b", "k")) as any).bytes)).toBe(true);
  });
});
