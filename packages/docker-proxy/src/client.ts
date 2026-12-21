import http from "node:http";
import { Duplex } from "node:stream";

/**
 * A byte stream into a process inside a container, over the Docker Engine API (no docker CLI needed): creates an
 * exec, starts it with a hijacked connection, and gives back a Duplex whose writes go to the process's stdin and
 * whose reads are its stdout (stderr is dropped). Used for deskctl's MCP server and the noVNC pipe into agent
 * computers. With the socket proxy in between, only the commands the proxy allows run (deskctl, socat), only in
 * desk containers it created, and only as the sandbox user.
 */
export interface ExecOptions {
  socketPath: string;
  container: string;
  cmd: string[];
  user?: string;
  env?: string[];
  /** A TTY (the raw stream, not multiplexed), at this size [rows, cols]: the desk terminal's interactive shell. */
  tty?: boolean;
  consoleSize?: [number, number];
}

export function call(socketPath: string, method: string, path: string, body: unknown): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath,
        method,
        path,
        headers: { "content-type": "application/json", "content-length": data.length },
        timeout: 15_000,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          if ((res.statusCode ?? 500) >= 300)
            reject(new Error(`docker ${method} ${path}: ${res.statusCode} ${text.slice(0, 300)}`));
          else resolve(text ? JSON.parse(text) : {});
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("docker did not answer")));
    req.on("error", reject);
    req.end(data);
  });
}

/** Incremental demultiplexer for Docker's 8-byte-header stream (non-TTY exec/attach output). */
export class Demux {
  private buf = Buffer.alloc(0);
  private readonly onStdout: (b: Buffer) => void;
  // No parameter properties: the desk proxy runs this file with Node's type stripping, which refuses them.
  constructor(onStdout: (b: Buffer) => void) {
    this.onStdout = onStdout;
  }
  push(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    while (this.buf.length >= 8) {
      const len = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + len) return;
      const kind = this.buf[0];
      const payload = this.buf.subarray(8, 8 + len);
      this.buf = this.buf.subarray(8 + len);
      if (kind === 1 && payload.length) this.onStdout(Buffer.from(payload));
    }
  }
}

export async function execStream(o: ExecOptions): Promise<Duplex> {
  return (await execOpen(o)).stream;
}

/** An exec's exit code once it has ended (null while it runs). */
export async function execExitCode(socketPath: string, id: string): Promise<number | null> {
  const r = await call(socketPath, "GET", `/exec/${id}/json`, undefined);
  return r.Running ? null : typeof r.ExitCode === "number" ? r.ExitCode : null;
}

/** Resize a TTY exec (rows x cols). */
export async function execResize(socketPath: string, id: string, rows: number, cols: number): Promise<void> {
  await call(socketPath, "POST", `/exec/${id}/resize?h=${Math.floor(rows)}&w=${Math.floor(cols)}`, undefined);
}

/** execStream, with the exec's id (for its exit code or a resize). */
export async function execOpen(o: ExecOptions): Promise<{ id: string; stream: Duplex }> {
  const tty = o.tty === true;
  const created = await call(o.socketPath, "POST", `/containers/${encodeURIComponent(o.container)}/exec`, {
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: tty,
    Cmd: o.cmd,
    ...(o.user ? { User: o.user } : {}),
    ...(o.env ? { Env: o.env } : {}),
    ...(tty && o.consoleSize ? { ConsoleSize: o.consoleSize } : {}),
  });
  const id = String(created.Id ?? "");
  const body = Buffer.from(JSON.stringify({ Detach: false, Tty: tty }));
  const socket = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const req = http.request({
      socketPath: o.socketPath,
      method: "POST",
      path: `/exec/${id}/start`,
      headers: {
        "content-type": "application/json",
        "content-length": body.length,
        connection: "Upgrade",
        upgrade: "tcp",
      },
    });
    req.on("upgrade", (_res, sock, head) => {
      if (head.length) sock.unshift(head);
      resolve(sock);
    });
    req.on("response", (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () =>
        reject(new Error(`exec start: ${res.statusCode} ${Buffer.concat(chunks).toString().slice(0, 300)}`)),
      );
    });
    req.on("error", reject);
    req.end(body);
  });
  const out = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      socket.write(chunk, cb);
    },
    final(cb) {
      socket.end();
      cb();
    },
    destroy(err, cb) {
      socket.destroy();
      cb(err);
    },
  });
  const demux = new Demux((b) => out.push(b));
  socket.on("data", (c: Buffer) => (tty ? out.push(c) : demux.push(c)));
  socket.on("end", () => out.push(null));
  socket.on("close", () => out.push(null));
  socket.on("error", (e) => out.destroy(e));
  return { id, stream: out };
}

export function proxySocket(env: Record<string, string | undefined> = process.env): string {
  const h = env.DOCKER_HOST;
  if (h?.startsWith("unix://")) return h.slice("unix://".length);
  return "/var/run/docker.sock";
}

/**
 * Run a command in a container and collect its stdout (stdin closed at once), e.g. `deskctl recording`, which
 * writes the session's MP4. Rejects past maxBytes or timeoutMs.
 */
export async function execCollect(
  o: ExecOptions & { maxBytes?: number; timeoutMs?: number; stdin?: Buffer },
): Promise<Buffer> {
  const s = await execStream(o);
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    const max = o.maxBytes ?? 64 * 1024 * 1024;
    const timer = setTimeout(() => {
      s.destroy();
      reject(new Error("exec timed out"));
    }, o.timeoutMs ?? 120_000);
    s.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        clearTimeout(timer);
        s.destroy();
        reject(new Error("exec output too large"));
      } else chunks.push(c);
    });
    s.on("end", () => {
      clearTimeout(timer);
      resolve(Buffer.concat(chunks));
    });
    s.on("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    if (o.stdin?.length) s.end(o.stdin);
    else s.end();
  });
}

/**
 * Run a command and hand its stdout to onChunk piece by piece, waiting for each (backpressure: the stream pauses
 * while onChunk works), e.g. `deskctl cat-download`, which may write gigabytes. Resolves with the byte count.
 */
export async function execPipe(
  o: ExecOptions & { onChunk: (c: Buffer) => Promise<void>; timeoutMs?: number },
): Promise<number> {
  const s = await execStream(o);
  return new Promise((resolve, reject) => {
    let n = 0;
    let failed = false;
    const timer = setTimeout(() => fail(new Error("exec timed out")), o.timeoutMs ?? 3_600_000);
    const fail = (e: Error) => {
      if (failed) return;
      failed = true;
      clearTimeout(timer);
      s.destroy();
      reject(e);
    };
    let chain = Promise.resolve();
    s.on("data", (c: Buffer) => {
      n += c.length;
      s.pause();
      chain = chain
        .then(() => o.onChunk(c))
        .then(
          () => {
            s.resume();
          },
          (e) => fail(e as Error),
        );
    });
    s.on("end", () => {
      void chain.then(() => {
        if (failed) return;
        clearTimeout(timer);
        resolve(n);
      });
    });
    s.on("error", (e) => fail(e));
    s.end();
  });
}

/**
 * Create a container (the body goes through the proxy's checks), attach to its stdin/stdout before it starts,
 * then start it. Returns a Duplex over the process's stdin/stdout (stderr dropped) and the container id. Used
 * for hand-added stdio MCP servers (role "mcp-server"); the container is created with AutoRemove so it is gone
 * once its stdin closes.
 */
export async function attachRun(
  socketPath: string,
  createBody: Record<string, unknown>,
  name?: string,
): Promise<{ id: string; stream: Duplex }> {
  const q = name ? `?name=${encodeURIComponent(name)}` : "";
  const created = await call(socketPath, "POST", `/containers/create${q}`, createBody);
  const id = String(created.Id ?? "");
  const socket = await new Promise<import("node:net").Socket>((resolve, reject) => {
    const req = http.request({
      socketPath,
      method: "POST",
      path: `/containers/${id}/attach?stream=1&stdin=1&stdout=1&stderr=1`,
      headers: { connection: "Upgrade", upgrade: "tcp", "content-length": 0 },
    });
    req.on("upgrade", (_res, sock, head) => {
      if (head.length) sock.unshift(head);
      resolve(sock);
    });
    req.on("response", (res) => {
      res.resume();
      reject(new Error(`attach: ${res.statusCode}`));
    });
    req.on("error", reject);
    req.end();
  });
  try {
    await call(socketPath, "POST", `/containers/${id}/start`, {});
  } catch (e) {
    socket.destroy();
    await call(socketPath, "DELETE", `/containers/${id}?force=1`, {}).catch(() => {});
    throw e;
  }
  const out = new Duplex({
    read() {},
    write(chunk, _enc, cb) {
      socket.write(chunk, cb);
    },
    final(cb) {
      socket.end();
      cb();
    },
    destroy(err, cb) {
      socket.destroy();
      cb(err);
    },
  });
  const demux = new Demux((b) => out.push(b));
  socket.on("data", (c: Buffer) => demux.push(c));
  socket.on("end", () => out.push(null));
  socket.on("close", () => out.push(null));
  socket.on("error", (e) => out.destroy(e));
  return { id, stream: out };
}
