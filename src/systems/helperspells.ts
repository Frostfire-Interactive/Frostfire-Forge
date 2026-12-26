import assetCache from "../services/assetCache";
import classes from "./classes";
import { asShown, castable, ranksDown } from "./spellranks";
import subclasses from "./subclasses";

// Helper spells: spells no class, subclass or talent teaches. Other spells and talents make them happen, and they grow with
// the character: of a helper with ranks, the one as far below its highest as the best rank the character knows is below its own.

const key = (name: unknown): string => String(name ?? "").trim().toLowerCase();

/** The next rank of each spell, by the name of the rank before it. Read once for each list. */
const nexts = new WeakMap<readonly SpellData[], Map<string, SpellData>>();
function nextRanks(list: readonly SpellData[]): Map<string, SpellData> {
  let next = nexts.get(list);
  if (!next) nexts.set(list, (next = new Map(list.filter((s) => s.replaces).map((s) => [key(s.replaces), s]))));
  return next;
}

function ranksUp(list: readonly SpellData[], spell: SpellData): SpellData[] {
  const next = nextRanks(list), chain = [spell];
  for (let s = next.get(key(spell.name)); s && !chain.includes(s); s = next.get(key(s.name))) chain.push(s);
  return chain;
}

/** How far below its highest rank the best known of the spells with ranks is. 0 for a character without one. */
function ranksBelow(list: readonly SpellData[], learned: Record<string, any> | null | undefined): number {
  let least = Infinity;
  for (const held of Object.values(learned ?? {})) {
    const spell = list.find((s) => s.id === held?.id);
    if (!spell || (!spell.replaces && !nextRanks(list).has(key(spell.name)))) continue;
    least = Math.min(least, ranksUp(list, spell).length - 1);
    if (least === 0) break;
  }
  return Number.isFinite(least) ? least : 0;
}

/** The rank of a helper spell for who has learned `learned`. A rank asked for by its own name stays that rank. */
export function helperRank(list: readonly SpellData[], asked: SpellData, learned: Record<string, any> | null | undefined): SpellData {
  if (asked.replaces) return asked;
  const ranks = ranksUp(list, asked);
  return ranks.length > 1 ? ranks[Math.max(0, ranks.length - 1 - ranksBelow(list, learned))]! : asked;
}

/** Whether nobody can learn the spell. False while there are no classes to tell by. */
async function isHelper(list: readonly SpellData[], asked: SpellData): Promise<boolean> {
  const teach = [...await classes.list(), ...await subclasses.list()] as { spells?: { spell: string }[]; talents?: { nodes?: { options: { spells?: { spell: string }[] }[] }[] } }[];
  if (!teach.length) return false;
  const names = new Set(ranksDown(list, asked.name).map((s) => key(s.name)));
  return !teach.some((c) => [...(c.spells ?? []), ...(c.talents?.nodes ?? []).flatMap((n) => n.options.flatMap((o) => o.spells ?? []))].some((e) => names.has(key(e.spell))));
}

/** Whether a spell is one that nobody can learn. */
export async function isNobodys(name: unknown): Promise<boolean> {
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  const asked = list.find((s) => key(s.name) === key(name));
  return !!asked && isHelper(list, asked);
}

/** The spell of a name as the caster has it: the rank they know, or their rank of a helper spell. Null for one they could learn and did not. */
export async function heldSpell(caster: any, name: unknown): Promise<SpellData | null> {
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  const asked = list.find((s) => key(s.name) === key(name));
  if (!asked) return null;
  const known = castable(list, asked, caster.learnedSpells);
  if (known) return asShown(list, known.spell);
  return (await isHelper(list, asked)) ? asShown(list, helperRank(list, asked, caster.learnedSpells)) : null;
}

/** As heldSpell, but a spell the caster could learn and did not is there all the same, at the rank it is asked for. */
export async function anySpell(caster: any, name: unknown): Promise<SpellData | null> {
  const held = await heldSpell(caster, name);
  if (held) return held;
  const list = ((await assetCache.get("spells")) as SpellData[] | null) ?? [];
  return list.find((s) => key(s.name) === key(name)) ?? null;
}
