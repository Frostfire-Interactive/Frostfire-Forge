import { describe, expect, test } from "bun:test";
import { SHEET_NAME_MAX, defOf, validateValue } from "../systems/gamesettings/registry";

const ctx = { maxLevel: 0 };

describe("Spirit Healer sprite sheet settings", () => {
  test("body and head are sprite sheet settings with no sheet by default", () => {
    for (const key of ["spiritHealerBody", "spiritHealerHead"]) {
      const def = defOf(key)!;
      expect(def.kind).toBe("sheet");
      expect(def.default).toBe("");
    }
    expect(defOf("spiritHealerBody")!.slot).toBe("body");
    expect(defOf("spiritHealerHead")!.slot).toBe("head");
  });

  test("a sheet name is kept trimmed, and none is allowed", () => {
    const def = defOf("spiritHealerBody")!;
    expect(validateValue(def, "  ghost_robe  ", ctx)).toEqual({ ok: true, value: "ghost_robe" });
    expect(validateValue(def, "", ctx)).toEqual({ ok: true, value: "" });
  });

  test("a name too long, with control characters, or not text is refused", () => {
    const def = defOf("spiritHealerHead")!;
    expect(validateValue(def, "a".repeat(SHEET_NAME_MAX + 1), ctx).ok).toBe(false);
    expect(validateValue(def, "bad\nname", ctx).ok).toBe(false);
    expect(validateValue(def, 12, ctx).ok).toBe(false);
    // A name the client failed to send (NaN goes out as null) is refused, not saved as no sheet.
    expect(validateValue(def, null, ctx).ok).toBe(false);
  });
});
