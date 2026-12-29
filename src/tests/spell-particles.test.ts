import { beforeEach, describe, expect, test } from "bun:test";
import assetCache from "../services/assetCache";
import { itemsReceived } from "../systems/lootview";
import { namesOfSpell, onTheWay, spellParticleList } from "../systems/spellparticles";
import { applyVisual, auraStatePayload, aurasPayload, aurasState, clearAuras, createAuras, hasAuras, type AuraLooks } from "../systems/creatures/auras";

const spells = [
  { name: "ember", particles: "Trail, Spark", effects: [{ type: "visual", duration: 1, target_particles: "Burst" }] },
  { name: "plain", particles: null, effects: null },
];
const particles = [{ name: "trail" }, { name: "Spark" }, { name: "Burst" }, { name: "Window" }];
const decode = (packet: any) => JSON.parse(new TextDecoder().decode(packet));

beforeEach(async () => {
  await assetCache.set("spells", spells as any);
  await assetCache.set("particles", particles as any);
  await assetCache.set("items", [{ name: "Bone", quality: "rare", icon: "bone.png" }] as any);
});

describe("the particles spells show", () => {
  test("a spell that lies on the ground leaves nothing from its caster on: the ground shows it", () => {
    expect(onTheWay({ particles: "Trail, Spark", ground_duration: 0 })).toEqual(["Trail", "Spark"]);
    expect(onTheWay({ particles: "Trail, Spark", ground_duration: 6 })).toEqual([]);
  });

  test("are a spell's own and those its effects put on the target", () => {
    expect(namesOfSpell(spells[0]!)).toEqual(["Trail", "Spark", "Burst"]);
    expect(namesOfSpell(spells[1]!)).toEqual([]);
  });

  test("are sent whole, names matched without regard to case, and no others", async () => {
    expect((await spellParticleList()).map((p) => p.name as string)).toEqual(["trail", "Spark", "Burst"]);
    expect(await spellParticleList(spells[1])).toEqual([]);
  });
});

describe("a visual effect on a creature", () => {
  const looks: AuraLooks = { icon: () => "icon", particles: (spell, kind) => (kind === "visual" && spell === "ember" ? ["Burst"] : undefined) };

  test("shows its particles by name until it ends", () => {
    const auras = createAuras();
    expect(applyVisual(auras, "ember", 1000, 0)).toBe(true);
    expect(aurasPayload(auras, 400, looks)).toEqual([{ id: "visual:ember", kind: "visual", spell: "ember", debuff: false, icon: "icon", particles: ["Burst"], remainingMs: 600, hit: 1000, stacks: 1 }]);
    expect(aurasPayload(auras, 1000, looks)).toEqual([]);
    expect(hasAuras(auras, 999)).toBe(true);
    expect(hasAuras(auras, 1000)).toBe(false);
  });

  test("starts over when the spell hits again, and one without a duration shows nothing", () => {
    const auras = createAuras();
    applyVisual(auras, "ember", 1000, 0);
    applyVisual(auras, "ember", 1000, 500);
    expect(aurasState(auras, 600)).toHaveLength(1);
    expect(aurasState(auras, 600)[0]!.expiresAt).toBe(1500);
    expect(applyVisual(auras, "other", 0, 500)).toBe(false);
    clearAuras(auras);
    expect(auras.visuals).toEqual([]);
  });

  test("an effect that shows no particles sends no list of them", () => {
    const state = [{ id: "stun", kind: "stun" as const, spell: "ember", debuff: true, expiresAt: 10, stacks: 1 }];
    expect("particles" in auraStatePayload(state, 0, looks)[0]!).toBe(false);
  });
});

test("an item received is told with its quality and icon, looked up when the caller has none", async () => {
  const [bone, unknown] = (await itemsReceived([{ itemName: "bone", quantity: 2 }, { itemName: "Lost Thing", quantity: 1 }])).map(decode);
  expect(bone.type).toBe("LOOT_RECEIVED");
  expect(bone.data).toMatchObject({ itemName: "bone", quantity: 2, quality: "rare" });
  expect(bone.data.icon).toContain("name=bone");
  expect(unknown.data).toEqual({ itemName: "Lost Thing", quantity: 1, quality: "common", icon: null });
  expect(await itemsReceived([])).toEqual([]);
});
