import { describe, expect, test } from "bun:test";
import { databaseModule, standInFor } from "./setup";

// The hotbar a character left each subclass with is read once, as the character comes into the world.
const asked: string[] = [];
await standInFor("../controllers/sqldatabase", () => databaseModule({
  default: async (sql: string) => {
    asked.push(sql);
    if (sql.startsWith("SELECT id FROM characters")) return [{ id: 5 }];
    if (sql.startsWith("SELECT subclass_id, hotbar_config FROM subclass_hotbars")) return [{ subclass_id: 1, hotbar_config: '{"0":"Fireball"}' }];
    return [];
  },
}));
const { clearCaches } = await import("../services/datacache");
const { default: subclasses, ensureSubclassSchema, hotbarLeft, keepHotbarLeft } = await import("../systems/subclasses") as any;

describe("the hotbar of each subclass", () => {
  test("is read from the database once, and what is kept is what is given next", async () => {
    await clearCaches();
    await (ensureSubclassSchema ?? subclasses.ensureSchema)?.();
    asked.length = 0;
    expect(await hotbarLeft("ada", 1)).toBe('{"0":"Fireball"}');
    expect(await hotbarLeft("ada", 2)).toBeNull();
    await keepHotbarLeft("ada", 2, '{"0":"Heal"}');
    expect([await hotbarLeft("ada", 1), await hotbarLeft("ada", 2)]).toEqual(['{"0":"Fireball"}', '{"0":"Heal"}']);
    expect(asked.filter((sql) => sql.includes("subclass_hotbars"))).toHaveLength(1);
  });
});
