/**
 * Finds one of a held list by its key without going through the list: which place each key has is worked out once per
 * list. What stands there is looked at on every find, so a list that is changed where it stands (editors do that) never
 * gives an old answer: a key that is not where it was, or was not there, is looked for in the list itself.
 */
export function finder<T extends object, K>(keyOf: (one: T) => K): (list: readonly T[] | null | undefined, key: K) => T | undefined {
  const places = new WeakMap<readonly T[], Map<K, number>>();
  const placesIn = (list: readonly T[]): Map<K, number> => {
    const made = new Map<K, number>();
    for (let i = 0; i < list.length; i++) {
      const one = list[i];
      if (!one) continue;
      const key = keyOf(one);
      if (!made.has(key)) made.set(key, i);
    }
    places.set(list, made);
    return made;
  };
  return (list, key) => {
    if (!Array.isArray(list)) return undefined;
    const at = (places.get(list) ?? placesIn(list)).get(key);
    if (at !== undefined) {
      const one = list[at] as T | undefined;
      if (one && keyOf(one) === key) return one;
    }
    const found = (list as readonly T[]).find((one) => !!one && keyOf(one) === key);
    // It changed where it stands: its places are worked out again at the next find.
    if (found || at !== undefined) places.delete(list);
    return found;
  };
}

const bareMap = (name: unknown): string => String(name ?? "").replace(".json", "");

/** The one of exactly that name. */
export const byName = finder<any, string>((one) => one.name);
const byLowerName = finder<any, string>((one) => String(one.name ?? "").toLowerCase());
/** The one of that name, in any case. */
export const byAnyCase = (list: readonly any[] | null | undefined, name: unknown): any => byLowerName(list, String(name ?? "").toLowerCase());
const byNumber = finder<any, number>((one) => Number(one.id));
/** The one with that id. */
export const byId = (list: readonly any[] | null | undefined, id: unknown): any => byNumber(list, Number(id));
const byMapName = finder<any, string>((one) => bareMap(one.name));
/** The map of that name, with or without ".json". */
export const byMap = (list: readonly any[] | null | undefined, name: unknown): any => byMapName(list, bareMap(name));
