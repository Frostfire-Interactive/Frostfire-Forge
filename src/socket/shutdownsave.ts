/**
 * Saves every player on this node as they stand, as a shutdown begins (server.ts gracefulShutdown): otherwise a restart
 * brings each back to where the last save tick left them. All at once; one that fails does not hold the others back.
 * Returns how many were saved.
 */
export async function saveEveryPlayer(
  players: Iterable<any>,
  save: (p: any) => Promise<unknown>,
  failed: (p: any, error: unknown) => void,
): Promise<number> {
  const saving = [...players].filter((p) => p && !p.isGuest);
  const results = await Promise.allSettled(saving.map((p) => save(p)));
  let count = 0;
  results.forEach((result, index) => {
    if (result.status === "fulfilled") count++;
    else failed(saving[index], result.reason);
  });
  return count;
}
