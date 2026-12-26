import assetCache from "../services/assetCache";
import { bodyOf, type Body, type LookStyle } from "./bodylook";
import classes from "./classes";
import { particleList } from "./spelleditor";
import { registerEffectsPayloadProvider } from "./spelleffects";
import subclasses from "./subclasses";

// The look of a class and of a subclass: particles, a color and a transparency everyone sees on the character at all
// times. It is on the buff bar without a time, nothing takes it off, and it does nothing else: what a passive does is told
// where the subclass is. The client leaves it out on who is hidden, dead or a ghost.

interface Look { id: string; spell: string; particles: Particle[]; body: Body | null }
const SAYS = ["Changes only how you look."];

let ofClass = new Map<number, Look>();
let ofSubclass = new Map<number, Look>();

/** Reads the looks anew: at startup, and when a class, a subclass or a particle has changed. */
export async function loadLooks(): Promise<void> {
  const known = new Map((((await assetCache.get("particles")) as Particle[] | null) ?? []).map((p) => [String(p.name).toLowerCase(), p]));
  const make = (list: string, id: string, name: string, style: LookStyle | undefined): Look | null => {
    const particles = particleList(list).map((name) => known.get(name.toLowerCase())).filter((p): p is Particle => !!p);
    const body = bodyOf(style);
    return particles.length || body ? { id, spell: style?.name || name, particles, body } : null;
  };
  const held = <T extends { id: number }>(rows: T[], look: (row: T) => Look | null) =>
    new Map(rows.map((row) => [row.id, look(row)] as const).filter((entry): entry is readonly [number, Look] => entry[1] !== null));
  ofClass = held(await classes.list(), (c) => make(c.look, `look:class:${c.id}`, c.name, c.look_style));
  ofSubclass = held(await subclasses.list(), (s) => make(s.look, `look:subclass:${s.id}`, s.name, s.look_style));
}

const looksOf = (player: any): Look[] =>
  [player?.characterClass == null ? undefined : ofClass.get(Number(player.characterClass)), player?.subclassId == null ? undefined : ofSubclass.get(Number(player.subclassId))]
    .filter((look): look is Look => !!look);

/** Every particle a look is made of: clients are sent them once, and an effect then only names them. */
export const particlesOfLooks = (): Particle[] => [...new Set([...ofClass.values(), ...ofSubclass.values()].flatMap((look) => look.particles))];

export const hasLook = (player: any): boolean => looksOf(player).length > 0;

registerEffectsPayloadProvider((player: any) =>
  looksOf(player).map((look) => ({ id: look.id, spell: look.spell, kind: "look", permanent: true, duration: 0, remaining: 0, icon: null, particles: look.particles, ...(look.body ? { body: look.body } : {}), description: SAYS })));

/** A particle has another name: the looks that use it say so. How many classes and subclasses. */
export async function renameInLooks(from: string, to: string): Promise<number> {
  const uses = (look: string) => particleList(look).includes(from);
  const renamed = (look: string) => particleList(look).map((name) => (name === from ? to : name)).join(",");
  let changed = 0;
  for (const c of await classes.list()) if (uses(c.look)) { await classes.save({ ...c, look: renamed(c.look) }); changed++; }
  for (const s of await subclasses.list()) if (uses(s.look)) { await subclasses.save({ ...s, look: renamed(s.look) }); changed++; }
  return changed;
}
