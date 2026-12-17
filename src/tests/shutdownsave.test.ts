import { describe, expect, test } from "bun:test";
import { saveEveryPlayer } from "../socket/shutdownsave";

describe("saving every player at shutdown", () => {
  test("every player but guests is saved, and one that fails does not stop the others", async () => {
    const saved: string[] = [];
    const failed: string[] = [];
    const players = [
      { username: "ann" },
      { username: "guest1", isGuest: true },
      { username: "bob" },
      { username: "cid" },
      null,
    ];
    const count = await saveEveryPlayer(
      players,
      async (p) => {
        if (p.username === "bob") throw new Error("database gone");
        saved.push(p.username);
      },
      (p) => failed.push(p.username),
    );
    expect(saved.sort()).toEqual(["ann", "cid"]);
    expect(failed).toEqual(["bob"]);
    expect(count).toBe(2);
  });
});
