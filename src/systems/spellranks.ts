/**
 * Ranks of a spell. A spell whose `replaces` names another spell is the next rank of it: a player who knows both has only
 * the higher one. Players see every rank under the first rank's name, so a rank never shows and a hotbar keeps working
 * when a higher one is learned. All ranks share one cooldown, kept under the first rank's id.
 */

type Ranked = Pick<SpellData, "id" | "name" | "replaces">;

const key = (name: unknown): string => String(name ?? "").trim().toLowerCase();

/** The spell called `name`: spelled the same, or else in another case. */
const named = <T extends Ranked>(list: readonly T[], name: unknown): T | undefined =>
  list.find((s) => s.name === name) ?? list.find((s) => key(s.name) === key(name));

/** The spells from `name` down to its first rank, `name` first. Empty when there is no such spell. */
export function ranksDown<T extends Ranked>(list: readonly T[], name: unknown): T[] {
  const chain: T[] = [];
  let next = named(list, name);
  // (a spell met twice ends the walk: ranks that name each other in a circle)
  while (next && !chain.includes(next)) {
    chain.push(next);
    next = next.replaces ? named(list, next.replaces) : undefined;
  }
  return chain;
}

/** The first rank of a spell; the spell itself when it replaces none. */
export function firstRank<T extends Ranked>(list: readonly T[], name: unknown): T | undefined {
  return ranksDown(list, name).at(-1);
}

/** The spell as players see it: itself, under the name of its first rank. */
export function asShown<T extends Ranked>(list: readonly T[], spell: T): T {
  if (!spell.replaces) return spell;
  const first = firstRank(list, spell.name);
  return !first || first.name === spell.name ? spell : { ...spell, name: first.name };
}

/** Every spell of a list as players see it: what asShown gives for each, with the names looked up once for all of them. */
export function allAsShown<T extends Ranked>(list: readonly T[]): T[] {
  const exact = new Map<string, T>(), loose = new Map<string, T>();
  for (const spell of list) {
    if (!exact.has(spell.name)) exact.set(spell.name, spell);
    if (!loose.has(key(spell.name))) loose.set(key(spell.name), spell);
  }
  const find = (name: string) => exact.get(name) ?? loose.get(key(name));
  return list.map((spell) => {
    if (!spell.replaces) return spell;
    const met = new Set<T>();
    let first: T | undefined;
    for (let next = find(spell.name); next && !met.has(next); next = next.replaces ? find(next.replaces) : undefined) met.add((first = next));
    return !first || first.name === spell.name ? spell : { ...spell, name: first.name };
  });
}

/** The highest rank among the spells `known`, by the name of its first rank, in the order they were learned. */
export function highestRanks<T extends Ranked>(list: readonly T[], known: Iterable<string>): Map<string, T> {
  const best = new Map<string, { spell: T; rank: number }>();
  for (const name of known) {
    const spell = list.find((s) => s.name === name);
    if (!spell) continue;
    const chain = ranksDown(list, spell.name);
    const first = chain.at(-1)!.name;
    const held = best.get(first);
    if (!held) best.set(first, { spell, rank: chain.length });
    else if (chain.length > held.rank) Object.assign(held, { spell, rank: chain.length });
  }
  return new Map([...best].map(([name, { spell }]) => [name, spell]));
}

/** A live player's learnedSpells: what each spell they have is, by the name it shows under. `id` is that of the rank they know. */
export function learnedBook(list: readonly SpellData[], known: Iterable<string>): Record<string, any> {
  const book: Record<string, any> = Object.create(null);
  for (const [name, spell] of highestRanks(list, known)) {
    book[name] = {
      id: spell.id ?? null,
      icon: spell.icon ?? null,
      sprite: spell.sprite ?? null,
      description: spell.description ?? null,
      mana: spell.mana ?? 0,
      cooldown: spell.cooldown ?? 0,
      cast_time: spell.cast_time ?? 0,
      damage: spell.damage ?? 0,
      type: spell.type ?? null,
      effects: Array.isArray(spell.effects) ? spell.effects : [],
      particles: spell.particles ?? null,
      aoe_radius: spell.aoe_radius ?? null,
      ground_aoe: spell.ground_aoe ?? null,
      ground_duration: spell.ground_duration ?? null,
      is_thrown: spell.is_thrown ?? null,
      charge_distance: spell.charge_distance ?? null,
      teleport_behind: spell.teleport_behind ?? null,
      can_move: spell.can_move ? 1 : 0,
    };
  }
  return book;
}

/** What a player casts when they ask for `asked`: the rank of it they have, and the id its cooldown is kept under. Null when they know none. */
export function castable(list: readonly SpellData[], asked: SpellData, learnedSpells: Record<string, any> | null | undefined): { spell: SpellData; cooldownId: number } | null {
  const first = firstRank(list, asked.name) ?? asked;
  const held = learnedSpells?.[first.name];
  if (!held) return null;
  const rank = list.find((s) => s.id === held.id) ?? asked;
  return { spell: asShown(list, rank), cooldownId: Number(first.id ?? rank.id) };
}

/** A saved hotbar whose slots that hold a higher rank hold the spell as players see it, each spell once. */
export function hotbarAsShown(list: readonly Ranked[], saved: unknown): unknown {
  let slots: any = saved;
  if (typeof saved === "string") {
    try { slots = JSON.parse(saved); } catch { return saved; }
  }
  if (!slots || typeof slots !== "object") return saved;
  const shown: any = Array.isArray(slots) ? [...slots] : { ...slots };
  let changed = false;
  for (const [slot, name] of Object.entries(shown)) {
    if (typeof name !== "string") continue;
    const first = firstRank(list, name)?.name;
    if (!first || first === name) continue;
    shown[slot] = Object.values(shown).includes(first) ? null : first;
    changed = true;
  }
  if (!changed) return saved;
  return typeof saved === "string" ? JSON.stringify(shown) : shown;
}
