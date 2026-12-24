import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { ensureHealingColumns } from "../systems/healingstat";
import { applyDot, clearDots, getPlayerDots } from "../systems/dots";

const targets: any[] = [];
afterEach(() => { for (const t of targets.splice(0)) clearDots(t.id); });

/** What one tick of the effect is for a caster with these stats. */
async function tickOf(type: "heal_over_time" | "damage_over_time", stats: any): Promise<number> {
  const target = { id: `healing-${type}-${targets.length}`, username: "patient", stats: { health: 50, total_max_health: 100 }, location: { map: "main.json", position: { x: 0, y: 0 } } };
  targets.push(target);
  await applyDot({ id: "h1", username: "caster", stats }, target, { name: "over_time", effects: [] } as any, { type, value: type === "heal_over_time" ? -5 : 5, duration: 15, interval: 3 } as any);
  return Math.abs(getPlayerDots(target.id)![0]!.damagePerTick);
}

test("a heal over time grows with Healing alone, a damage over time with Damage alone", async () => {
  expect(await tickOf("heal_over_time", { stat_healing: 50, stat_damage: 0 })).toBe(15);
  expect(await tickOf("heal_over_time", { stat_healing: 0, stat_damage: 500 })).toBe(5);
  expect(await tickOf("damage_over_time", { stat_healing: 500, stat_damage: 50 })).toBe(15);
});

test("an older database is given the column in all three tables, and what is there stays", async () => {
  const db = new Database(":memory:");
  for (const t of ["items", "stats", "classes"]) { db.run(`CREATE TABLE ${t} (id INTEGER PRIMARY KEY, stat_damage INTEGER)`); db.run(`INSERT INTO ${t} VALUES (1, 7)`); }
  const ask = async (sql: string, values: any[] = []) => (/^\s*(select|pragma)/i.test(sql) ? db.query(sql).all(...values) : db.run(sql, values)) as any;
  await ensureHealingColumns(ask, "sqlite");
  await ensureHealingColumns(ask, "sqlite");
  expect(db.query("SELECT stat_damage, stat_healing FROM items").get()).toEqual({ stat_damage: 7, stat_healing: null });
  for (const t of ["stats", "classes"]) expect(db.query(`SELECT stat_damage, stat_healing FROM ${t}`).get()).toEqual({ stat_damage: 7, stat_healing: 0 });
});
