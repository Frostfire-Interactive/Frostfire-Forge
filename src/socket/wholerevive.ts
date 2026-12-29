import log from "../modules/logger";
import { reviveDeps } from "./receiver";
import { revivePlayer } from "./revive";

/** Brings a dead player or a ghost back with all their health, where they are. It must happen: a revive that failed on the way would leave the corpse until the next one. */
export async function reviveWhole(p: any): Promise<void> {
  const deps = reviveDeps();
  p.slowPercent = 0;
  p.slowMultiplier = 1;
  p.stunnedUntil = 0;
  await revivePlayer(p, {
    ...deps,
    // What made them ill outlives a release.
    clearSickness: () => {},
    synchronizeStats: (username) => deps.synchronizeStats(username).catch((e: any) => {
      log.warn(`Stats of ${username} could not be read on release: ${e?.message || e}`);
      return null;
    }),
  });
}
