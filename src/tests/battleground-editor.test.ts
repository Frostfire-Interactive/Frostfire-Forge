import { expect, mock, test } from "bun:test";
import { databaseModule } from "./setup";
import type { MapOption } from "../systems/dungeoneditor";

// What the Battlegrounds tab of the instance editor may save (systems/battlegroundeditor.ts).

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));
const { checkBattleground, handleBattlegroundEditorPacket } = await import("../systems/battlegroundeditor");
const { battlegroundOf } = await import("../systems/battlegrounds/definitions");

const maps = [{ name: "pass", widthPx: 1000, heightPx: 2000 }] as MapOption[];
const camp = (side: 0 | 1, y: number) => ({ id: `camp_${side}`, name: `Camp ${side}`, kind: "camp", side, x: 100, y, rise: { x: 100, y } });
const make = (more: object = {}, places: object[] = [camp(0, 100), camp(1, 1900)]) => battlegroundOf({ id: 1, name: "The Pass", map: "pass", enabled: true, config: { places }, ...more });

test("one with a name, a map and two camps is fine", () => {
  expect(checkBattleground(make(), [], maps)).toEqual({ errors: [], fields: {} });
});

test("a name or map that is missing or taken is said at its field", () => {
  expect(checkBattleground(make({ name: "" }), [], maps).fields.name).toBeString();
  expect(checkBattleground(make(), [make({ id: 2, name: "the pass" })], maps).fields.name).toContain("already");
  expect(checkBattleground(make({ map: "gone" }), [], maps).fields.map).toBeString();
});

test("a place outside the map is refused", () => {
  expect(checkBattleground(make({}, [camp(0, 100), camp(1, 2000)]), [], maps).errors).toEqual(["Camp 1 is outside the map."]);
});

test("what is missing keeps one that players can queue for from being saved, and is let be while it is off", () => {
  const half = [camp(0, 100)];
  expect(checkBattleground(make({}, half), [], maps).errors.length).toBeGreaterThan(0);
  expect(checkBattleground(make({ enabled: false }, half), [], maps).errors).toEqual([]);
});

test("nobody without the permission gets the list or saves", async () => {
  for (const type of ["BATTLEGROUND_EDITOR_LIST", "BATTLEGROUND_EDITOR_SAVE", "BATTLEGROUND_EDITOR_DELETE"]) {
    const answer = await handleBattlegroundEditorPacket({ username: "someone", permissions: [] }, type, {});
    expect(answer).toMatchObject({ ok: false, denied: true, data: null });
  }
});
