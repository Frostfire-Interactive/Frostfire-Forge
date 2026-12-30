import type { ClusterStore } from "./store";

// Duels where every server node can read them. A duel is held by each node that holds one of its two players, as a
// copy (systems/duels.ts), and two things have to be the same for all of them:
//   - the duel itself: a node a duelist walks onto has no copy yet, and reads it here when they arrive;
//   - how it ended: two nodes can each find a reason to end it in the same moment, and the first to write it here
//     decides. The other reads what stands and shows that.
// Without a store (one server, or a test) it is kept in this process, and works the same.

/** How long a duel is kept with nobody writing it again. A node that holds a copy writes it again while it runs. */
export const DUEL_KEPT_MS = 600_000;
/** How long the end of a duel can be read: longer than the duel itself is kept, so that one that is read is never taken for running. */
export const VERDICT_KEPT_MS = 2 * DUEL_KEPT_MS;

const duelOfKey = (username: string) => `duel:of:${username.toLowerCase()}`;
const verdictKey = (duelId: string) => `duel:over:${duelId}`;

/** What is kept of a duel: the players by name too, since it is read for a player who has just arrived. */
export interface KeptDuel { id: string; challengerUsername: string; acceptorUsername: string }
export interface KeptVerdict { winnerId: string | null; reason: string }

export class DuelBook {
  private held = new Map<string, { value: string; expires: number }>();

  constructor(private store: ClusterStore | null, private now: () => number = Date.now) {}

  /** In a cluster: from now on it is kept in the store (null: in this process again). */
  attach(store: ClusterStore | null): void {
    this.store = store;
  }

  /** Writes a duel under both of its players, new or again. */
  async keep(duel: KeptDuel): Promise<void> {
    const value = JSON.stringify(duel);
    await Promise.all([duel.challengerUsername, duel.acceptorUsername].map((name) => this.write(duelOfKey(name), value, DUEL_KEPT_MS)));
  }

  /**
   * The last duel a player was in, as it was written, and how it ended if it has: null when none is kept. A duel that
   * is over is still read for a while, so that a player who was between two nodes when it ended can be told.
   */
  async duelOf<T extends KeptDuel = KeptDuel>(username: string): Promise<{ duel: T; verdict: KeptVerdict | null } | null> {
    const duel = parsed<T>(await this.read(duelOfKey(username)));
    if (!duel || typeof duel.id !== "string" || !duel.id) return null;
    return { duel, verdict: await this.verdictOf(duel.id) };
  }

  /**
   * Says how a duel ended. The first to say it decides: what is answered is what stands, the caller's own (`mine`)
   * or what another node said before it.
   */
  async settle(duel: Pick<KeptDuel, "id">, verdict: KeptVerdict): Promise<{ verdict: KeptVerdict; mine: boolean }> {
    const key = verdictKey(duel.id);
    const mine = await this.writeIfAbsent(key, JSON.stringify({ winnerId: verdict.winnerId, reason: verdict.reason }), VERDICT_KEPT_MS);
    const stands = mine ? verdict : verdictFrom(await this.read(key)) ?? verdict;
    return { verdict: stands, mine };
  }

  /** How a duel ended, if it has. */
  async verdictOf(duelId: string): Promise<KeptVerdict | null> {
    return verdictFrom(await this.read(verdictKey(duelId)));
  }

  private async write(key: string, value: string, ttlMs: number): Promise<void> {
    if (this.store) await this.store.set(key, value, ttlMs);
    else this.held.set(key, { value, expires: this.now() + ttlMs });
  }

  private async writeIfAbsent(key: string, value: string, ttlMs: number): Promise<boolean> {
    if (this.store) return this.store.setIfAbsent(key, value, ttlMs);
    if (this.live(key) !== null) return false;
    this.held.set(key, { value, expires: this.now() + ttlMs });
    return true;
  }

  private async read(key: string): Promise<string | null> {
    return this.store ? this.store.get(key) : this.live(key);
  }

  private live(key: string): string | null {
    const kept = this.held.get(key);
    if (!kept) return null;
    if (this.now() > kept.expires) {
      this.held.delete(key);
      return null;
    }
    return kept.value;
  }
}

function parsed<T>(raw: string | null): T | null {
  if (!raw) return null;
  try {
    const value = JSON.parse(raw);
    return value && typeof value === "object" ? (value as T) : null;
  } catch {
    return null;
  }
}

function verdictFrom(raw: string | null): KeptVerdict | null {
  const value = parsed<KeptVerdict>(raw);
  if (!value || typeof value.reason !== "string" || !(value.winnerId === null || typeof value.winnerId === "string")) return null;
  return { winnerId: value.winnerId, reason: value.reason };
}

export const duelBook = new DuelBook(null);
