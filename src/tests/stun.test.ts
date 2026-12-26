import { afterEach, describe, expect, mock, setSystemTime, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { default: playerCache } = await import("../services/playermanager");
const { default: spellEffects, applySpellEffects, dropDebuff, isStunned } = await import("../systems/spelleffects");
await import("../systems/modifiereffects");
const { modifierFlag } = await import("../systems/modifiers");
const { listener } = await import("../modules/event_bus");
const { Events } = await import("../systems/events");
const { SETTINGS } = await import("../systems/gamesettings/registry");

describe("isStunned", () => {
  test("false when stunnedUntil is unset or zero", () => {
    expect(isStunned({}, 1000)).toBe(false);
    expect(isStunned({ stunnedUntil: 0 }, 1000)).toBe(false);
    expect(isStunned(null as any, 1000)).toBe(false);
  });

  test("true while the stun timestamp is in the future", () => {
    expect(isStunned({ stunnedUntil: 2000 }, 1000)).toBe(true);
  });

  test("false once the stun timestamp has passed", () => {
    expect(isStunned({ stunnedUntil: 1000 }, 1000)).toBe(false);
    expect(isStunned({ stunnedUntil: 999 }, 1000)).toBe(false);
  });

  test("compares against an epoch clock, not performance.now()", () => {
    const now = Date.now();
    const player = { stunnedUntil: now + 5000 };
    expect(isStunned(player, now)).toBe(true);
    expect(isStunned(player, now + 5001)).toBe(false);
  });
});

describe("immunity after a stun", () => {
  const immuneFor = SETTINGS.find((s) => s.key === "stunImmunitySeconds")!.default as number;
  const start = Date.now();
  let next = 1;
  const make = (over: any = {}) => {
    const id = `stun${next++}`;
    const p: any = { id, username: id, stats: { level: 1, health: 50, total_max_health: 100 }, location: { map: "main", position: { x: 0, y: 0, direction: "down" } }, ...over };
    playerCache.add(id, p);
    return p;
  };
  const stun = (on: any, name: string, duration: number, from: any = make()) =>
    applySpellEffects({ id: 1, name, effects: [{ type: "stun", value: 0, duration }] } as any, from, on, () => {}, () => {});
  const at = (seconds: number) => setSystemTime(new Date(start + seconds * 1000));

  afterEach(() => { setSystemTime(); });

  test("another stun neither lengthens the first nor follows it, and a later one holds again", async () => {
    const p = make();
    at(0);
    await stun(p, "a", 3);
    at(2);
    await stun(p, "b", 3);
    await stun(p, "a", 3);
    expect(p.stunnedUntil).toBe(start + 3000);
    at(3.1);
    dropDebuff.all(p, "stun");
    await stun(p, "b", 3);
    expect(isStunned(p)).toBe(false);
    at(3 + immuneFor - 0.1);
    await stun(p, "b", 3);
    expect(isStunned(p)).toBe(false);
    at(3 + immuneFor + 0.1);
    await stun(p, "b", 3);
    expect(isStunned(p)).toBe(true);
  });

  test("two stuns that land at the same moment are one", async () => {
    const p = make();
    at(0);
    await Promise.all([stun(p, "a", 1), stun(p, "b", 4)]);
    expect(p.stunnedUntil).toBe(start + 1000);
  });

  test("one that is shrugged off is not told as landed, and both sides see Immune", async () => {
    const sent: any[][] = [[], []];
    const wire = (to: any[]) => ({ readyState: 1, send: (packet: any) => to.push(new TextDecoder().decode(packet)) });
    const p = make({ wt: wire(sent[0]!) }), foe = make({ wt: wire(sent[1]!) });
    let landed = 0;
    const count = (event: any) => { if (event.target === p && event.effectType === "stun") landed++; };
    listener.on(Events.PLAYER_DEBUFF_ADDED, count);
    at(0);
    await stun(p, "a", 1, foe);
    await stun(p, "b", 1, foe);
    listener.off(Events.PLAYER_DEBUFF_ADDED, count);
    expect(landed).toBe(1);
    for (const to of sent) expect(to.filter((packet) => packet.includes('"immune"'))).toHaveLength(1);
  });

  test("the buff bar shows it once the stun is over, as something good", async () => {
    const p = make();
    const shown = () => (spellEffects.getEffectsPayload(p) as any[]).find((e) => e.id === "modifier:stun_immunity");
    at(0);
    await stun(p, "a", 2);
    expect(modifierFlag(p, "no_stun")).toBe(true);
    expect(shown()).toBeUndefined();
    at(2.1);
    expect(shown()).toMatchObject({ isDebuff: false, description: ["Cannot be stunned"] });
  });
});
