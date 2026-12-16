// Shared by the tests of lines and tile tries: a player, a clock moved by hand, and what those who watch are told. Not a test file itself.
import type { StepHooks } from "../socket/stepcast";
import type { LineHooks } from "../socket/linecast";
import type { TimingNews } from "../socket/timingcast";

/** A clock that stands until it is moved. */
export function handClock() {
  let now = 0;
  const waiting: Array<{ at: number; go: () => void }> = [];
  const settled = async () => { for (let i = 0; i < 10; i++) await new Promise((resolve) => setImmediate(resolve)); };
  return {
    settled,
    now: () => now,
    wait: (ms: number) => new Promise<void>((go) => void waiting.push({ at: now + ms, go })),
    /** Moves the time on, stopping wherever something waited for. */
    async pass(ms: number) {
      const until = now + ms;
      await settled();
      for (;;) {
        const next = waiting.filter((one) => one.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!next) break;
        waiting.splice(waiting.indexOf(next), 1);
        now = next.at;
        next.go();
        await settled();
      }
      now = until;
    },
  };
}

export function scene(clock: ReturnType<typeof handClock>) {
  const player: any = {
    id: "1", username: "hero", castId: 6, stats: { level: 5 }, equipment: { weapon: "Wooden Fishing Rod" },
    location: { map: "town", position: { x: 100, y: 8, direction: "down" } },
  };
  const seen: any[] = [], bars: TimingNews[] = [];
  const world = { player, seen, online: true };
  const steps: StepHooks = {
    live: (id) => (world.online && id === player.id ? player : null),
    stunned: (who) => !!who.stunned,
    pose: async () => {},
    bar: (_who, text, ms) => void seen.push(["bar", text, ms]),
    interrupt: async (who) => {
      who.casting = false;
      who.castId++;
      seen.push(["interrupt"]);
    },
    wait: clock.wait,
    timing: (_who, news) => void bars.push(news),
    lag: () => 1000,
    now: clock.now,
  };
  const hooks: LineHooks = {
    ...steps,
    show: (_who, { state }) => void seen.push([state]),
    say: (_who, text) => { if (text) seen.push(["say", text]); },
    holds: (who, tool) => who.equipment.weapon === tool,
  };
  return { world, player, seen, bars, hooks };
}
