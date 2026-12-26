import { registerSpellEffect } from "../systems/spelleffects";
import { inParty } from "./partystate";
import { loseTarget } from "./receiver";

// "lose_target": enemy players near who had the caster as their target have none any more.
registerSpellEffect("lose_target", ({ caster, effect }) => {
  const at = caster?.location;
  if (!at?.position) return;
  loseTarget(String(caster.id), (other) => !inParty(caster, other.username) && String(other.location?.map) === String(at.map) &&
    Math.hypot(other.location.position.x - at.position.x, other.location.position.y - at.position.y) <= (Number(effect.radius) || 0));
});
