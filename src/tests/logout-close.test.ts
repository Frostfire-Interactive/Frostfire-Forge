import { expect, test } from "bun:test";
import { readFileSync } from "fs";

// A close drops what is still on its way, so a logout that closed at once lost its LOGOUT_DONE and the client took it
// for a lost connection.
test("a logout closes its connection only after the client had LOGOUT_DONE", () => {
  const source = readFileSync(new URL("../socket/logout_runtime.ts", import.meta.url), "utf8");
  expect(source).toContain('wt.sendThenClose(packetManager.logoutDone(mode), 1000, mode === "logout" ? "Player logout" : "Change character")');
  expect(source).not.toContain("wt.close(");
});
