import { afterEach, describe, expect, test } from "bun:test";
import { listener } from "../modules/event_bus";
import playerCache from "../services/playermanager";
import { areDueling, duelDamageFilter, duelTick, forfeitDuel, isInDuel, onPlayerDisconnect, startDuel } from "../systems/duels";
import { Events } from "../systems/events";
import { SETTINGS, validateValue } from "../systems/gamesettings/registry";
import { setting, textSetting } from "../systems/gamesettings/store";

let made = 0;
const players: any[] = [];
/** A player standing somewhere, with what was sent to them kept. */
function stand(x: number, y: number, map = "duelmap"): any {
  const id = `duelist-${++made}`;
  const frames: unknown[] = [];
  const p = { id, username: `duelist${made}`, location: { map, position: { x, y, direction: "down" } }, stats: { health: 100, total_max_health: 100 }, wt: { send: (frame: unknown) => frames.push(frame) }, frames };
  playerCache.add(id, p);
  players.push(p);
  return p;
}

const ended: any[] = [];
const started: any[] = [];
listener.on(Events.DUEL_ENDED, (event: any) => ended.push(event));
listener.on(Events.DUEL_STARTED, (event: any) => started.push(event));

/** The time the countdown of a duel begun now is over. */
const afterCountdown = (): number => Date.now() + setting("duelCountdownSeconds") * 1000 + 1;

afterEach(() => {
  for (const p of players.splice(0)) {
    forfeitDuel(p.id);
    playerCache.remove(p.id);
  }
  ended.length = 0;
  started.length = 0;
});

describe("duel settings", () => {
  test("every duel setting has a default that can be saved again", () => {
    const duelSettings = SETTINGS.filter((d) => d.section === "Duels");
    expect(duelSettings.length).toBeGreaterThan(0);
    for (const d of duelSettings) expect(validateValue(d, d.default, { maxLevel: 0 })).toMatchObject({ ok: true });
  });

  test("the center marker is read as the text it is", () => {
    expect(textSetting("duelCenterMarker")).toBe("flag");
  });
});

describe("a duel from start to end", () => {
  test("accepting a duel puts both players in it and tells them of the countdown", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    expect(isInDuel(a.id)).toBe(true);
    expect(isInDuel(b.id)).toBe(true);
    expect(a.frames.length).toBe(1);
    expect(b.frames.length).toBe(1);
    // It has not begun: no blow belongs to it yet.
    expect(areDueling(a.id, b.id)).toBe(false);
    expect(started.length).toBe(0);
  });

  test("the duel begins once the countdown is over", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    duelTick(Date.now() + 1000);
    expect(areDueling(a.id, b.id)).toBe(false);
    duelTick(afterCountdown());
    expect(areDueling(a.id, b.id)).toBe(true);
    expect(started.length).toBe(1);
  });

  test("a blow that would kill leaves 1 health and ends the duel for who dealt it", async () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    expect(duelDamageFilter(a.id, b.id, 100, 30)).toMatchObject({ damage: 30, blocked: false });
    expect(ended.length).toBe(0);
    expect(duelDamageFilter(a.id, b.id, 70, 500)).toMatchObject({ damage: 69, blocked: false });
    await Promise.resolve();
    expect(ended.length).toBe(1);
    expect(ended[0].reason).toBe("defeat");
    expect(ended[0].winner.id).toBe(a.id);
    expect(isInDuel(a.id)).toBe(false);
    expect(isInDuel(b.id)).toBe(false);
  });

  test("a player who is not in the duel does no damage to one who is", () => {
    const a = stand(100, 100), b = stand(140, 100), other = stand(120, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    expect(duelDamageFilter(other.id, a.id, 100, 10).blocked).toBe(true);
    expect(duelDamageFilter(a.id, other.id, 100, 10).blocked).toBe(true);
  });

  test("leaving the game ends the duel for the one who stayed", () => {
    const a = stand(100, 100), b = stand(140, 100);
    startDuel(a, b);
    duelTick(afterCountdown());
    onPlayerDisconnect(b.id);
    expect(ended.length).toBe(1);
    expect(ended[0].reason).toBe("disconnect");
    expect(ended[0].winner.id).toBe(a.id);
    expect(isInDuel(a.id)).toBe(false);
  });
});
