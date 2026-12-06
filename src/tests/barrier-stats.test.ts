import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const { applySpellEffects } = await import("../systems/spelleffects");

describe("a barrier reaches party frames", () => {
  test("putting a barrier on a player sends their stats, which carry the new total", async () => {
    const target: any = { id: "t", username: "Developer", stats: { health: 50, total_max_health: 100, absorbtion: 0 } };
    const sentStats: number[] = [];
    let effects = 0;
    const spell: any = { name: "Shield", icon: "", effects: [{ type: "absorbtion", value: 30, duration: 0 }] };
    await applySpellEffects(spell, target, target, (p: any) => sentStats.push(p.stats.absorbtion), () => { effects++; });
    expect(target.stats.absorbtion).toBe(30);
    expect(effects).toBe(1);
    expect(sentStats).toEqual([30]);
  });

  test("taking a buff off tells party members out of view too", () => {
    const source = readFileSync(join(import.meta.dir, "../socket/handlers/combat.ts"), "utf8");
    const handler = source.slice(source.indexOf('case "CANCEL_EFFECT"'));
    expect(handler.slice(0, handler.indexOf("break;"))).toContain("sendStatsToPartyMembers(currentPlayer.username, currentPlayer.id, currentPlayer.stats);");
  });
});
