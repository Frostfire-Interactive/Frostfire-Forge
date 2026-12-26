import { BLOCKED_WHILE_LOGGING_OUT, holdOver, logoutRuling, type LogoutMode } from "../systems/logout";

/** What the logout countdown needs from the server, given in so it can be tried without one. */
export interface LogoutDeps {
  now(): number;
  /** A game setting's value (gamesettings/store.ts). */
  setting(key: string): number;
  isAdmin(p: any): boolean;
  inCombat(p: any): boolean;
  /** Whether the player stands inside an inn: near a visible innkeeper (systems/logout.ts nearInnkeeper). */
  nearInn(p: any): boolean | Promise<boolean>;
  /** Stops the player's walk: a countdown is spent standing still. */
  stop(p: any): void | Promise<void>;
  /** Packets to the player's connection. */
  send(p: any, packets: any[]): void;
  notify(p: any, message: string): void;
  /** The logout itself: today's LOGOUT (start page) or DISCONNECT (character list). */
  finish(p: any, mode: LogoutMode): void | Promise<void>;
  /** The packets for the client. */
  packets: {
    countdown(mode: LogoutMode, seconds: number): any[];
    cancelled(reason: "player" | "combat"): any[];
  };
  /** Every player on this node, for the tick. */
  players(): Iterable<any>;
}

export const COMBAT_REFUSED = "You can't log out while in combat.";
export const COMBAT_CANCELLED = "Logout cancelled: you are in combat.";

/** A Log Out or Switch Character as the server runs it: at once in an inn, refused in combat, else counted down. */
export function createLogoutFlow(deps: LogoutDeps) {
  const finish = async (p: any, mode: LogoutMode) => {
    p.loggingOut = undefined;
    await deps.finish(p, mode);
  };

  return {
    async request(p: any, mode: LogoutMode): Promise<void> {
      if (!p || p.loggingOut) return;
      const ruling = logoutRuling({ isAdmin: deps.isAdmin(p), nearInn: await deps.nearInn(p), inCombat: deps.inCombat(p) });
      if (ruling === "combat") {
        deps.notify(p, COMBAT_REFUSED);
        return;
      }
      const seconds = Math.max(0, Math.round(deps.setting("logoutCountdownSeconds")));
      if (ruling === "now" || seconds === 0) {
        await finish(p, mode);
        return;
      }
      p.loggingOut = { mode, endsAt: deps.now() + seconds * 1000 };
      await deps.stop(p);
      deps.send(p, deps.packets.countdown(mode, seconds));
    },

    cancel(p: any, reason: "player" | "combat"): void {
      if (!p?.loggingOut) return;
      p.loggingOut = undefined;
      deps.send(p, deps.packets.cancelled(reason));
      if (reason === "combat") deps.notify(p, COMBAT_CANCELLED);
    },

    /** Whether a packet is refused because its player is logging out. */
    blocked(p: any, type: string): boolean {
      // (once it happened, all is: the connection only waits for the client to read that it did)
      return !!p?.finishedLogout || (!!p?.loggingOut && BLOCKED_WHILE_LOGGING_OUT.has(type));
    },

    /** The server tick: a countdown ends, or combat cancels it. */
    async tick(): Promise<void> {
      const now = deps.now();
      for (const p of deps.players()) {
        const counting = p?.loggingOut;
        if (!counting) continue;
        if (deps.inCombat(p)) this.cancel(p, "combat");
        else if (now >= counting.endsAt) await finish(p, counting.mode);
      }
    },
  };
}

export type LogoutFlow = ReturnType<typeof createLogoutFlow>;

/** The held characters whose hold is over (systems/logout.ts holdOver): each leaves the world through `leave`. */
export function releaseHeld(
  players: Iterable<any>,
  now: number,
  holdMs: number,
  inCombat: (p: any) => boolean,
  leave: (p: any) => void,
): void {
  for (const p of players) {
    if (!p?.held || !holdOver(p.held.since, now, holdMs, inCombat(p))) continue;
    p.held = undefined;
    leave(p);
  }
}
