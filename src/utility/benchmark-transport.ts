import { WebTransport } from "@lillious-networks/webtransport-bun";
import { computeCertificateHash } from "./local_cert.ts";
import crypto from "crypto";
import fs from "node:fs";
import path from "node:path";
import { FrameDecoder, encodeFrame } from "../socket/framing.ts";
import { accountBinding, signTicket } from "../socket/ticket.ts";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

const MAX_FRAME_SIZE = 1024 * 1024 * 50;

let benchmarkQuiet = false;

export function setBenchmarkQuiet(quiet: boolean): void {
  benchmarkQuiet = quiet;
}

function debug(message: string, ...args: any[]): void {
  if (benchmarkQuiet) return;
  console.debug(message, ...args);
}

function resolveLocalCertPem(): string | undefined {
  const configured = process.env.TLS_CERT_PATH;
  if (!configured) return undefined;
  const certPath = path.resolve(configured);

  try {
    const pem = fs.readFileSync(certPath, "utf8").replace(/^\uFEFF/, "").trim();
    return pem.length > 0 ? pem : undefined;
  } catch {
    return undefined;
  }
}

export function normalizeHost(host: string): string {
  if (host === "localhost") return "127.0.0.1";
  return host;
}

export interface ConnectionToken {
  token: string;
  timestamp: string;
  expiresAt: string;
  signature: string;
  origin: string;
  account: string;
  nodeId: string;
}

export function generateConnectionToken(serverSecret: string, origin: string, accountToken?: string, nodeId = process.env.NODE_ID || ""): ConnectionToken {
  const token = crypto.randomBytes(32).toString("hex");
  const timestamp = Date.now().toString();
  const expiresAt = (Date.now() + 60000).toString();
  const account = accountToken ? accountBinding(accountToken) : "";
  const signature = signTicket(serverSecret, token, timestamp, expiresAt, origin, account, nodeId);
  return { token, timestamp, expiresAt, signature, origin, account, nodeId };
}


export class BenchmarkConnection {
  readonly session: any;
  readonly stream: any;
  private decoder = new FrameDecoder(MAX_FRAME_SIZE);
  private writer: any;
  private state: number = 0;
  private messageHandlers: Array<(message: string) => void> = [];
  private closeHandlers: Array<(code: number, reason: string) => void> = [];
  private datagramHandlers: Array<(datagram: Uint8Array) => void> = [];
  /** The session this connection moved to (moveTo): it sends there, and hears what that one hears. */
  private next: BenchmarkConnection | null = null;
  /** A move under way: this session's end is the old node letting go, not a lost connection. */
  private moving = false;

  private constructor(session: any, stream: any) {
    this.session = session;
    this.stream = stream;
    this.writer = stream.writable.getWriter();

    (async () => {
      try {
        const reader = session.datagrams.readable.getReader();
        for (;;) {
          const { value: datagram, done } = await reader.read();
          if (done) break;
          const bytes = datagram instanceof Uint8Array ? datagram : new Uint8Array(datagram);
          if (this.moving || this.next) continue;
          for (const handler of [...this.datagramHandlers]) {
            try {
              handler(bytes);
            } catch (error: any) {
              debug("Benchmark datagram handler error:", error);
            }
          }
        }
      } catch {
        // Expected on session close
      }
    })();

    (async () => {
      let loopError: string | null = null;
      try {
        const reader = stream.readable.getReader();
        for (;;) {
          const { value: chunk, done } = await reader.read();
          if (done) break;
          const bytes = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
          const frames = this.decoder.push(bytes);
          for (const frame of frames) {
            if (this.moving || this.next) continue;
            const message = textDecoder.decode(frame);
            for (const handler of [...this.messageHandlers]) {
              try {
                handler(message);
              } catch (error: any) {
                debug("Benchmark message handler error:", error);
              }
            }
          }
        }
      } catch (error: any) {
        loopError = String(error?.message || error);
      }

      if (this.state !== 3) {
        this.state = 3;
        const reason = loopError ? `stream-ended:${loopError}` : "stream-ended:clean-fin";
        try {
          this.session.close({ code: 1, reason });
        } catch {
          // Session may already be unusable
        }
        this.emitClose(1, reason);
      }
    })();

    session.closed
      .then((info: any) => {
        if (this.state === 3) return;
        this.state = 3;
        const reason = info?.reason || "";
        const separator = reason.indexOf("|");
        const code = separator !== -1 ? parseInt(reason.slice(0, separator), 10) : info?.code ?? 1;
        const reasonText = separator !== -1 ? reason.slice(separator + 1) : reason;
        this.emitClose(Number.isFinite(code) ? code : 1, reasonText);
      })
      .catch(() => {
        if (this.state !== 3) {
          this.state = 3;
          this.emitClose(1, "");
        }
      });
  }

  /** `nodeId`: the cluster node the ticket is for (the node opened on); NODE_ID from the environment when not given. */
  static async connect(url: string, serverSecret: string, useragent: string = "Frostfire-Forge-Benchmark/1.0", origin: string = "http://localhost", accountToken?: string, nodeId?: string): Promise<BenchmarkConnection> {
    return BenchmarkConnection.connectWithTicket(url, generateConnectionToken(serverSecret, origin, accountToken, nodeId ?? (process.env.NODE_ID || "")), useragent);
  }

  /** Opens a session with a ticket already signed: the one a SWITCH packet carries, for the node it names. */
  static async connectWithTicket(url: string, token: { token: string; timestamp: string | number; expiresAt: string | number; signature: string; origin: string; account: string; nodeId: string }, useragent: string = "Frostfire-Forge-Benchmark/1.0"): Promise<BenchmarkConnection> {
    const caPem = resolveLocalCertPem();
    const session = new WebTransport(
      url,
      caPem
        ? {
            serverCertificateHashes: [
              {
                algorithm: "sha-256",
                value: new Uint8Array(
                  Buffer.from(computeCertificateHash(caPem), "base64")
                ),
              },
            ],
          }
        : {}
    );
    await session.ready;

    const bidi = await session.createBidirectionalStream();
    const connection = new BenchmarkConnection(session, bidi);

    const authFrame = encodeFrame(textEncoder.encode(JSON.stringify({
      type: "AUTH_CONNECT",
      data: {
        token: token.token,
        timestamp: token.timestamp,
        expiresAt: token.expiresAt,
        signature: token.signature,
        useragent,
        origin: token.origin,
        account: token.account,
        nodeId: token.nodeId,
      },
    })));

    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => {
        connection.offMessage(handler);
        connection.close(1008, "Authentication timeout");
        reject(new Error("Authentication timeout"));
      }, 15000);

      const handler = (message: string) => {
        let parsed: any;
        try {
          parsed = JSON.parse(message);
        } catch {
          return;
        }

        if (parsed.type === "AUTH_CONNECT_SUCCESS") {
          clearTimeout(timeout);
          connection.offMessage(handler);
          connection.state = 1;
          resolve();
        } else if (parsed.type === "AUTH_CONNECT_FAILED" || parsed.type === "UNAUTHORIZED") {
          clearTimeout(timeout);
          connection.offMessage(handler);
          connection.close(1008, "Authentication failed");
          reject(new Error("Authentication rejected"));
        }
      };

      connection.onMessage(handler);
      connection.writeRaw(authFrame);
    });

    return connection;
  }

  get readyState(): number {
    if (this.next) return this.next.readyState;
    // Open while it moves: the movement loop keeps going and its sends are dropped until the new session is up.
    return this.moving ? 1 : this.state;
  }

  /**
   * Follows a SWITCH as the game page does: opens a session on the node it names with its ticket, and carries on there.
   * The handlers already given hear the new session; the old one's end is not told to them.
   */
  async moveTo(url: string, ticket: Parameters<typeof BenchmarkConnection.connectWithTicket>[1], useragent: string = "Frostfire-Forge-Benchmark/1.0"): Promise<void> {
    if (this.next) return this.next.moveTo(url, ticket, useragent);
    this.moving = true;
    let next: BenchmarkConnection;
    try {
      next = await BenchmarkConnection.connectWithTicket(url, ticket, useragent);
    } catch (error) {
      this.moving = false;
      if (this.state !== 3) this.close(1, "switch failed");
      this.state = 3;
      this.emitClose(1, `switch failed: ${(error as Error)?.message ?? error}`);
      throw error;
    }
    const old = this.state;
    this.next = next;
    this.moving = false;
    next.onMessage((message) => { for (const handler of [...this.messageHandlers]) { try { handler(message); } catch (error: any) { debug("Benchmark message handler error:", error); } } });
    next.onDatagram((bytes) => { for (const handler of [...this.datagramHandlers]) { try { handler(bytes); } catch (error: any) { debug("Benchmark datagram handler error:", error); } } });
    next.onClose((code, reason) => this.emitClose(code, reason));
    // The old node's session, done with.
    if (old !== 3) {
      this.state = 3;
      try { this.session.close({ closeCode: 0, reason: "1000|switched" }); } catch { /* Already closed. */ }
    }
  }

  onMessage(handler: (message: string) => void): void {
    this.messageHandlers.push(handler);
  }

  offMessage(handler: (message: string) => void): void {
    const index = this.messageHandlers.indexOf(handler);
    if (index !== -1) {
      this.messageHandlers.splice(index, 1);
    }
  }

  onClose(handler: (code: number, reason: string) => void): void {
    this.closeHandlers.push(handler);
  }

  onDatagram(handler: (datagram: Uint8Array) => void): void {
    this.datagramHandlers.push(handler);
  }

  send(payload: Uint8Array | string): void {
    if (this.next) return this.next.send(payload);
    if (this.moving || this.state !== 1) return;

    let bytes: Uint8Array;
    if (typeof payload === "string") {
      bytes = textEncoder.encode(payload);
    } else {
      bytes = payload;
    }

    this.writeRaw(encodeFrame(bytes));
  }

  close(code: number = 1000, reason: string = "benchmark"): void {
    if (this.next) return this.next.close(code, reason);
    this.moving = false;
    if (this.state === 3) return;
    this.state = 3;

    const wtCode = code === 1000 ? 0 : 1;
    try {
      this.session.close({ closeCode: wtCode, reason: `${code}|${reason}` });
    } catch (error: any) {
      debug("Benchmark session close failed:", error);
    }
  }

  private writeRaw(bytes: Uint8Array): void {
    this.writer.write(bytes).catch((error: any) => {
      debug("Benchmark stream write failed:", error);
    });
  }

  private emitClose(code: number, reason: string): void {
    // The old session of a move ending: not this connection's end.
    if (this.moving) return;
    for (const handler of [...this.closeHandlers]) {
      try {
        handler(code, reason);
      } catch (error: any) {
        debug("Benchmark close handler error:", error);
      }
    }
  }
}
