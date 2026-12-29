import assetCache from "../services/assetCache";

/** The particle names in a comma list, as spells and their effects hold them. */
export const particleNames = (value: unknown): string[] => String(value ?? "").split(",").map((name) => name.trim()).filter(Boolean);

/** What a spell leaves from its caster on: nothing when it lies on the ground, which shows it for as long as it lasts. */
export const onTheWay = (spell: { particles?: unknown; ground_duration?: unknown }): string[] => (Number(spell.ground_duration) > 0 ? [] : particleNames(spell.particles));

/** Every particle name a spell shows: its own, and those its effects put on their target. */
export function namesOfSpell(spell: { particles?: unknown; effects?: unknown }): string[] {
  const names = particleNames(spell.particles);
  for (const effect of Array.isArray(spell.effects) ? spell.effects : []) names.push(...particleNames(effect?.target_particles));
  return names;
}

/** The particles spells show, or those of `spell` alone. Clients are sent them once, so what shows them on a creature,
 *  on the ground or behind a thrown spell carries only their names. */
export async function spellParticleList(spell?: { particles?: unknown; effects?: unknown }): Promise<Particle[]> {
  const particles = ((await assetCache.get("particles")) as Particle[] | null) || [];
  const spells = spell ? [spell] : ((await assetCache.get("spells")) as SpellData[] | null) || [];
  const wanted = new Set(spells.flatMap(namesOfSpell).map((name) => name.toLowerCase()));
  return particles.filter((particle) => wanted.has(String(particle.name ?? "").toLowerCase()));
}
