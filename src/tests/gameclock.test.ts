import { afterEach, describe, expect, mock, test } from "bun:test";
import * as clock from "../systems/gameclock";
import { clockOffsetSeconds as realOffset, resetWeatherApi } from "../systems/weatherapi";
import { npcHours } from "../systems/gamesettings/store";
import { receiverSource } from "./receiver-source";

const HOUR = 3600;
afterEach(() => { clock.setClockShift(0); resetWeatherApi(); });

describe("a time written after /time", () => {
  test("24 hours, am and pm, and the words", () => {
    const read: Record<string, number> = { "21:30": 21.5, "9:30 pm": 21.5, "9pm": 21, "21": 21, "0:00": 0, "12am": 0, "12 PM": 12, "7:05": 7 + 5 / 60, day: 12, night: 0 };
    for (const [words, hours] of Object.entries(read)) expect([words, clock.parseTimeOfDay(words)]).toEqual([words, Math.round(hours * HOUR)]);
  });

  test("anything else is no time", () => {
    for (const words of ["", "24:00", "9:60", "13pm", "0am", "noonish", "-3", "9:5", "1e1", "9 30"]) expect([words, clock.parseTimeOfDay(words)]).toEqual([words, null]);
  });

  test("is told as the client's clock writes it", () => {
    expect([0, 9.5, 12, 21.5].map((hours) => clock.writtenTime(hours * HOUR))).toEqual(["12:00 AM", "9:30 AM", "12:00 PM", "9:30 PM"]);
  });
});

describe("the game's clock", () => {
  test("shows the time set from any time of day, moved by half a day at most, and runs on", () => {
    for (let hour = 0; hour < 24; hour++) {
      const now = new Date(Date.UTC(2026, 11, 24, hour, 17, 5));
      for (const target of [0, 5.5, 12, 23.75]) {
        clock.setTimeOfDay(target * HOUR, now);
        expect(clock.timeOfDay(now)).toBe(target * HOUR);
        expect(Math.abs(clock.clockShift())).toBeLessThanOrEqual(12 * HOUR);
        expect(clock.timeOfDay(new Date(now.getTime() + 90_000))).toBe((target * HOUR + 90) % (24 * HOUR));
      }
    }
  });

  test("clients keep their own local time until it is set, and again after a reset", () => {
    expect(clock.shownOffsetSeconds()).toBeNull();
    clock.setClockShift(2 * HOUR);
    expect(clock.shownOffsetSeconds()).toBe(realOffset() + 2 * HOUR);
    clock.setClockShift(0);
    expect(clock.shownOffsetSeconds()).toBeNull();
  });

  test("NPCs keep their hours by it", () => {
    clock.setClockShift(3 * HOUR);
    expect(npcHours().utcOffset).toBe(realOffset() + 3 * HOUR);
  });

  test("a shift from another node that is no number is none", () => {
    clock.setClockShift("x");
    expect(clock.clockShift()).toBe(0);
  });
});

describe("/time", () => {
  const source = receiverSource(), start = source.indexOf('\n          case "TIME": {');
  const block = source.slice(start, source.indexOf('\n          case "GIVE": {', start));
  const body = new Bun.Transpiler({ loader: "ts" }).transformSync(`async function run({ currentPlayer, args, wt, sendPacket, packetManager, gameClock, showClockHere, tellPeers, log }: any) { switch ("TIME") {${block}\n} }`);
  const command = new Function(`"use strict";\n${body}\nreturn run;`)();
  const run = async (line: string, permissions = ["admin.time"]) => {
    const told: string[] = [], showClockHere = mock(() => {}), tellPeers = mock(async () => true);
    await command({
      currentPlayer: { username: "boss", permissions }, args: line ? line.split(" ") : [], wt: {}, sendPacket: (_wt: unknown, packet: string) => told.push(packet),
      packetManager: { notify: ({ message }: { message: string }) => message }, gameClock: clock, showClockHere, tellPeers, log: { info: () => {} },
    });
    return { told: told.join("|"), shown: showClockHere.mock.calls.length, peers: tellPeers.mock.calls as unknown[][] };
  };

  test("sets the time for everyone, here and on the other nodes, and reset takes it back", async () => {
    const set = await run("9:30 pm");
    expect(set.told).toBe("The time is now 9:30 PM for everyone");
    expect(set.shown).toBe(1);
    expect(set.peers).toEqual([["clock", { shift: clock.clockShift() }]]);
    expect(clock.writtenTime(clock.timeOfDay())).toBe("9:30 PM");
    const reset = await run("reset", ["admin.*"]);
    expect(reset.told).toStartWith("Back to the real time: ");
    expect(reset.peers).toEqual([["clock", { shift: 0 }]]);
    expect(clock.clockShift()).toBe(0);
  });

  test("alone it tells the time and changes nothing", async () => {
    const { told, shown, peers } = await run("");
    expect(told).toContain("the real time");
    expect([shown, peers.length, clock.clockShift()]).toEqual([0, 0, 0]);
  });

  test("a word that is no time, and an admin without the permission, change nothing", async () => {
    expect((await run("teatime")).told).toStartWith("Usage: /time");
    expect((await run("night", ["admin.weather"])).told).toBe("You don't have permission to use this command");
    expect(clock.clockShift()).toBe(0);
  });
});
