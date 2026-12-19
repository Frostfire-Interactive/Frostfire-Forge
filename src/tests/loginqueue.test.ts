import { afterEach, describe, expect, test } from "bun:test";
import { loginFinished, setLoginReporter } from "../socket/loginqueue";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe("finished logins reported to the gateway's login queue", () => {
  afterEach(() => setLoginReporter(null));

  test("logins done together are sent in one report, each once", async () => {
    const reports: string[][] = [];
    setLoginReporter(async (tokens) => void reports.push(tokens));
    const a = { data: { ticketToken: "ta" } };
    const b = { data: { ticketToken: "tb" } };
    loginFinished(a);
    loginFinished(b);
    // Closed after it was sent into the world: already counted.
    loginFinished(a);
    await sleep(300);
    expect(reports).toEqual([["ta", "tb"]]);
  });

  test("a connection without a ticket token, or no reporter, sends nothing", async () => {
    const reports: string[][] = [];
    loginFinished({ data: { ticketToken: "early" } });
    setLoginReporter(async (tokens) => void reports.push(tokens));
    loginFinished({ data: {} });
    loginFinished(null);
    await sleep(300);
    expect(reports).toEqual([]);
  });

  test("a failed report is dropped quietly (the gateway frees the place after its hold time)", async () => {
    setLoginReporter(async () => {
      throw new Error("gateway down");
    });
    loginFinished({ data: { ticketToken: "tc" } });
    await sleep(300);
  });
});
