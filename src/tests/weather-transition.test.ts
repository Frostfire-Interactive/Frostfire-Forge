import { describe, expect, test } from "bun:test";
import { STEP_MS, coverOf, isWet, turnMs, weatherAt } from "../systems/weathertransition";

const MIN = 60_000;
const row = (name: string, over: Partial<WeatherData> = {}): WeatherData => ({
  name, temperature: 60, humidity: 40, wind_speed: 0, wind_direction: "none", precipitation: 0, ambience: 0, clouds: null, ...over,
});
const clear = row("clear");
const rainy = row("rainy", { precipitation: 50, humidity: 85, wind_speed: 6, wind_direction: "left", ambience: 0.5 });
const storm = row("thunderstorm", { precipitation: 80, wind_speed: 25, wind_direction: "right", ambience: 0.8 });
// a stretch of an hour, from 0 to 60 minutes
const from = 0, until = 60 * MIN;
const at = (minutes: number) => minutes * MIN;

describe("the turn from one weather to the next", () => {
  test("takes a quarter of the stretch at most, five minutes at the longest, in whole steps", () => {
    expect(turnMs(60 * MIN)).toBe(5 * MIN);
    expect(turnMs(8 * MIN)).toBe(2 * MIN);
    expect(turnMs(MIN)).toBe(0);
  });

  test("away from the turns, the weather is the stretch's own", () => {
    expect(weatherAt(clear, rainy, clear, at(30), from, until)).toEqual(rainy);
    expect(weatherAt(rainy, clear, rainy, at(30), from, until)).toEqual(clear);
  });

  test("before rain the clouds build, the wind picks up from the rain's side and the light dims", () => {
    const before = weatherAt(clear, clear, rainy, at(54), from, until);
    expect(before).toEqual(clear);
    const start = weatherAt(clear, clear, rainy, at(55), from, until);
    const late = weatherAt(clear, clear, rainy, at(59.9), from, until);
    expect(start.clouds).toBe(coverOf(clear));
    expect(late.clouds!).toBeGreaterThan(70);
    expect(late.wind_speed).toBeGreaterThan(0);
    expect(late.wind_direction).toBe("left");
    expect(late.ambience).toBeGreaterThan(0);
    expect(late.precipitation).toBe(0);
  });

  test("rain starts light and builds to its full amount", () => {
    const first = weatherAt(clear, rainy, clear, at(0), from, until);
    const later = weatherAt(clear, rainy, clear, at(3), from, until);
    expect(first.precipitation).toBeLessThan(rainy.precipitation * 0.25);
    expect(later.precipitation).toBeGreaterThan(first.precipitation);
    expect(weatherAt(clear, rainy, clear, at(5), from, until).precipitation).toBe(rainy.precipitation);
  });

  test("rain tapers off before a dry stretch, and the sky clears slowly after it", () => {
    const tapering = weatherAt(clear, rainy, clear, at(59.9), from, until);
    expect(tapering.precipitation).toBeLessThan(rainy.precipitation * 0.4);
    expect(tapering.precipitation).toBeGreaterThan(0);
    const clearing = weatherAt(rainy, clear, clear, at(0), from, until);
    expect(clearing.clouds!).toBeGreaterThan(70);
    expect(clearing.precipitation).toBe(0);
    expect(weatherAt(rainy, clear, clear, at(4.5), from, until).clouds!).toBeLessThan(clearing.clouds!);
  });

  test("moves on in whole steps, so every node shows the same weather in the same step", () => {
    expect(weatherAt(clear, clear, storm, at(56) + 1, from, until)).toEqual(weatherAt(clear, clear, storm, at(56) + STEP_MS - 1, from, until));
    expect(weatherAt(clear, clear, storm, at(56) + STEP_MS, from, until)).not.toEqual(weatherAt(clear, clear, storm, at(56), from, until));
  });

  test("rain into a storm, or one dry weather into another, needs no turn", () => {
    expect(weatherAt(rainy, storm, rainy, at(0), from, until)).toEqual(storm);
    expect(weatherAt(clear, row("fog"), clear, at(59), from, until)).toEqual(row("fog"));
  });

  test("a weather rains or snows when it is drawn wet and has precipitation", () => {
    expect(isWet(rainy)).toBe(true);
    expect(isWet(row("snowy", { precipitation: 0 }))).toBe(false);
    expect(isWet(row("blizzard", { precipitation: 80 }))).toBe(false);
    expect(coverOf(row("cloudy"))).toBe(85);
    expect(coverOf(row("clear", { clouds: 50 }))).toBe(50);
  });
});
