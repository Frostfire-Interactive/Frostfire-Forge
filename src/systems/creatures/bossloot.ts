import type { CorpseItem } from "./loot";

export interface BossShareDeps {
  /** A player's own roll of the boss's loot table. */
  own(name: string): Promise<CorpseItem[]>;
  /** What an item of that roll is: gear, something a quest asks for, or anything else. */
  sort(item: CorpseItem): "gear" | "quest" | "other";
  /** Takes a player's gear of this boss for the day or week, where the mode limits it. False when they have had it. */
  mayHaveGear(name: string): Promise<boolean>;
}

/** The names in an order of chance. */
function shuffled(names: string[]): string[] {
  const out = [...names];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** The items of a dead boss in a dungeon copy, for each player who gets a share of it: the pieces go to random players,
 * one each at most, along with what else those players' own rolls gave. Everyone else has no item but what a quest of
 * theirs still needs. The money is not dealt here (kill.ts). */
export async function bossShares(names: string[], pieces: CorpseItem[], deps: BossShareDeps): Promise<Map<string, CorpseItem[]>> {
  const won = new Map<string, CorpseItem>();
  const left = [...pieces];
  for (const name of shuffled(names)) {
    if (left.length === 0) break;
    if (await deps.mayHaveGear(name)) won.set(name, left.shift()!);
  }
  const shares = new Map<string, CorpseItem[]>();
  for (const name of names) {
    const piece = won.get(name);
    const own = (await deps.own(name)).filter((item) => {
      const sort = deps.sort(item);
      return sort === "quest" || (sort === "other" && !!piece);
    });
    shares.set(name, (piece ? [piece, ...own] : own).map((item, index) => ({ ...item, index })));
  }
  return shares;
}
