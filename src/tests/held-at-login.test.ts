import { describe, expect, test } from "bun:test";
import { readFileSync } from "fs";
import { heldAtLogin } from "../socket/heldatlogin";

describe("what a player owns at login", () => {
  test("worn gear behind a full bag is kept, so it gives its stats", () => {
    const rows = [...Array.from({ length: 60 }, (_, k) => ({ id: k, name: `Rag ${k}`, equipped: 0 })), { id: 60, name: "Helm", equipped: 1 }];
    expect(heldAtLogin({ inventory: rows }).inventory).toEqual(rows);
    expect(heldAtLogin({}).inventory).toEqual([]);
    expect(heldAtLogin({ friends: Array(150).fill("x"), collectables: Array(80).fill({}) })).toMatchObject({ friends: { length: 150 }, collectables: { length: 80 } });
  });

  test("the login cuts none of it to a number", () => {
    const login = readFileSync(`${import.meta.dir}/../socket/receiver.ts`, "utf8");
    for (const what of ["inventory", "friends", "collectables", "learnedSpells"]) expect(login).not.toMatch(new RegExp(`playerData\\.${what}\\.slice\\(`));
  });
});
