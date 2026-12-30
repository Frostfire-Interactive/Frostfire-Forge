import type { BattleRole, GearOffer } from "./types";

/** Which of a battleground's gear and consumables a winner can get. Pure. */

export interface GearFor { className: string; role: BattleRole }

export const battleRole = (role: string | null | undefined): BattleRole => (/tank/i.test(role ?? "") ? "tank" : /heal/i.test(role ?? "") ? "healer" : "damage");

/** The gear (or consumables) for a player's class and role; all of the class's when it has none for the role. */
export function gearFor<T extends GearOffer>(gear: readonly T[], { className, role }: GearFor): T[] {
  const mine = gear.filter((one) => one.className === null || one.className.toLowerCase() === className.toLowerCase()), fits = mine.filter((one) => one.role === null || one.role === role);
  return fits.length ? fits : mine;
}
