import { createHmac, timingSafeEqual } from "node:crypto";
import { Duplex } from "node:stream";

/**
 * Inferazo Connect's wire format: the server end (relay.ts, inside the desk egress proxy) uses this file; the client a
 * person runs on their own computer (apps/connect, Go) implements the same in connect/tunnel.go. Change both together;
 * packages/desk/test/connect-client.test.ts runs the Go client against this server end.
 *
 * One WebSocket per connected computer carries many streams. Every binary message is one frame:
 *
 *   byte 0      type
 *   bytes 1-4   stream id (uint32, big-endian; the server picks ids)
 *   bytes 5-    payload
 *
 *   OPEN     server → client   {"host": "...", "port": 443} as JSON: open a TCP connection there
 *   OPENED   client → server   it is open
 *   REFUSED  client → server   it was not opened; payload = a reason code (lan, port, dns, connect, busy, list)
 *   DATA     both ways         bytes of the stream, at most CHUNK each, never more than the peer's window
 *   END      both ways         no more data from this side (half-close)
 *   RESET    both ways         the stream is gone
 *   WINDOW   both ways         payload uint32: the receiver consumed this many more bytes (credit for the sender)
 *
 * Text messages are JSON control messages: hello (client, with its ticket), welcome / bye (server), ping / pong.
 *
 * Public sites are only ever reached by CONNECT to port 443, so what crosses the client is TLS between the bot's
 * browser and the website; the client is a pipe and cannot read it. The one exception is an address the person put
 * on their own "Allowed local addresses" list (e.g. a NAS's plain-http page on their home network).
 */
export const FRAME = { OPEN: 1, OPENED: 2, REFUSED: 3, DATA: 4, END: 5, RESET: 6, WINDOW: 7 } as const;
/** Bytes a sender may have in flight per stream before the receiver hands back credit. */
export const WINDOW_BYTES = 256 * 1024;
/** Largest DATA payload. */
export const CHUNK = 32 * 1024;
export const PROTOCOL_VERSION = 1;

export function encodeFrame(type: number, id: number, payload?: Uint8Array): Buffer {
  const p = payload ?? Buffer.alloc(0);
  const b = Buffer.allocUnsafe(5 + p.length);
  b[0] = type;
  b.writeUInt32BE(id >>> 0, 1);
  b.set(p, 5);
  return b;
}

export function decodeFrame(buf: Uint8Array): { type: number; id: number; payload: Buffer } | null {
  if (buf.length < 5) return null;
  const b = Buffer.from(buf.buffer, buf.byteOffset, buf.byteLength);
  return { type: b[0] ?? 0, id: b.readUInt32BE(1), payload: b.subarray(5) };
}

const u32 = (n: number) => {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
};

/**
 * One relayed stream as a Node Duplex, used the same way at both ends: pipe a TCP socket into it and it out to the
 * socket. Flow control by credit: a side sends at most WINDOW_BYTES ahead of what the other side consumed, so a slow
 * reader never makes the other end buffer without limit. `windowDelay` (server) holds credit back to cap bandwidth.
 */
export class RelayStream extends Duplex {
  readonly id: number;
  private credit = WINDOW_BYTES;
  private waiting: { chunk: Buffer; cb: (e?: Error | null) => void } | null = null;
  private owed = 0;
  private remoteEnded = false;
  private localEnded = false;
  private reset = false;
  bytesIn = 0;
  bytesOut = 0;

  private readonly sendFrame: (b: Buffer) => void;
  private readonly onGone: (id: number) => void;
  private readonly windowDelay: (n: number) => number;

  constructor(
    id: number,
    sendFrame: (b: Buffer) => void,
    onGone: (id: number) => void,
    windowDelay: (n: number) => number = () => 0,
  ) {
    super({ allowHalfOpen: true, highWaterMark: WINDOW_BYTES });
    this.id = id;
    this.sendFrame = sendFrame;
    this.onGone = onGone;
    this.windowDelay = windowDelay;
  }

  // Enough of net.Socket for http.request({ createConnection }) (a local address over plain http).
  private idleMs = 0;
  private idle: NodeJS.Timeout | null = null;
  private touch() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = this.idleMs > 0 && !this.destroyed ? setTimeout(() => this.emit("timeout"), this.idleMs) : null;
    this.idle?.unref?.();
  }
  setTimeout(ms: number, cb?: () => void): this {
    this.idleMs = ms;
    if (cb) this.once("timeout", cb);
    this.touch();
    return this;
  }
  setNoDelay(): this {
    return this;
  }
  setKeepAlive(): this {
    return this;
  }
  ref(): this {
    return this;
  }
  unref(): this {
    return this;
  }

  /** A frame for this stream (the mux calls this). */
  receive(type: number, payload: Buffer) {
    if (this.idleMs) this.touch();
    if (type === FRAME.DATA) {
      if (this.remoteEnded || this.reset) return;
      this.bytesIn += payload.length;
      this.owed += payload.length;
      if (this.push(payload)) this.giveCredit();
    } else if (type === FRAME.WINDOW && payload.length >= 4) {
      this.credit += payload.readUInt32BE(0);
      this.flush();
    } else if (type === FRAME.END) {
      if (this.remoteEnded) return;
      this.remoteEnded = true;
      this.push(null);
      this.maybeGone();
    } else if (type === FRAME.RESET) {
      this.reset = true;
      this.destroy();
    }
  }

  private giveCredit() {
    if (this.owed <= 0 || this.reset) return;
    const n = this.owed;
    this.owed = 0;
    const send = () => {
      if (!this.reset && !this.destroyed) this.sendFrame(encodeFrame(FRAME.WINDOW, this.id, u32(n)));
    };
    const wait = this.windowDelay(n);
    if (wait > 0) setTimeout(send, wait).unref?.();
    else send();
  }

  override _read() {
    this.giveCredit();
  }

  private flush() {
    const w = this.waiting;
    if (!w) return;
    while (w.chunk.length && this.credit > 0) {
      const n = Math.min(w.chunk.length, CHUNK, this.credit);
      this.sendFrame(encodeFrame(FRAME.DATA, this.id, w.chunk.subarray(0, n)));
      this.bytesOut += n;
      this.credit -= n;
      w.chunk = w.chunk.subarray(n);
    }
    if (!w.chunk.length) {
      this.waiting = null;
      w.cb();
    }
  }

  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
    if (this.reset) return cb(new Error("stream reset"));
    this.waiting = { chunk: Buffer.from(chunk), cb };
    this.flush();
  }

  override _final(cb: (e?: Error | null) => void) {
    if (!this.reset) this.sendFrame(encodeFrame(FRAME.END, this.id));
    this.localEnded = true;
    cb();
    this.maybeGone();
  }

  private maybeGone() {
    if (this.localEnded && this.remoteEnded) this.onGone(this.id);
  }

  override _destroy(err: Error | null, cb: (e: Error | null) => void) {
    if (this.idle) clearTimeout(this.idle);
    if (!this.reset && !(this.localEnded && this.remoteEnded)) this.sendFrame(encodeFrame(FRAME.RESET, this.id));
    this.reset = true;
    const w = this.waiting;
    this.waiting = null;
    w?.cb(new Error("stream reset"));
    this.onGone(this.id);
    cb(err);
  }
}

/** The streams of one WebSocket. `send` puts a binary message on the socket. */
export class Mux {
  readonly streams = new Map<number, RelayStream>();
  private readonly send: (b: Buffer) => void;
  private readonly windowDelay?: (n: number) => number;
  constructor(send: (b: Buffer) => void, windowDelay?: (n: number) => number) {
    this.send = send;
    this.windowDelay = windowDelay;
  }

  make(id: number): RelayStream {
    const s = new RelayStream(id, this.send, (x) => this.streams.delete(x), this.windowDelay);
    this.streams.set(id, s);
    return s;
  }

  /** A frame for a stream this side has; false when the stream is unknown. */
  route(type: number, id: number, payload: Buffer): boolean {
    const s = this.streams.get(id);
    if (!s) return false;
    s.receive(type, payload);
    return true;
  }

  frame(type: number, id: number, payload?: Uint8Array) {
    this.send(encodeFrame(type, id, payload));
  }

  closeAll() {
    for (const s of [...this.streams.values()]) s.destroy();
    this.streams.clear();
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Tickets: the web app checks a device token and hands the client a short-lived ticket the egress proxy verifies on
// its own (HMAC with a key both derive from DESK_EGRESS_TOKEN). The device token itself never reaches the proxy.

export interface Ticket {
  v: 1;
  /** Device id, its owner, the workspace, the device's name. */
  d: string;
  u: string;
  t: string;
  n: string;
  /** Unix ms after which it is refused. */
  exp: number;
}

export const TICKET_SECONDS = 60;

export function ticketKey(controlToken: string): Buffer {
  return createHmac("sha256", controlToken).update("inferazo-connect-ticket/v1").digest();
}

export function signTicket(key: Buffer, t: Omit<Ticket, "v" | "exp">, now = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ v: 1, ...t, exp: now + TICKET_SECONDS * 1000 })).toString("base64url");
  return `${body}.${createHmac("sha256", key).update(body).digest("base64url")}`;
}

export function verifyTicket(key: Buffer, raw: unknown, now = Date.now()): Ticket | null {
  if (typeof raw !== "string" || raw.length > 2048) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig) return null;
  const want = createHmac("sha256", key).update(body).digest();
  const got = Buffer.from(sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const t = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Ticket;
    if (t.v !== 1 || typeof t.exp !== "number" || t.exp < now) return null;
    if (![t.d, t.u, t.t].every((x) => typeof x === "string" && x.length > 0 && x.length < 200)) return null;
    return { v: 1, d: t.d, u: t.u, t: t.t, n: String(t.n ?? "").slice(0, 80), exp: t.exp };
  } catch {
    return null;
  }
}
