/** Where those who die in a copy come back: where its last boss fell, once a player can stand there. */

export interface RespawnSpot { x: number; y: number }

/** How far from where a boss fell a free place is looked for, in pixels. */
const REACH = 96, STEP = 16;

/** The nearest place to `at` a player can stand on, else to `home` (where the boss stood before the fight). Null when neither has one. */
export async function respawnSpot(at: RespawnSpot, home: RespawnSpot | null, free: (spot: RespawnSpot) => Promise<boolean>): Promise<RespawnSpot | null> {
    for (const from of home ? [at, home] : [at]) {
        if (!Number.isFinite(from.x) || !Number.isFinite(from.y)) continue;
        for (let r = 0; r <= REACH; r += STEP) {
            for (let n = 0; n < (r ? 8 : 1); n++) {
                const angle = (n * Math.PI) / 4;
                const spot = { x: Math.round(from.x + Math.cos(angle) * r), y: Math.round(from.y + Math.sin(angle) * r) };
                if (await free(spot)) return spot;
            }
        }
    }
    return null;
}
