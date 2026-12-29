import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { propertyOf, titleIn } from "../modules/maptitle";

const house = [{ name: "interior", type: "bool", value: true }, { name: "title", type: "string", value: " The Long Lamp " }];

test("a map's title property names the place, without the space around it", () => {
  expect(titleIn(propertyOf(house, "title"))).toBe("The Long Lamp");
  expect(propertyOf(house, "interior")).toBe(true);
});

test("a map without a usable title has none", () => {
  for (const properties of [undefined, null, {}, [], [null], [{ name: "title", value: "  " }], [{ name: "title", value: 5 }]]) {
    expect(titleIn(propertyOf(properties, "title"))).toBeNull();
  }
});

// receiver.ts boots the server when it is imported, so its wiring is read
test("players are told a dungeon's or battleground's own name first, then the map file's, on a login and on a map change", () => {
  const receiver = readFileSync(new URL("../socket/receiver.ts", import.meta.url), "utf8");
  expect(receiver).toContain("return (await dungeonTitle(mapName)) ?? (await battlegroundTitle(mapName)) ?? titleOfMap(mapName);");
  expect(receiver.match(/mapMetadata\.title = await mapTitle\(/g)).toHaveLength(2);
  expect(receiver).toContain('title: dungeon?.name ?? (await battlegroundTitle(map)) ?? titleIn(propertyOf(properties, "title"))');
});
