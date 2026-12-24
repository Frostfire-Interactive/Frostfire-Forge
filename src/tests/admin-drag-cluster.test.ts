import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// An admin drags a player (Ctrl or Shift and the left button). In cluster mode the player may be played on another node
// (a mirror on the admin's node, as after being dropped over another node's part of the map): each step is run there.

const source = readFileSync(join(import.meta.dir, "..", "socket", "handlers", "commands.ts"), "utf8");
const transpiler = new Bun.Transpiler({ loader: "ts" });

function cut(start: string, until: RegExp): string {
  const at = source.indexOf(start);
  if (at < 0) throw new Error(`Not found in the source: ${start}`);
  const rest = source.slice(at);
  const end = rest.search(until);
  if (end < 0) throw new Error(`No end found for: ${start}`);
  return rest.slice(0, end);
}

const make = (names: string[], code: string): ((given: Record<string, any>) => any) =>
  new Function(`"use strict";\n${transpiler.transformSync(`function make({ ${names.join(", ")} }: any) { ${code} }`)}\nreturn make;`)();

const stepSource = cut("export async function dragStep(", /\n}\r?\n/).replace("export async function", "async function") + "\n}";
const tellSource = cut("function tellDrag(", /\n}\r?\n/) + "\n}";
const actionSource = cut(`adminAction("cells-drag", async (target, by, tell, args) => {`, /\n}\);\r?\n/) + "\n});";
const caseSource = cut(`      case "DRAG_PLAYER_START":`, /\n {6}case "COMMAND"/);

function world() {
  const sent: Array<{ to: any; type: string }> = [];
  const stopped: any[] = [];
  const emitted: any[] = [];
  const relayed: string[] = [];
  const moves: any[] = [];
  const saved: any[] = [];
  const draggedPlayersMap = new Map<any, any>();
  const timers: Array<() => void> = [];
  const deps = {
    dragIdle: new Map(),
    DRAG_IDLE_MS: 5_000,
    setTimeout: (run: () => void) => { timers.push(run); return timers.length; },
    clearTimeout: (timer: number) => { if (timer) timers[timer - 1] = () => {}; },
    gameLoop: { isPlayerMoving: () => false },
    forceStopPlayerMovement: async (p: any) => { p.moving = false; stopped.push([p.id, p.mounted === true]); },
    listener: { emit: (event: string, data: any) => { emitted.push([event, data.mounted]); } },
    Events: { PLAYER_MOUNT: "onPlayerMount" },
    draggedPlayersMap,
    packetManager: {
      dragPlayerStart: (d: any) => [{ type: "DRAG_PLAYER_START", d }],
      dragPlayerStop: (d: any) => [{ type: "DRAG_PLAYER_STOP", d }],
      moveXY: (d: any) => [{ type: "MOVEXY", d }],
    },
    sendPacket: (to: any, packet: any[]) => sent.push({ to, type: packet[0].type }),
    filterPlayersByMap: () => [],
    relayToMirrorViewers: (_p: any, packet: any[]) => relayed.push(packet[0].type),
    player: { setLocation: async (...args: any[]) => { saved.push(args); } },
    log: { error: () => {} },
    updatePlayerAOI: async () => {},
    spawnBatchQueue: [],
    despawnBatchQueue: [],
    bumpStateRevision: () => {},
    stateRevision: () => 1,
    broadcastToAOI: (_p: any, packet: any[]) => moves.push(packet[0].d.d),
  };
  const dragStep = make(Object.keys(deps), `${tellSource}\n${stepSource}\nreturn dragStep;`)(deps);
  const told: string[] = [];
  const actions: Record<string, (target: any, by: string, tell: (m: string) => void, args: any) => Promise<void>> = {};
  const actionDeps = {
    adminAction: (name: string, run: any) => { actions[name] = run; },
    isHeld: (target: any) => target.held === true,
    heldNote: () => "held in a scene",
    dragStep,
  };
  make(Object.keys(actionDeps), actionSource)(actionDeps);
  const drag = (target: any, args: any) => actions["cells-drag"](target, "lillious", (m) => told.push(m), args);
  return { stopped, emitted, dragStep, drag, sent, relayed, moves, saved, draggedPlayersMap, timers, told };
}

const hero = () => ({ id: 7, username: "hero", location: { map: "main", position: { x: 100, y: 100, direction: "down" } } });

describe("an admin drag on the player's node", () => {
  test("start holds the player, an update moves them without a check, stop frees and saves them", async () => {
    const w = world();
    const target = hero();
    const admin = { readyState: 1 };
    await w.dragStep(target, "start", 1, 0, 0, admin);
    expect(w.draggedPlayersMap.get(7)).toBe(1);
    expect(w.sent).toEqual([{ to: admin, type: "DRAG_PLAYER_START" }]);
    await w.dragStep(target, "update", 1, 640, 320);
    expect(target.location.position).toMatchObject({ x: 640, y: 320 });
    expect(w.moves).toEqual([{ x: 640, y: 320, dr: "down" }]);
    await w.dragStep(target, "stop", 1, 0, 0, admin);
    expect(w.draggedPlayersMap.has(7)).toBe(false);
    expect(w.saved).toHaveLength(1);
    expect(w.relayed).toEqual(["DRAG_PLAYER_START", "DRAG_PLAYER_STOP"]);
  });
});

describe("a dragged player is held, and always let go", () => {
  test("their walk ends as they are picked up, once", async () => {
    const w = world(), target = { ...hero(), moving: true };
    await w.dragStep(target, "start", 1, 0, 0);
    await w.dragStep(target, "start", 1, 0, 0);
    expect(w.stopped).toEqual([[7, false]]);
    expect(w.emitted).toEqual([]);
  });

  test("a rider is off the mount before the pose is sent, and told once", async () => {
    const w = world(), target: any = { ...hero(), mounted: true, mount_type: "unicorn" };
    await w.dragStep(target, "start", 1, 0, 0);
    await w.dragStep(target, "start", 1, 0, 0);
    expect(target).toMatchObject({ mounted: false, mount_type: null });
    expect(w.stopped).toEqual([[7, false]]);
    expect(w.emitted).toEqual([["onPlayerMount", false]]);
  });

  test("nobody mounts while dragged; getting off is always allowed", () => {
    const moves = readFileSync(join(import.meta.dir, "..", "socket", "handlers", "movement.ts"), "utf8").replace(/\r\n/g, "\n");
    const mount = moves.slice(moves.indexOf('case "MOUNT": {'));
    const check = mount.indexOf("if (!dismounting && isDragged(currentPlayer.id)) {");
    expect(check).toBeGreaterThan(0);
    expect(check).toBeLessThan(mount.indexOf("currentPlayer.mounted = !currentPlayer.mounted;"));
  });

  test("with no word of the drag they are let go, and a word in time keeps them held", async () => {
    const w = world(), target = hero(), admin = { readyState: 1 };
    await w.dragStep(target, "start", 1, 0, 0, admin);
    const first = w.timers.length;
    await w.dragStep(target, "start", 1, 0, 0, admin);
    w.timers.slice(0, first).forEach((run) => run());
    expect(w.draggedPlayersMap.has(7)).toBe(true);
    w.timers.at(-1)!();
    expect(w.draggedPlayersMap.has(7)).toBe(false);
    expect(w.sent.at(-1)).toEqual({ to: admin, type: "DRAG_PLAYER_STOP" });
  });

  test("another admin neither takes over nor ends the drag", async () => {
    const w = world(), target = hero();
    await w.dragStep(target, "start", 1, 0, 0);
    await w.dragStep(target, "start", 2, 0, 0);
    await w.dragStep(target, "stop", 2, 0, 0);
    expect(w.draggedPlayersMap.get(7)).toBe(1);
  });

  test("taken to another map meanwhile: the drag is over and does not move them there", async () => {
    const w = world(), target = hero();
    await w.dragStep(target, "start", 1, 0, 0);
    target.location = { map: "cave", position: { x: 5, y: 5, direction: "down" } };
    await w.dragStep(target, "update", 1, 640, 320);
    expect(target.location.position).toMatchObject({ x: 5, y: 5 });
    expect(w.draggedPlayersMap.has(7)).toBe(false);
  });
});

describe("an admin drag sent from another node (cells-drag)", () => {
  test("runs each step here, in order", async () => {
    const w = world();
    const target = hero();
    await w.drag(target, { by: "lillious", adminId: 1, step: "start" });
    await w.drag(target, { by: "lillious", adminId: 1, step: "update", x: 900, y: 120 });
    expect(target.location.position).toMatchObject({ x: 900, y: 120 });
    await w.drag(target, { by: "lillious", adminId: 1, step: "stop" });
    expect(w.draggedPlayersMap.has(7)).toBe(false);
    expect(w.saved).toHaveLength(1);
  });

  test("a step for a drag not started here, or of no point, is not taken", async () => {
    const w = world();
    const target = hero();
    await w.drag(target, { by: "lillious", adminId: 1, step: "update", x: 900, y: 120 });
    await w.drag(target, { by: "lillious", adminId: 1, step: "stop" });
    expect(target.location.position).toMatchObject({ x: 100, y: 100 });
    expect(w.saved).toHaveLength(0);
    await w.drag(target, { by: "lillious", adminId: 1, step: "start" });
    await w.drag(target, { by: "lillious", adminId: 1, step: "update", x: "a", y: 1 });
    await w.drag(target, { by: "lillious", adminId: 1, step: "fly" });
    expect(target.location.position).toMatchObject({ x: 100, y: 100 });
  });

  test("a player held in a scene is not dragged, and the admin told", async () => {
    const w = world();
    const target = { ...hero(), held: true };
    await w.drag(target, { by: "lillious", adminId: 1, step: "start" });
    expect(w.draggedPlayersMap.has(7)).toBe(false);
    expect(w.told).toEqual(["held in a scene"]);
  });

  test("a drag whose steps stop coming (the admin left) ends where the player is", async () => {
    const w = world();
    const target = hero();
    await w.drag(target, { by: "lillious", adminId: 1, step: "start" });
    await w.drag(target, { by: "lillious", adminId: 1, step: "update", x: 300, y: 300 });
    expect(w.draggedPlayersMap.has(7)).toBe(true);
    w.timers.at(-1)!();
    await Bun.sleep(0);
    expect(w.draggedPlayersMap.has(7)).toBe(false);
    expect(w.saved).toHaveLength(1);
  });
});

test("wiring: the admin's node runs a step itself for a player here, else sends it to the mirror's node", () => {
  expect(caseSource).toContain(`case "DRAG_PLAYER_STOP":`);
  expect(caseSource).toContain(`case "DRAG_UPDATE": {`);
  expect(caseSource).toContain("await dragStep(targetPlayer, step, wt.data.id, x, y, wt);");
  expect(caseSource).toContain("const owner = mirrorOwner(targetPlayerId);");
  expect(caseSource).toContain(`await delivery.runOnPlayerAt(owner, String(targetPlayerId), "cells-drag", {`);
});
