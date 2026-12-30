import { afterEach, describe, expect, test } from "bun:test";
import { clearSide, setSide } from "../systems/battlegrounds/sides";
import { areaCastRefusal, areaSpellHarms, fightablePlayers, pvpEnabled, targetedCastRefused } from "../systems/pvpzone";

const environmentPvp = process.env.PVP;
afterEach(() => {
  if (environmentPvp === undefined) delete process.env.PVP;
  else process.env.PVP = environmentPvp;
});

// A map whose southern half (y >= 500) is a no-PvP zone.
const allowed = async (position: { x: number; y: number }) => position.y < 500;
const field = { x: 100, y: 100 };
const town = { x: 100, y: 800 };

describe("casting a spell at a target", () => {
  test("a harmful one is allowed where PvP is", async () => {
    expect(await targetedCastRefused(true, field, { x: 140, y: 120 }, allowed)).toBe(false);
  });

  test("a harmful one is refused when the caster or the target stands in a no-PvP zone", async () => {
    expect(await targetedCastRefused(true, town, field, allowed)).toBe(true);
    expect(await targetedCastRefused(true, field, town, allowed)).toBe(true);
    expect(await targetedCastRefused(true, town, town, allowed)).toBe(true);
  });

  test("a beneficial one (a heal, a buff) is allowed in a no-PvP zone, on yourself or on another", async () => {
    expect(await targetedCastRefused(false, town, town, allowed)).toBe(false);
    expect(await targetedCastRefused(false, town, { x: 140, y: 820 }, allowed)).toBe(false);
    expect(await targetedCastRefused(false, field, town, allowed)).toBe(false);
    expect(await targetedCastRefused(false, town, field, allowed)).toBe(false);
  });
});

describe("casting a harmful spell that has no target", () => {
  test("is allowed where PvP is", async () => {
    expect(await areaCastRefusal(field, null, allowed)).toBe(null);
    expect(await areaCastRefusal(field, { x: 300, y: 200 }, allowed)).toBe(null);
  });

  test("is refused when the caster stands in a no-PvP zone", async () => {
    expect(await areaCastRefusal(town, null, allowed)).toBe("caster");
    // ... wherever a ground spell is aimed
    expect(await areaCastRefusal(town, field, allowed)).toBe("caster");
  });

  test("is refused when a ground spell is placed in a no-PvP zone from outside", async () => {
    expect(await areaCastRefusal(field, town, allowed)).toBe("aim");
  });
});

describe("who a harmful area spell harms", () => {
  test("a player standing where PvP is allowed", async () => {
    expect(await areaSpellHarms(field, { x: 140, y: 120 }, allowed)).toBe(true);
  });

  test("not a player standing in a no-PvP zone, though the spell reaches them from outside", async () => {
    expect(await areaSpellHarms({ x: 100, y: 480 }, { x: 100, y: 520 }, allowed)).toBe(false);
  });

  test("nobody when the caster stands in a no-PvP zone (walked in during the cast, or after leaving a zone behind)", async () => {
    expect(await areaSpellHarms({ x: 100, y: 520 }, { x: 100, y: 480 }, allowed)).toBe(false);
  });

  test("a lingering zone whose caster has left the game asks for the victim alone", async () => {
    expect(await areaSpellHarms(undefined, field, allowed)).toBe(true);
    expect(await areaSpellHarms(undefined, town, allowed)).toBe(false);
  });
});

describe("PVP in the environment", () => {
  test("PvP is on when PVP is unset, true, or anything but false", () => {
    delete process.env.PVP;
    expect(pvpEnabled()).toBe(true);
    process.env.PVP = "true";
    expect(pvpEnabled()).toBe(true);
    process.env.PVP = "";
    expect(pvpEnabled()).toBe(true);
  });

  test("PvP is off when PVP is false, in any case", () => {
    process.env.PVP = "false";
    expect(pvpEnabled()).toBe(false);
    process.env.PVP = " FALSE ";
    expect(pvpEnabled()).toBe(false);
  });

  test("with PVP=false a harmful area spell harms no player, even where PvP zones allow it", async () => {
    process.env.PVP = "false";
    expect(await areaSpellHarms(field, { x: 140, y: 120 }, allowed)).toBe(false);
    expect(await areaSpellHarms(undefined, field, allowed)).toBe(false);
  });

  test("with PVP=false an area spell may still be cast (it harms creatures)", async () => {
    process.env.PVP = "false";
    expect(await areaCastRefusal(field, null, allowed)).toBe(null);
    expect(await areaCastRefusal(field, { x: 300, y: 200 }, allowed)).toBe(null);
  });
});

describe("who Tab may pick among players", () => {
  const at = (name: string, position: { x: number; y: number }) => ({ name, location: { position } });
  const players = [at("near", { x: 140, y: 120 }), at("inTown", town), at("lost", { x: 0, y: 0 }), { name: "nowhere" }];

  test("only players outside no-PvP zones, while the picker is outside one too", async () => {
    process.env.PVP = "true";
    expect((await fightablePlayers(field, players as any[], allowed)).map((p: any) => p.name)).toEqual(["near", "lost"]);
    expect(await fightablePlayers(town, players as any[], allowed)).toEqual([]);
  });

  test("nobody with PvP off", async () => {
    process.env.PVP = "false";
    expect(await fightablePlayers(field, players as any[], allowed)).toEqual([]);
  });
});

describe("in a battleground", () => {
  afterEach(() => clearSide("Ayla"));

  test("players fight with PvP off on the realm, and only there", async () => {
    process.env.PVP = "false";
    expect(pvpEnabled("Ayla")).toBe(false);
    setSide("Ayla", "match", 0);
    expect(pvpEnabled("ayla")).toBe(true);
    expect(pvpEnabled("Bram")).toBe(false);
    expect(pvpEnabled()).toBe(false);
    expect(await areaSpellHarms(field, { x: 140, y: 120 }, allowed, pvpEnabled("ayla"))).toBe(true);
    expect(await fightablePlayers(field, [{ location: { position: { x: 140, y: 120 } } }], allowed, pvpEnabled("ayla"))).toHaveLength(1);
  });
});
