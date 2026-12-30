// What a caster's spell holds on somebody else, creature or player: that they are under it, a link, a debt that adds up,
// a carrier. Told apart by who cast it and on whom. The icons on the target are auras (creatures) or modifiers (players).

export type TieKind = "under" | "link" | "debt" | "carrier" | "haste" | "command" | "sure" | "doll" | "cloud" | "later" | "keeps";

export interface Tie {
  kind: TieKind;
  /** The first rank of the spell. */
  spell: string;
  casterId: string;
  /** "c:" and a creature's id, or a player's id. */
  target: string;
  value: number;
  expiresAt: number;
  /** What its kind needs besides. */
  more?: any;
  /** How long it was given for (ms). */
  lasts?: number;
}

const byTarget = new Map<string, Tie[]>();

/** Starts the clock that ends what is over; set by aftermath.ts. */
let keepTime: () => void = () => {};
export const setTieClock = (fn: typeof keepTime): void => { keepTime = fn; };

/** Ties somebody. The same spell of the same caster tying the same way again takes its place. */
export function tie(t: Tie): Tie {
  const list = (byTarget.get(t.target) ?? []).filter((o) => !(o.kind === t.kind && o.spell === t.spell && o.casterId === t.casterId));
  t.lasts ??= t.expiresAt - Date.now();
  list.push(t);
  byTarget.set(t.target, list);
  keepTime();
  return t;
}

export const tiesOn = (target: string, kind: TieKind, now: number = Date.now()): Tie[] => (byTarget.get(target) ?? []).filter((t) => t.kind === kind && t.expiresAt > now);

export function tiesOf(casterId: string, kind: TieKind, now: number = Date.now()): Tie[] {
  const out: Tie[] = [];
  for (const list of byTarget.values()) for (const t of list) if (t.kind === kind && t.casterId === casterId && t.expiresAt > now) out.push(t);
  return out;
}

export const isUnder = (target: string, casterId: string, spell: string, now: number = Date.now()): boolean =>
  (byTarget.get(target) ?? []).some((t) => t.kind === "under" && t.casterId === casterId && t.expiresAt > now && t.spell.toLowerCase() === spell.toLowerCase());

/** What a caster's spells hold on somebody lasts `ms` longer. */
export function extendTies(target: string, casterId: string, spells: ReadonlySet<string>, ms: number, now: number = Date.now()): void {
  for (const t of byTarget.get(target) ?? []) if (t.kind === "under" && t.casterId === casterId && t.expiresAt > now && spells.has(t.spell.toLowerCase())) t.expiresAt += ms;
}

/** The links of a caster's spells to somebody last `ms` longer, or all of their time again and that. What spells they are of, and how long each has left. */
export function extendLinks(target: string, casterId: string, ms: number, restart: boolean, now: number = Date.now()): { spell: string; left: number }[] {
  const mine = (byTarget.get(target) ?? []).filter((t) => t.casterId === casterId && t.expiresAt > now);
  const links = new Set(mine.filter((t) => t.kind === "link").map((t) => t.spell));
  for (const t of mine) if (links.has(t.spell)) t.expiresAt = (restart ? Math.max(t.expiresAt, now + (t.lasts ?? 0)) : t.expiresAt) + ms;
  return mine.filter((t) => t.kind === "link").map((t) => ({ spell: t.spell, left: t.expiresAt - now }));
}

/** Uses up one of the critical hits a caster is sure of on somebody. */
export function takeSure(target: string, casterId: string, now: number = Date.now()): boolean {
  const found = tiesOn(target, "sure", now).find((t) => t.casterId === casterId && t.value > 0);
  if (!found) return false;
  found.value--;
  if (found.value <= 0) found.expiresAt = now;
  return true;
}

/** Ends what a spell holds on somebody, or everything: they died, or are gone. */
export function untie(target: string, spell?: string): void {
  if (spell === undefined) byTarget.delete(target);
  else {
    const left = (byTarget.get(target) ?? []).filter((t) => t.spell !== spell);
    if (left.length) byTarget.set(target, left);
    else byTarget.delete(target);
  }
}

/**
 * Ends what somebody holds on a target, of the kinds given: `theirs` says whose it is. What was ended, so that who
 * shows it can take it off. Nothing of it is answered: a debt taken off this way is not paid, a strike that waited
 * does not come.
 */
export function untieBy(target: string, theirs: (casterId: string) => boolean, kinds: ReadonlySet<TieKind>): Tie[] {
  const list = byTarget.get(target);
  if (!list) return [];
  const gone = list.filter((t) => kinds.has(t.kind) && theirs(t.casterId));
  if (!gone.length) return gone;
  const left = list.filter((t) => !gone.includes(t));
  if (left.length) byTarget.set(target, left);
  else byTarget.delete(target);
  return gone;
}

/** Ends what a caster holds on anybody. */
export function untieAllOf(casterId: string): void {
  for (const [target, list] of [...byTarget]) {
    const left = list.filter((t) => t.casterId !== casterId);
    if (left.length === list.length) continue;
    if (left.length) byTarget.set(target, left);
    else byTarget.delete(target);
  }
}

/** Takes out what is over and answers it, and what of `kinds` still runs. */
export function sweepTies(now: number, kinds: readonly TieKind[]): { over: Tie[]; running: Tie[] } {
  const over: Tie[] = [], running: Tie[] = [];
  for (const [target, list] of [...byTarget]) {
    const left = list.filter((t) => t.expiresAt > now);
    if (left.length !== list.length) {
      over.push(...list.filter((t) => t.expiresAt <= now));
      if (left.length) byTarget.set(target, left);
      else byTarget.delete(target);
    }
    for (const t of left) if (kinds.includes(t.kind)) running.push(t);
  }
  return { over, running };
}

export const tieCount = (): number => byTarget.size;

/** How long what a spell leaves on its target lasts, in seconds: the longest of it. 0 when it leaves nothing. */
const NOT_LEFT = new Set(["heal_from_damage", "interrupt", "taunt", "ready_spell", "leaves", "on_break", "way_back", "share_damage", "minion", "command_minions", "joins", "gather", "channel", "only_casts", "binds", "mirrors", "ticks_sooner", "keeps_going", "bottles_dots", "also_lands", "minions_leap", "promotes", "rides", "lose_target", "deaths", "holds_on", "health_damage"]);
export function leftFor(spell: any): number {
  let most = 0;
  for (const e of Array.isArray(spell?.effects) ? spell.effects : []) if (!e?.who && !NOT_LEFT.has(e?.type)) most = Math.max(most, Number(e?.duration) || 0);
  return most;
}
