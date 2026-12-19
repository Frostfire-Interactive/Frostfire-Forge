/** A connection's queue over this many bytes is looked at again (server.ts, every 10 s). */
export const STREAM_QUEUE_LINE = 256 * 1024;

/**
 * The connections whose stream queue is backed up: over the line at this look and the last, and not drained by a tenth
 * since. One big send (a map the client does not keep yet is about 260 KB) sits over the line for a moment on any
 * healthy connection and is not reported. Returns them, and the queues over the line now for the next look.
 */
export function backedUpQueues(
  lastLook: ReadonlyMap<string, number>,
  now: Iterable<{ id: string; bytes: number }>,
): { backedUp: Array<{ id: string; bytes: number }>; over: Map<string, number> } {
  const over = new Map<string, number>();
  const backedUp: Array<{ id: string; bytes: number }> = [];
  for (const { id, bytes } of now) {
    if (bytes <= STREAM_QUEUE_LINE) continue;
    over.set(id, bytes);
    const before = lastLook.get(id);
    if (before !== undefined && bytes > before * 0.9) backedUp.push({ id, bytes });
  }
  backedUp.sort((a, b) => b.bytes - a.bytes);
  return { backedUp, over };
}
