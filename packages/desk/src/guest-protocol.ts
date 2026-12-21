import net from "node:net";
import type { Duplex } from "node:stream";

/**
 * The desk host ↔ desktop VM channel: virtio-vsock. A Firecracker VM has no `docker exec`; the desk host instead
 * opens a vsock connection to the guest agent (infra/desk/desk-agent.py) for every exec, MCP session and screen
 * stream. Firecracker exposes the guest's vsock as a unix socket on the host: connect, write "CONNECT <port>\n",
 * read "OK <n>\n", and the stream is joined to the guest's listener on <port>. The VM has no other way to talk to
 * the desk host: the guest cannot open connections to the host (no host listener on <uds>_<port> exists).
 *
 * After the handshake the desk host writes one JSON header line (at most 64 KB) saying what this connection is:
 *   {"op":"config","env":{...}}   start the desktop with this environment; answers one JSON line
 *   {"op":"ready"}                 answers {"ok":true,"ready":bool}
 *   {"op":"ps"}                    answers {"ok":true,"procs":[{pid,uid,comm}]} (for the abnormal-process alert)
 *   {"op":"selftest",...}          fixed escape probes as guest root (infra/desk-host/escape-test.sh)
 *   {"op":"vnc"}                   raw bytes both ways to noVNC (127.0.0.1:6080 in the guest)
 *   {"op":"mcp"}                   raw bytes both ways to `deskctl mcp`'s stdin/stdout
 *   {"op":"exec","argv":[...]}     framed both ways (below): one allowed command, its output and exit code
 *   {"op":"shell","cols":c,"rows":r} framed, with a pty, and RESIZE frames (the terminal)
 *
 * Frames (exec and shell): 1 byte type, 4 bytes big-endian length, payload (at most MAX_FRAME).
 *   host → guest: STDIN (bytes), STDIN_EOF (empty), RESIZE ({"cols":c,"rows":r})
 *   guest → host: OUTPUT (bytes), EXIT (4 bytes, signed big-endian exit code)
 * Everything from the guest is untrusted: a bad frame (unknown type, too long) closes the connection and is
 * reported as a protocol violation (an escape indicator in the admin page's alerts).
 */
export const GUEST_PORT = 5005;
export const MAX_HEADER = 64 * 1024;
export const MAX_FRAME = 1024 * 1024;

export const FRAME = {
  STDIN: 0,
  STDIN_EOF: 1,
  RESIZE: 2,
  OUTPUT: 16,
  EXIT: 17,
} as const;

export type GuestOp =
  | { op: "config"; env: Record<string, string> }
  | { op: "ready" }
  | { op: "ps" }
  | { op: "selftest"; tcp: string[]; proxy?: string; via_proxy?: string[] }
  | { op: "vnc" }
  | { op: "mcp" }
  | { op: "exec"; argv: string[] }
  | { op: "shell"; cols: number; rows: number };

/** The deskctl subcommands the desk host may run in a desktop (and desk-run, the terminal wrapper). */
export const DESKCTL_EXEC = new Set([
  "home-snapshot",
  "home-restore",
  "home-size",
  "home-clean-apps",
  "recording",
  "cat-download",
  "status",
  "put-upload",
]);

/** true when argv is one of the commands a desktop runs for the desk host (deskctl <sub> ..., desk-run ...). */
export function execAllowed(argv: unknown): argv is string[] {
  if (!Array.isArray(argv) || argv.length === 0 || argv.length > 8) return false;
  if (!argv.every((a) => typeof a === "string" && a.length <= 16_384 && !a.includes("\0"))) return false;
  if (argv[0] === "deskctl") return DESKCTL_EXEC.has(argv[1] ?? "");
  if (argv[0] === "desk-run")
    return argv[1] === "--timeout" && /^\d{1,3}$/.test(argv[2] ?? "") && argv[3] === "--cwd" && argv[5] === "--";
  return false;
}

export function encodeFrame(type: number, payload: Uint8Array = new Uint8Array(0)): Buffer {
  if (payload.length > MAX_FRAME) throw new Error("frame too big");
  const h = Buffer.alloc(5);
  h.writeUInt8(type, 0);
  h.writeUInt32BE(payload.length, 1);
  return Buffer.concat([h, payload]);
}

export function exitFrame(code: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32BE(code, 0);
  return encodeFrame(FRAME.EXIT, b);
}

export class ProtocolViolation extends Error {}

/** Incremental frame reader: push bytes, get whole frames; throws ProtocolViolation on a bad frame. */
export class FrameReader {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly allowed: ReadonlySet<number>) {}
  push(chunk: Buffer): { type: number; payload: Buffer }[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: { type: number; payload: Buffer }[] = [];
    while (this.buf.length >= 5) {
      const type = this.buf.readUInt8(0);
      const len = this.buf.readUInt32BE(1);
      if (!this.allowed.has(type)) throw new ProtocolViolation(`unknown frame type ${type}`);
      if (len > MAX_FRAME) throw new ProtocolViolation(`frame of ${len} bytes`);
      if (this.buf.length < 5 + len) break;
      out.push({ type, payload: this.buf.subarray(5, 5 + len) });
      this.buf = this.buf.subarray(5 + len);
    }
    return out;
  }
}

export const FROM_GUEST = new Set<number>([FRAME.OUTPUT, FRAME.EXIT]);
export const FROM_HOST = new Set<number>([FRAME.STDIN, FRAME.STDIN_EOF, FRAME.RESIZE]);

/**
 * Open a stream to the guest agent through Firecracker's vsock unix socket and send the header. Resolves with the
 * raw socket once the handshake is done (anything the guest sent after "OK" is unshifted back into it).
 */
export function openGuest(udsPath: string, op: GuestOp, timeoutMs = 10_000, port = GUEST_PORT): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.createConnection(udsPath);
    let got: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("the desktop did not answer"));
    }, timeoutMs);
    const fail = (e: Error) => {
      clearTimeout(timer);
      s.destroy();
      reject(e);
    };
    s.once("error", fail);
    s.on("connect", () => s.write(`CONNECT ${port}\n`));
    const onData = (c: Buffer) => {
      got = Buffer.concat([got, c]);
      const nl = got.indexOf(10);
      if (nl < 0) {
        if (got.length > 64) fail(new Error("bad vsock handshake"));
        return;
      }
      const line = got.subarray(0, nl).toString("latin1");
      if (!/^OK \d+$/.test(line)) return fail(new Error(`the desktop refused the connection (${line.slice(0, 40)})`));
      s.off("data", onData);
      s.off("error", fail);
      clearTimeout(timer);
      const rest = got.subarray(nl + 1);
      if (rest.length) s.unshift(rest);
      const header = `${JSON.stringify(op)}\n`;
      if (header.length > MAX_HEADER) return fail(new Error("header too big"));
      s.write(header);
      resolve(s);
    };
    s.on("data", onData);
  });
}

/** One JSON line answer (config, ready, ps). Lines longer than 4 MB are a violation. */
export function readJsonLine<T = Record<string, unknown>>(s: Duplex, timeoutMs = 60_000): Promise<T> {
  return new Promise((resolve, reject) => {
    let got: Buffer = Buffer.alloc(0);
    const timer = setTimeout(() => done(new Error("the desktop did not answer in time")), timeoutMs);
    const done = (e: Error | null, v?: T) => {
      clearTimeout(timer);
      s.off("data", onData);
      s.off("end", onEnd);
      s.off("error", onErr);
      if (e) reject(e);
      else resolve(v as T);
    };
    const onData = (c: Buffer) => {
      got = Buffer.concat([got, c]);
      const nl = got.indexOf(10);
      if (nl < 0) {
        if (got.length > 4 * 1024 * 1024) done(new ProtocolViolation("answer line too long"));
        return;
      }
      try {
        done(null, JSON.parse(got.subarray(0, nl).toString("utf8")) as T);
      } catch {
        done(new ProtocolViolation("answer is not JSON"));
      }
    };
    const onEnd = () => done(new Error("the desktop closed the connection"));
    const onErr = (e: Error) => done(e);
    s.on("data", onData);
    s.once("end", onEnd);
    s.once("error", onErr);
  });
}

/**
 * Run one framed exec over an open guest stream: stdin (optional, as chunks), output to onChunk, the exit code.
 * Throws ProtocolViolation when the guest breaks the framing.
 */
export function runFramed(
  s: Duplex,
  o: { stdin?: AsyncIterable<Buffer> | Buffer; onChunk: (c: Buffer) => void | Promise<void>; timeoutMs: number },
): Promise<number> {
  return new Promise((resolve, reject) => {
    const reader = new FrameReader(FROM_GUEST);
    let code: number | null = null;
    let settled = false;
    let pending = Promise.resolve();
    const timer = setTimeout(() => finish(new Error("the command took too long")), o.timeoutMs);
    const finish = (e: Error | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      if (e) reject(e);
      else resolve(code ?? -1);
    };
    s.on("data", (c: Buffer) => {
      let frames: { type: number; payload: Buffer }[];
      try {
        frames = reader.push(c);
      } catch (e) {
        return finish(e as Error);
      }
      for (const f of frames) {
        if (f.type === FRAME.OUTPUT) {
          const chunk = Buffer.from(f.payload);
          pending = pending.then(() => o.onChunk(chunk)).catch((e) => finish(e as Error));
        } else if (f.type === FRAME.EXIT) {
          if (f.payload.length !== 4) return finish(new ProtocolViolation("bad exit frame"));
          code = f.payload.readInt32BE(0);
          void pending.then(() => finish(null));
        }
      }
    });
    s.on("end", () => void pending.then(() => finish(code === null ? new Error("the desktop hung up") : null)));
    s.on("error", (e) => finish(e));
    void (async () => {
      try {
        if (Buffer.isBuffer(o.stdin)) {
          for (let i = 0; i < o.stdin.length; i += MAX_FRAME)
            s.write(encodeFrame(FRAME.STDIN, o.stdin.subarray(i, i + MAX_FRAME)));
        } else if (o.stdin) {
          for await (const c of o.stdin) {
            for (let i = 0; i < c.length; i += MAX_FRAME) {
              if (!s.write(encodeFrame(FRAME.STDIN, c.subarray(i, i + MAX_FRAME))))
                await new Promise((r) => s.once("drain", r));
            }
          }
        }
        s.write(encodeFrame(FRAME.STDIN_EOF));
      } catch (e) {
        finish(e as Error);
      }
    })();
  });
}
