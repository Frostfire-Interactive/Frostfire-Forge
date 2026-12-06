import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { hasName, nameKey, sameName } from "../modules/names";
import { touch, type Member } from "../systems/summonsession";

describe("player names are compared in lowercase", () => {
  test("the same player in any case, never an empty name", () => {
    expect(nameKey("Developer")).toBe("developer");
    expect(sameName("Developer", "developer")).toBe(true);
    expect(sameName("DEVELOPER", "Developer")).toBe(true);
    expect(sameName("Developer", "Guest")).toBe(false);
    expect(sameName("", "")).toBe(false);
    expect(sameName(undefined, undefined)).toBe(false);
    expect(sameName(null, "")).toBe(false);
  });

  test("a list of names (party, friends, guild) holds a name in any case", () => {
    expect(hasName(["developer", "guest"], "Developer")).toBe(true);
    expect(hasName(["Developer"], "developer")).toBe(true);
    expect(hasName(["developer"], "Stranger")).toBe(false);
    expect(hasName(["developer"], "")).toBe(false);
    expect(hasName(null, "developer")).toBe(false);
    expect(hasName(undefined, "developer")).toBe(false);
  });

  test("a summon to a party member works when the party list is lowercased and the names are not", () => {
    const stone = { map: "town", name: "S", x: 100, y: 200 };
    const party = ["developer", "guest"];
    const developer: Member = { username: "Developer", x: 100, y: 230, map: "town", party, dead: false, online: true };
    const guest: Member = { username: "Guest", x: 500, y: 500, map: "town", party, dead: false, online: true };
    const step = touch(null, developer, stone, 1_000_000, [developer, guest], "Guest");
    expect(step.session?.target).toBe("Guest");
    expect(step.say.map((s) => s.text).join(" ")).not.toContain("is not in your party");
    // and the summoner cannot summon themself in another case
    expect(touch(null, developer, stone, 1_000_000, [developer, guest], "developer").session).toBeNull();
  });

  test("player-name comparisons go through the helpers, never a case-sensitive === or includes", () => {
    const checks: Array<[string, RegExp]> = [
      ["systems/summonsession.ts", /\.party\.includes\(|username === |=== who\.username/],
      ["socket/handlers/combat.ts", /currentPlayer\.username === target\.username/],
      ["socket/movement_batch.ts", /\.party \|\| \[\]\)\.includes\(/],
      ["systems/playereditor.ts", /other\.username === username|\)\.includes\(other\.username\)/],
      ["systems/loot.ts", /=== String\(player\.username\)/],
      ["systems/dungeons/entry.ts", /entered\.includes\(/],
      ["cluster/handoff.ts", /snapshot\.username [!=]== /],
    ];
    for (const [file, bad] of checks) expect(readFileSync(join(import.meta.dir, "..", file), "utf8")).not.toMatch(bad);
  });
});
