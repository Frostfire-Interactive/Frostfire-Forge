import { RedisClient } from "bun";
import { ID_COUNTER } from "../cluster/ids.ts";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..", "..");
const redisCompose = path.join(root, "src", "docker", "docker-compose.redis.yml");
const LOCAL_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The REDIS_URL and its password, or exits with the reason a cluster node would refuse it. */
export function readRedisUrl(redisUrl: string | undefined): { url: URL; password: string } {
  if (!redisUrl) {
    console.error("REDIS_URL is not set in .env.production. Set it to redis://:<password>@127.0.0.1:6379 (choose a long random password).");
    process.exit(1);
  }
  let url: URL;
  try {
    url = new URL(redisUrl);
  } catch {
    console.error("REDIS_URL in .env.production is not a valid URL.");
    process.exit(1);
  }
  const password = decodeURIComponent(url.password);
  if (!password) {
    console.error("REDIS_URL has no password: cluster nodes refuse it. Use redis://:<password>@127.0.0.1:6379.");
    process.exit(1);
  }
  return { url, password };
}

export async function startLocalRedis(url: URL, password: string): Promise<void> {
  if (!(LOCAL_HOSTS.has(url.hostname) && (url.port || "6379") === "6379")) {
    console.log(`REDIS_URL points at ${url.hostname}:${url.port || "6379"}, not this machine's 6379: no container started, using that Redis.`);
    return;
  }
  console.log("Starting Redis (docker compose, frostfire-redis) and waiting until it is healthy...");
  const redis = Bun.spawn(["docker", "compose", "-f", redisCompose, "up", "-d", "--wait"], {
    cwd: root,
    // Only the password goes to compose; the value is never printed.
    env: { ...process.env, REDIS_PASSWORD: password },
    stdio: ["ignore", "inherit", "inherit"],
  });
  if ((await redis.exited) !== 0) {
    console.error("Redis did not start. Is Docker running?");
    process.exit(1);
  }
}

/**
 * Kept when the cluster state is cleared: the world id counter (cluster/ids.ts). A connection's id is its account's
 * `session_id`, which is unique in the database, and an account held in the world when the cluster stopped keeps its id
 * there: a counter started again would give that id to someone else, whose login the database then refuses.
 */
export const KEPT_KEYS: ReadonlySet<string> = new Set([ID_COUNTER]);

/** Deletes every `cells:*` key but KEPT_KEYS (SCAN, not KEYS: it does not block Redis on a large keyspace). How many it deleted. */
export async function clearClusterState(url: string): Promise<number> {
  const redis = new RedisClient(url);
  try {
    await redis.connect();
    let cursor = "0";
    let cleared = 0;
    do {
      const [next, keys] = (await redis.send("SCAN", [cursor, "MATCH", "cells:*", "COUNT", "1000"])) as [string | number, string[]];
      cursor = String(next);
      const gone = keys.filter((key) => !KEPT_KEYS.has(key));
      if (gone.length > 0) cleared += Number(await redis.send("UNLINK", gone));
    } while (cursor !== "0");
    return cleared;
  } finally {
    redis.close();
  }
}
