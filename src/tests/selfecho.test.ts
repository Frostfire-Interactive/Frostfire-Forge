import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { databaseModule } from "./setup";

mock.module("../controllers/sqldatabase", () => databaseModule({ default: async () => [] }));

const { loadGameSettings } = await import("../systems/gamesettings/store");
const { SETTINGS } = await import("../systems/gamesettings/registry");
const { STOP_ECHO_AGAIN_MS, agreedStop, walkReachOf, stopClaimOf, moveInputOf, noteInput, predicts, selfEchoDue, selfEchoPacket, sendSelfEcho, sendStopEcho, walkPxPerSecond } = await import("../socket/selfecho");
const { packetManager } = await import("../socket/packet_manager");
const { otherPlayersSpacingMs } = await import("../socket/movement_batch");

await loadGameSettings({ read: async () => [] });

const TICK = 1000 / 60;
const player = (extra: any = {}) => ({ location: { position: { x: 120, y: -40, direction: "right" } }, ...extra });
const conn = (data: any = {}) => ({ readyState: 1, data: { id: 7, ...data } });

describe("a walk input", () => {
  test("a direction as before, or a numbered one from a client that predicts", () => {
    expect(moveInputOf("RIGHT")).toEqual({ direction: "right", seq: null });
    expect(moveInputOf("ABORT")).toEqual({ direction: "abort", seq: null });
    expect(moveInputOf({ d: "UpLeft", q: 65535 })).toEqual({ direction: "upleft", seq: 65535 });
    expect(moveInputOf({ d: "down", q: 70000 })).toEqual({ direction: "down", seq: null });
    expect(moveInputOf({ d: "down", q: -1 })).toEqual({ direction: "down", seq: null });
    expect(moveInputOf({ d: "down", q: 1.5 })).toEqual({ direction: "down", seq: null });
    expect(moveInputOf(null)).toEqual({ direction: "", seq: null });
  });

  test("a numbered input marks the connection as predicting and the echoes are counted from it", () => {
    const wt = conn();
    const p: any = player();
    noteInput(wt, p, { direction: "right", seq: null }, 5);
    expect(predicts(wt)).toBe(false);
    noteInput(wt, p, { direction: "right", seq: 9 }, 50);
    expect(predicts(wt)).toBe(true);
    expect(p._inputSeq).toBe(9);
    expect(p._inputAt).toBe(50);
  });
});

describe("how often a player hears their own position", () => {
  test("every step when the client does not predict", () => {
    const p: any = player({ _selfEchoAt: 100, _echoSpeed: walkPxPerSecond(player()) });
    expect(selfEchoDue(conn(), p, 101, 10, TICK)).toBe(true);
  });

  test("at the setting's rate when it does, and at once when the speed changes", () => {
    const wt = conn({ predicts: true });
    const p: any = player({ _selfEchoAt: 1000, _echoSpeed: walkPxPerSecond(player()) });
    expect(selfEchoDue(wt, p, 1050, 10, TICK)).toBe(false);
    // 100 ms at 10 a second, less half a tick so a step that lands a little early still sends.
    expect(selfEchoDue(wt, p, 1000 + 100 - TICK / 2, 10, TICK)).toBe(true);
    p.mounted = true;
    expect(selfEchoDue(wt, p, 1001, 10, TICK)).toBe(true);
    expect(selfEchoDue(wt, player(), 0, 10, TICK)).toBe(true);
  });

  test("the speed is the engine's whole px step a 30 Hz tick, times 30", () => {
    expect(walkPxPerSecond(player())).toBe(180);
    expect(walkPxPerSecond(player({ slowMultiplier: 0.5 }))).toBe(90);
  });
});

describe("the answer's bytes", () => {
  test("the plain 21 bytes, then the input, the ms walked, the speed and the stop", () => {
    const p: any = player({ _inputSeq: 513, _inputAt: 1000, isStealth: true });
    const [bytes] = selfEchoPacket(conn(), p, 1250.4, 3, true) as Uint8Array[];
    expect(bytes.length).toBe(30);
    const view = new DataView(bytes.buffer);
    expect(bytes[0]).toBe(0x02);
    expect(view.getUint32(1, true)).toBe(7);
    expect(view.getInt32(5, true)).toBe(120);
    expect(view.getInt32(9, true)).toBe(-40);
    expect(bytes[13] & 0x0f).toBe(3);
    expect(bytes[13] >> 4).toBe(1);
    expect(view.getUint16(21, true)).toBe(513);
    expect(view.getUint32(23, true)).toBe(250);
    expect(view.getUint16(27, true)).toBe(1800);
    expect(bytes[29]).toBe(1);
  });

  test("other players' moves keep their 21 bytes", () => {
    const [bytes] = packetManager.moveXY({ i: 1, d: { x: 0, y: 0, dr: "down" }, r: 0, s: 0 }) as Uint8Array[];
    expect(bytes.length).toBe(21);
  });
});

describe("a stop", () => {
  test("is told to a predicting player at once and again a little later while it stays stopped", () => {
    const sent: Uint8Array[] = [];
    const timers: Array<() => void> = [];
    const wt = conn({ predicts: true });
    const p: any = player({ _inputSeq: 4 });
    sendStopEcho(wt, p, (_wt, packet) => sent.push(packet[0]), () => 1, ((fn: () => void, ms: number) => {
      expect(ms).toBe(STOP_ECHO_AGAIN_MS);
      timers.push(fn);
      return 0;
    }) as any);
    expect(sent.length).toBe(1);
    expect(sent[0][29]).toBe(1);
    timers[0]();
    expect(sent.length).toBe(2);
  });

  test("is not told again once the player walks on or sent a newer input", () => {
    const sent: unknown[] = [];
    const timers: Array<() => void> = [];
    const timer = ((fn: () => void) => (timers.push(fn), 0)) as any;
    const wt = conn({ predicts: true });
    const walked: any = player({ _inputSeq: 4 });
    sendStopEcho(wt, walked, (_w, packet) => sent.push(packet), () => 1, timer);
    walked.moving = true;
    timers[0]();
    const newer: any = player({ _inputSeq: 4 });
    sendStopEcho(wt, newer, (_w, packet) => sent.push(packet), () => 1, timer);
    newer._inputSeq = 5;
    timers[1]();
    expect(sent.length).toBe(2);
  });

  test("is not sent to a client that does not predict (it hears every step as before)", () => {
    const sent: unknown[] = [];
    sendStopEcho(conn(), player(), (_w, packet) => sent.push(packet), () => 1, (() => 0) as any);
    expect(sent.length).toBe(0);
  });

  test("an answer remembers when it went and at what speed", () => {
    const p: any = player();
    sendSelfEcho(conn({ predicts: true }), p, () => {}, 77, 1);
    expect(p._selfEchoAt).toBe(77);
    expect(p._echoSpeed).toBe(180);
  });
});

describe("a stop the client says where it made", () => {
  const open = () => false;
  const far = { x: 100, y: 100, px: 1000 };
  test("the point is read from the stop when it is whole px", () => {
    expect(stopClaimOf({ d: "ABORT", q: 3, x: 10, y: -4 })).toEqual({ x: 10, y: -4 });
    expect(stopClaimOf({ d: "ABORT", q: 3, x: 10.5, y: 4 })).toBeNull();
    expect(stopClaimOf({ d: "ABORT", q: 3 })).toBeNull();
    expect(stopClaimOf("ABORT")).toBeNull();
  });

  test("taken when it is within the allowance on each axis and open", () => {
    expect(agreedStop({ x: 100, y: 100 }, { x: 103, y: 98 }, 6, open, far)).toEqual({ x: 103, y: 98 });
    expect(agreedStop({ x: 100, y: 100 }, { x: 106, y: 100 }, 6, open, far)).toEqual({ x: 106, y: 100 });
  });

  test("not taken past the allowance, into a wall, when off, or when not said", () => {
    expect(agreedStop({ x: 100, y: 100 }, { x: 107, y: 100 }, 6, open, far)).toBeNull();
    expect(agreedStop({ x: 100, y: 100 }, { x: 103, y: 100 }, 6, () => true, far)).toBeNull();
    expect(agreedStop({ x: 100, y: 100 }, { x: 103, y: 100 }, 0, open, far)).toBeNull();
    expect(agreedStop({ x: 100, y: 100 }, null, 6, open, far)).toBeNull();
  });

  test("never further from where the walk began than it can have gone: a stop cannot add distance", () => {
    // Walked 1 px short of its reach: a point 4 px on is past it, one 1 px on is not.
    const reach = { x: 0, y: 100, px: 101 };
    expect(agreedStop({ x: 100, y: 100 }, { x: 104, y: 100 }, 6, open, reach)).toBeNull();
    expect(agreedStop({ x: 100, y: 100 }, { x: 101, y: 100 }, 6, open, reach)).toEqual({ x: 101, y: 100 });
    // Back toward the start is always within it; sideways off the line is held to it as well.
    expect(agreedStop({ x: 100, y: 100 }, { x: 96, y: 100 }, 6, open, reach)).toEqual({ x: 96, y: 100 });
    expect(agreedStop({ x: 100, y: 100 }, { x: 100, y: 102 }, 6, open, { x: 100, y: 100, px: 1 })).toBeNull();
    expect(agreedStop({ x: 100, y: 100 }, { x: 101, y: 100 }, 6, open, null)).toBeNull();
  });

  test("a walk's reach: its first step, then the walk speed for the time since, and a px", () => {
    expect(walkReachOf(player(), 0)).toBeNull();
    const p: any = player({ _walkStart: { x: 50, y: 60, at: 1000 } });
    const reach = walkReachOf(p, 1500, TICK)!;
    expect(reach.x).toBe(50);
    expect(reach.y).toBe(60);
    expect(reach.px).toBeCloseTo((180 * (500 + TICK)) / 1000 + 1, 5);
    p.slowMultiplier = 0.5;
    expect(walkReachOf(p, 1500, TICK)!.px).toBeCloseTo((90 * (500 + TICK)) / 1000 + 1, 5);
  });

  test("the point the engine has is taken without a test", () => {
    expect(agreedStop({ x: 100, y: 100 }, { x: 100, y: 100 }, 6, () => true, far)).toEqual({ x: 100, y: 100 });
  });
});

describe("the two settings", () => {
  test("own position updates and other players' movement, each its own setting in Movement", () => {
    const self = SETTINGS.find((s: any) => s.key === "selfPositionRate") as any;
    const others = SETTINGS.find((s: any) => s.key === "otherPlayersRate") as any;
    expect(self).toMatchObject({ section: "Movement", kind: "number", default: 10, min: 1, max: 120, integer: true });
    expect(others).toMatchObject({ section: "Movement", kind: "number", default: 30, min: 5, max: 120, integer: true });
    expect(SETTINGS.find((s: any) => s.key === "stopAgreementPx")).toMatchObject({ section: "Movement", kind: "number", default: 6, min: 0, max: 32, integer: true });
  });

  test("other players' rate spaces the movement flushes; at the tick rate or above every tick flushes", () => {
    expect(otherPlayersSpacingMs(30, TICK)).toBeCloseTo(1000 / 30, 5);
    expect(otherPlayersSpacingMs(60, TICK)).toBe(0);
    expect(otherPlayersSpacingMs(120, TICK)).toBe(0);
    expect(otherPlayersSpacingMs(0, TICK)).toBe(1000);
  });
});

test("wiring: the walk numbers its input, paces the echo, and every stop tells a predicting client", () => {
  const movement = readFileSync(join(import.meta.dir, "..", "socket", "handlers", "movement.ts"), "utf8");
  expect(movement).toContain("const input = moveInputOf(data);");
  expect(movement).toContain("noteInput(wt, currentPlayer, input, performance.now());");
  expect(movement).toContain("if (predicts(wt)) sendSelfEcho(wt, currentPlayer, sendPacket, performance.now(), movementData.r);");
  // The client's stop point is set before the walk is stopped, so the stop echo and the others' last move carry it.
  const agree = movement.indexOf('agreedStop(position, stopClaimOf(data), setting("stopAgreementPx")');
  expect(agree).toBeGreaterThan(-1);
  expect(movement.indexOf("await forceStopPlayerMovement(currentPlayer);", agree)).toBeGreaterThan(agree);
  expect(movement).toContain("walkReachOf(currentPlayer, stopAt)");
  // The walk's start is set as it starts from standing, before its first step.
  const start = movement.indexOf("currentPlayer._walkStart = {");
  expect(start).toBeGreaterThan(movement.indexOf("if (!wasAlreadyMoving) {"));
  expect(start).toBeLessThan(movement.indexOf("await movePlayer();", start));
  expect(agree).toBeGreaterThan(movement.indexOf('if (direction === "abort") {'));
  const receiver = readFileSync(join(import.meta.dir, "..", "socket", "receiver.ts"), "utf8");
  const stop = receiver.indexOf("export async function forceStopPlayerMovement");
  expect(stop).toBeGreaterThan(-1);
  expect(receiver.indexOf("sendStopEcho(wt, target, sendPacket, () => globalStateRevision);", stop)).toBeGreaterThan(stop);
  expect(receiver).toContain('otherPlayersSpacingMs(setting("otherPlayersRate"))');
});

// Turns: the walk an input replaced goes on while the input is handled, and a turn blends as the client's walk does.

const turnSource = readFileSync(join(import.meta.dir, "..", "socket", "handlers", "movement.ts"), "utf8");

test("a walk replaced by a newer input goes on stepping while that input is handled, and stops only if never taken over", () => {
  const body = turnSource.slice(turnSource.indexOf("const movePlayer = async () => {"));
  const check = body.slice(0, body.indexOf("if (spellEffects.isStunned(currentPlayer))"));
  // Before: any newer input stopped the walk at the next tick, and told a predicting client so (it stood, key held).
  expect(check).not.toMatch(/if \(currentPlayer\._moveSeq !== moveSeq\) \{\s*await forceStopPlayerMovement/);
  expect(check).toContain("currentPlayer._moveSeq !== moveSeq && performance.now() - Number(currentPlayer._moveSeqAt ?? 0) > SUPERSEDED_WALK_MS");
  expect(turnSource).toContain("currentPlayer._moveSeqAt = arrivedAt;");
});

test("an input that is not walked ends the walk it replaced itself", () => {
  const invalid = turnSource.slice(turnSource.indexOf("if (!VALID_DIRECTIONS.has(direction)) {"));
  expect(invalid.slice(0, invalid.indexOf("return;"))).toContain("await forceStopPlayerMovement(currentPlayer);");
  const stunned = turnSource.slice(turnSource.indexOf("if ((currentPlayer.stunnedUntil && currentPlayer.stunnedUntil > Date.now()) || modifierFlag(currentPlayer, \"no_move\")) {"));
  expect(stunned.slice(0, stunned.indexOf("return;"))).toContain("await forceStopPlayerMovement(currentPlayer);");
});

test("a turn blends from the direction walked until now, counted from when its input came", () => {
  const turn = turnSource.slice(turnSource.indexOf("} else if (currentPlayer._movementState.targetDirection !== direction) {"));
  const body = turn.slice(0, turn.indexOf("\n        }\n"));
  expect(body).toContain("currentPlayer._movementState.currentDirection = currentPlayer._movementState.targetDirection;");
  expect(body).toContain("currentPlayer._movementState.directionChangeTime = arrivedAt;");
  // The same direction again is no turn: the blend is not started over.
  expect(turnSource).not.toContain("directionChangeTime = Date.now()");
  const step = turnSource.slice(turnSource.indexOf("let blended = false;"));
  expect(step.slice(0, 2000)).toContain("const weight = turnWeight(stepFrom, stepAt, turnAt, TURN_BLEND_MS);");
  expect(turnSource).toContain("let exactStep = blended;");
});

test("the turn weight is the mean of the blend over a step: none before, all after, a half over the whole blend", async () => {
  const { turnWeight, TURN_BLEND_MS } = await import("../socket/selfecho");
  expect(TURN_BLEND_MS).toBe(50);
  expect(turnWeight(0, 10, 20)).toBe(0);
  expect(turnWeight(100, 120, 20)).toBe(1);
  expect(turnWeight(20, 70, 20)).toBeCloseTo(0.5, 10);
  expect(turnWeight(10, 30, 20)).toBeCloseTo(0.05, 10);
  let sum = 0;
  for (let s = 0; s < 100; s++) sum += turnWeight(s, s + 1, 37.5) / 100;
  expect(turnWeight(0, 100, 37.5)).toBeCloseTo(sum, 10);
});

test("a blended step is taken as its share of whole-px steps, not rounded to a whole px first", async () => {
  const { scaledStep, scaledStepExact } = await import("../services/tickrate");
  // 6 px a 30 Hz tick, a third of the way through a turn from standing still on this axis: 2 px a 30 Hz tick.
  expect(scaledStepExact(2, 0, 60)).toEqual({ move: 1, carry: 0 });
  expect(scaledStepExact(1.8, 0, 60).carry).toBeCloseTo(-0.1, 10);
  // scaledStep would have rounded 1.8 to 2 first.
  expect(scaledStep(1.8, 0, 60)).toEqual({ move: 1, carry: 0 });
});

// Timed steps: a predicting client's walk is stepped by the time since the last step, and a stop is weighed against
// where the walk is as it arrives.

test("where a walking player is between steps: the last step, its carry and the walk since, at the turn's blend", async () => {
  const { walkAheadOf } = await import("../socket/selfecho");
  const units = { right: { dx: 1, dy: 0 }, down: { dx: 0, dy: 1 } };
  const p: any = {
    moving: true, location: { position: { x: 100, y: 50 } }, _stepCarry: { x: 0.25, y: 0 }, _lastStepAt: 1000,
    _movementState: { currentDirection: "right", targetDirection: "right", directionChangeTime: 0 },
  };
  const px = walkPxPerSecond(p);
  const ahead = walkAheadOf(p, 1010, units, 1000 / 60);
  expect(ahead.x).toBeCloseTo(100.25 + px * 0.01, 6);
  expect(ahead.y).toBe(50);
  // Never more than a tick ahead of the last step.
  expect(walkAheadOf(p, 5000, units, 1000 / 60).x).toBeCloseTo(100.25 + (px * (1000 / 60)) / 1000, 6);
  // Standing: the position itself.
  expect(walkAheadOf({ ...p, moving: false }, 1010, units)).toEqual({ x: 100.25, y: 50 });
  // Through a turn to down that began at the last step: the mean of the blend over those 10 ms is a tenth.
  p._movementState = { currentDirection: "right", targetDirection: "down", directionChangeTime: 1000 };
  const turned = walkAheadOf(p, 1010, units, 1000 / 60);
  expect(turned.x).toBeCloseTo(100.25 + 0.9 * px * 0.01, 6);
  expect(turned.y).toBeCloseTo(50 + 0.1 * px * 0.01, 6);
});

test("a stop is weighed against where the walk is, and taken where the client stopped", () => {
  const reach = { x: 0, y: 0, px: 1000 };
  // The last step is 5 px behind the walk's point now: the claim 1 px from that point is agreed.
  expect(agreedStop({ x: 100, y: 0 }, { x: 106, y: 0 }, 6, () => false, reach, { x: 105, y: 0 })).toEqual({ x: 106, y: 0 });
  // Weighed against the last step alone, as before, the same claim is 6 px off: agreed only just.
  expect(agreedStop({ x: 100, y: 0 }, { x: 107, y: 0 }, 6, () => false, reach)).toBeNull();
});

test("wiring: a predicting client's walk is stepped by time, starts with no step at once, and its stop is weighed ahead", () => {
  const timed = turnSource.slice(turnSource.indexOf("let exactStep = blended;"));
  const body = timed.slice(0, timed.indexOf("const before = {"));
  expect(body).toContain("if (predicts(wt) && !catchingUp) {");
  expect(body).toContain("const share = Math.max(0, Math.min(TIMED_STEP_MAX_TICKS, (stepAt - stepFrom) / TICK_MS));");
  expect(turnSource).toContain("takeStep(currentPlayer, direction, stepX, stepY, exactStep);");
  const start = turnSource.slice(turnSource.indexOf("if (predicts(wt) && catchUp === 0) {"));
  expect(start.slice(0, 400)).toContain("currentPlayer._lastStepAt = arrivedAt;");
  expect(turnSource).toContain("walkReachOf(currentPlayer, stopAt), walkAheadOf(currentPlayer, stopAt, getDirectionOffsets(1)));");
});

// A node swap: the new node takes the spot a predicting client's walk has the player at, when near, once.

test("a handoff claim is a MOVEXY with h: 1 and a whole-px spot, taken once and only soon after landing", async () => {
  const { handoffClaimOf, takeHandoffClaim, HANDOFF_CLAIM_MS } = await import("../socket/selfecho");
  expect(handoffClaimOf({ d: "LEFT", q: 3, x: 10, y: 20, h: 1 })).toEqual({ x: 10, y: 20 });
  expect(handoffClaimOf({ d: "LEFT", q: 3, x: 10, y: 20 })).toBeNull();
  expect(handoffClaimOf({ d: "LEFT", q: 3, x: 10.5, y: 20, h: 1 })).toBeNull();
  expect(handoffClaimOf("LEFT")).toBeNull();
  const wt: any = { data: { handoffClaimUntil: 1000 + HANDOFF_CLAIM_MS } };
  expect(takeHandoffClaim(wt, 1000 + HANDOFF_CLAIM_MS + 1)).toBe(false);
  expect(takeHandoffClaim(wt, 1500)).toBe(true);
  // Once.
  expect(takeHandoffClaim(wt, 1600)).toBe(false);
  expect(takeHandoffClaim({ data: {} }, 1)).toBe(false);
});

test("a handoff claim is agreed within the allowance of where the walk is, and only on an open spot", async () => {
  const { agreedHandoff } = await import("../socket/selfecho");
  const open = () => false;
  expect(agreedHandoff({ x: 100, y: 50 }, { x: 92, y: 50 }, 16, open)).toEqual({ x: 92, y: 50 });
  expect(agreedHandoff({ x: 100, y: 50 }, { x: 83, y: 50 }, 16, open)).toBeNull();
  expect(agreedHandoff({ x: 100, y: 50 }, { x: 92, y: 50 }, 0, open)).toBeNull();
  expect(agreedHandoff({ x: 100, y: 50 }, { x: 92, y: 50 }, 16, () => true)).toBeNull();
});

test("wiring: the new node opens the claim on landing and the walk takes an agreed claim, timed from it", () => {
  const receiver = readFileSync(join(import.meta.dir, "..", "socket", "receiver.ts"), "utf8");
  expect(receiver).toContain("wt.data.handoffClaimUntil = performance.now() + HANDOFF_CLAIM_MS;");
  const claim = turnSource.slice(turnSource.indexOf("const handoffClaim = handoffClaimOf(data);"));
  const body = claim.slice(0, claim.indexOf("break;"));
  expect(body).toContain("if (handoffClaim && predicts(wt) && currentPlayer._moveSeq === moveSeq && takeHandoffClaim(wt, performance.now())) {");
  expect(body).toContain(`agreedHandoff(walkAheadOf(currentPlayer, claimAt, getDirectionOffsets(1)), handoffClaim, setting("handoffAgreementPx"),`);
  expect(body).toContain("currentPlayer._lastStepAt = claimAt;");
  expect(body).toContain("currentPlayer._stepCarry = undefined;");
});

test("the node swap agreement is its own game setting, 0 to 64 px, 16 by default", () => {
  const entry: any = (SETTINGS as any[]).find((s) => s.key === "handoffAgreementPx");
  expect(entry).toBeDefined();
  expect(entry.default).toBe(16);
  expect(entry.min).toBe(0);
  expect(entry.max).toBe(64);
  expect(entry.section).toBe("Movement");
});
