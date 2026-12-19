/**
 * The Gateway's login queue (Gateway src/gateway/loginqueue.ts) lets a node take only so many logins at a time. Each
 * login it let in is known by its ticket token; the node says when that login is done (sent into the world, refused,
 * or closed before either) so the Gateway can let the next player in. Reports are sent together, a few times a second.
 */

/** How often finished logins are sent to the Gateway. */
const FLUSH_MS = 200;

let reporter: ((tokens: string[]) => Promise<void>) | null = null;
const finished = new Set<string>();
let timer: ReturnType<typeof setTimeout> | null = null;

/** Where finished logins go (GatewayClient.reportLoginsDone): unset, nothing is sent. */
export function setLoginReporter(report: ((tokens: string[]) => Promise<void>) | null): void {
  reporter = report;
}

function flush(): void {
  timer = null;
  if (!reporter || finished.size === 0) {
    finished.clear();
    return;
  }
  const tokens = [...finished];
  finished.clear();
  reporter(tokens).catch(() => {
    // The Gateway frees a slot that is not reported after a while (its hold time): nothing is lost.
  });
}

/** The login on this connection is done: its place in the Gateway's count is freed. Once per connection. */
export function loginFinished(wt: any): void {
  const data = wt?.data;
  if (!data || data.loginReported) return;
  data.loginReported = true;
  const token = String(data.ticketToken ?? "");
  if (!token || !reporter) return;
  finished.add(token);
  if (!timer) {
    timer = setTimeout(flush, FLUSH_MS);
    (timer as any).unref?.();
  }
}
