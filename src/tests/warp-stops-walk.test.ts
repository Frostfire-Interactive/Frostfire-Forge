import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const receiver = readFileSync(join(import.meta.dir, "../socket/receiver.ts"), "utf8").replace(/\r\n/g, "\n");
const commands = readFileSync(join(import.meta.dir, "../socket/handlers/commands.ts"), "utf8").replace(/\r\n/g, "\n");
const movement = readFileSync(join(import.meta.dir, "../socket/handlers/movement.ts"), "utf8").replace(/\r\n/g, "\n");

const STOP = "if (player.moving || gameLoop.isPlayerMoving(player.id)) await forceStopPlayerMovement(player);";

function transition(): string {
  const at = receiver.indexOf("export async function transitionPlayerToMap(");
  return receiver.slice(at, receiver.indexOf("setImmediate(async () => {", at));
}

describe("a warp to a map stops the walk under way", () => {
  // The client spawns the player standing on every map it loads. A walk left registered with the game loop went on
  // stepping them across the new map, shown idle: an admin warp clicked while walking did just that.
  test("transitionPlayerToMap stops a walk before the player changes map", () => {
    const warp = transition();
    expect(warp).toContain(STOP);
    expect(warp.indexOf(STOP)).toBeLessThan(warp.indexOf("await handleMapChangeAOI("));
    expect(warp.indexOf(STOP)).toBeLessThan(warp.indexOf("sendPacket(wt, loadMapPacket(wt, mapMetadata, null));"));
  });

  test("but not before a handoff, which carries the player to another node as they are", () => {
    const warp = transition();
    expect(warp.indexOf('if (result === "switched" || result === "gone") return;')).toBeLessThan(warp.indexOf(STOP));
  });

  test("the admin warp command goes through it", () => {
    const at = commands.indexOf('case "WARP": {');
    const warp = commands.slice(at, commands.indexOf('case "WEATHER": {', at));
    expect(warp).toContain("await transitionPlayerToMap(");
  });
});

describe("an admin's right-click teleport walks on from the new spot", () => {
  // Right-clicking while walking teleports the admin and the walk goes on there, the key still held. The client faces
  // a player who jumps standing (as off a teleport portal, which stops the walk): told the walk goes on, it walks.
  const teleport = () => {
    const at = movement.indexOf('case "TELEPORTXY": {');
    return movement.slice(at, movement.indexOf('case "MOUNT": {', at));
  };

  test("TELEPORTXY leaves the walk going", () => {
    expect(teleport()).not.toContain("forceStopPlayerMovement");
  });

  test("and says in its position whether the admin walks on", () => {
    const handler = teleport();
    expect(handler).toContain("const walksOn = !!currentPlayer.moving || gameLoop.isPlayerMoving(currentPlayer.id);");
    expect(handler).toContain("w: walksOn ? 1 : 0");
    expect(handler.indexOf("broadcastToAOI(currentPlayer, packetManager.moveXY(movementData), true);")).toBeGreaterThan(handler.indexOf("w: walksOn ? 1 : 0"));
  });

  test("the position packet carries it in its spare byte (14), which a client that does not know it ignores", async () => {
    const { packetManager } = await import("../socket/packet_manager");
    const [walking] = packetManager.moveXY({ i: 7, d: { x: 10, y: 20, dr: "up" }, s: 0, w: 1 }) as Uint8Array[];
    const [standing] = packetManager.moveXY({ i: 7, d: { x: 10, y: 20, dr: "up" }, s: 0 }) as Uint8Array[];
    expect(walking[14]).toBe(1);
    expect(standing[14]).toBe(0);
    // (the rest as it was: direction and stealth in byte 13)
    expect(walking[13]).toBe(0);
    expect(walking.length).toBe(21);
  });
});
