import { describe, expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { defOf, parseColors, validateValue } = await import("../systems/gamesettings/registry");
const { gameLooks, loadGameSettings, setting, textSetting } = await import("../systems/gamesettings/store");

const ctx = { maxLevel: 0 };
const row = (setting_key: string, value: string) => ({ setting_key, value, updated_by: "tester", updated_at: 1 });

describe("game settings that are names and colors", () => {
  test("the defaults are what the client drew before they were settings", async () => {
    await loadGameSettings({ read: async () => [] });
    expect(gameLooks()).toEqual({
      healerName: "Spirit Healer",
      icons: { dungeon: "#1448be", raid: "#0e7a2c", house: "#c8553d", cave: "#5b6270", inn: "#d99a2b", merchant: "#3d8f62", group: "#d8362a" },
      zoneKinds: { grassland: "#6f9a45", forest: "#3f7440", rock: "#8a6848", desert: "#dcb96e", snow: "#dfe8ee" },
    });
  });

  test("every default passes its own check", () => {
    for (const key of ["spiritHealerName", "mapDungeonColor", "mapRaidColor", "mapHouseColor", "mapCaveColor", "mapInnColor", "mapMerchantColor", "mapZoneColors"]) {
      const def = defOf(key)!;
      expect(validateValue(def, def.default, ctx)).toEqual({ ok: true, value: def.default });
    }
  });

  test("saved rows are used, and a bad one falls back to its default", async () => {
    await loadGameSettings({ read: async () => [row("spiritHealerName", "Grave Warden"), row("mapRaidColor", "purple"), row("mapZoneColors", "swamp #102030")] });
    const looks = gameLooks();
    expect(looks.healerName).toBe("Grave Warden");
    expect(looks.icons.raid).toBe("#0e7a2c");
    expect(looks.zoneKinds).toEqual({ swamp: "#102030" });
    await loadGameSettings({ read: async () => [] });
  });

  test("a name is one line that is not empty or too long", () => {
    const def = defOf("spiritHealerName")!;
    expect(validateValue(def, "  Grave Warden ", ctx)).toEqual({ ok: true, value: "Grave Warden" });
    for (const bad of ["", "   ", "a\nb", "a".repeat(41), null, 5]) expect(validateValue(def, bad, ctx).ok).toBe(false);
  });

  test("a color is six hex digits, kept in lower case", () => {
    const def = defOf("mapRaidColor")!;
    expect(validateValue(def, "#ABCDEF", ctx)).toEqual({ ok: true, value: "#abcdef" });
    for (const bad of ["", "abcdef", "#abc", "green", null]) expect(validateValue(def, bad, ctx).ok).toBe(false);
  });

  test("a list of colors is written the same way however it was typed", () => {
    const def = defOf("mapZoneColors")!;
    expect(validateValue(def, "Forest: #3F7440,\n snow=#dfe8ee,", ctx)).toEqual({ ok: true, value: "forest #3f7440, snow #dfe8ee" });
    expect(validateValue(def, "", ctx)).toEqual({ ok: true, value: "" });
    for (const bad of ["forest", "forest green", "forest #3f7440 snow #dfe8ee", "forest #3f7440, forest #000000", "f0rest #3f7440"]) expect(parseColors(bad).ok).toBe(false);
  });

  test("text and numbers are not read as each other", () => {
    expect(() => setting("spiritHealerName")).toThrow();
    expect(() => textSetting("walkSpeed")).toThrow();
  });
});
