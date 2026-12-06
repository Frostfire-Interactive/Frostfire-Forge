import { beforeEach, describe, expect, test } from "bun:test";
import { COVER_SECONDS, MELT_SECONDS, REPLAY_MS, clearSnow, replaySnow, snowFalling, snowOn, stepSnowCover } from "../systems/snowsettle";

const snowing = { precipitation: 100, temperature: 20 };
const warm = { precipitation: 0, temperature: 50 };

describe("settled snow, kept by the server per world", () => {
  beforeEach(() => clearSnow());

  test("falls in snowy weather and in rain below freezing", () => {
    expect(snowFalling("snowy", { precipitation: 40 })).toBe(0.4);
    expect(snowFalling("thunderstorm", { precipitation: 50, temperature: 10 })).toBe(0.5);
    expect(snowFalling("rainy", { precipitation: 50, temperature: 40 })).toBe(0);
  });

  test("builds slowly, stays while freezing and melts once not", () => {
    expect(stepSnowCover(0, 1, 20, COVER_SECONDS / 2)).toBeCloseTo(0.5);
    expect(stepSnowCover(0.5, 0, 20, 3600)).toBe(0.5);
    expect(stepSnowCover(0.5, 0, 50, MELT_SECONDS / 2)).toBeCloseTo(0);
  });

  test("each change of weather moves the snow on by the weather the world had until then", () => {
    expect(snowOn("w", "snowy", snowing, 0)).toBe(0);
    // ten minutes of snow, then it turns warm
    expect(snowOn("w", "clear", warm, COVER_SECONDS * 500)).toBeCloseTo(0.5);
    // asked again (a player loads in): it has been melting since
    expect(snowOn("w", "clear", warm, COVER_SECONDS * 500 + (MELT_SECONDS * 1000) / 4)).toBeCloseTo(0.25);
    // another world keeps its own
    expect(snowOn("other", "clear", warm, 0)).toBe(0);
  });

  test("a world seen for the first time starts from what it is given", () => {
    expect(snowOn("w", "snowy", snowing, 1000, () => 0.7)).toBe(0.7);
  });

  test("a random world's snow is worked out from its weather, the same every time", () => {
    const now = 10 * REPLAY_MS;
    const allSnow = () => ({ look: "snowy", data: snowing });
    expect(replaySnow(allSnow, now, 30_000)).toBe(1);
    // snowed until 5 minutes ago, warm since
    const thenWarm = (at: number) => (at < now - 300_000 ? allSnow() : { look: "clear", data: warm });
    expect(replaySnow(thenWarm, now, 30_000)).toBeCloseTo(1 - 300 / MELT_SECONDS);
    expect(replaySnow(thenWarm, now, 30_000)).toBe(replaySnow(thenWarm, now, 30_000));
    expect(replaySnow(() => null, now, 30_000)).toBe(0);
  });
});
