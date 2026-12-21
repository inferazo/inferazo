import http from "node:http";
import { FRAME, FROM_GUEST, FrameReader } from "@inferazo/desk/guest-protocol";
import { AUTH_HEADER, signRequest } from "@inferazo/desk/host-protocol";
import type { DeskReply, DeskSession } from "@inferazo/gateway";
import type { DeskFile, DeskRequest, DeskRunner, DeskSpec } from "./desk";

/**
 * Desktops on the desk host (docs/security/desk-isolation.md): one Firecracker microVM per desktop, started by
 * apps/desk-host, a service of its own system user outside Docker. This server reaches it only through a unix socket
 * (DESK_HOST_SOCKET, bind-mounted into the web container) with a signed token on every request (DESK_HOST_SECRET).
 * The desk host can start, stop and drive desktops and pass egress-policy calls to the egress proxy; it holds no
 * database, no app secrets and no Docker access, and the VMs it runs cannot reach this server's containers.
 */
export interface HostLink {
  socketPath: string;
  secret: string;
}

export function hostLinkFromEnv(env: Record<string, string | undefined> = process.env): HostLink | null {
  const socketPath = env.DESK_HOST_SOCKET;
  if (!socketPath) return null;
  return { socketPath, secret: env.DESK_HOST_SECRET ?? "" };
}

interface Opts {
  body?: unknown;
  /** A streamed body (an upload, a home snapshot): signed as "stream". */
  stream?: AsyncIterable<Buffer> | Buffer;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Hand back the response unread (downloads, snapshots, the terminal). */
  raw?: boolean;
}

export class DeskHostError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** One signed call to the desk host. JSON answers are parsed; errors carry the desk host's message. */
export function hostCall(link: HostLink, method: string, path: string, o: Opts = {}): Promise<any> {
  const data = o.body === undefined ? undefined : Buffer.from(JSON.stringify(o.body));
  const token = signRequest(link.secret, method, path, o.stream ? "stream" : (data ?? ""));
  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        socketPath: link.socketPath,
        method,
        path,
        headers: {
          [AUTH_HEADER]: token,
          ...(data ? { "content-type": "application/json", "content-length": data.length } : {}),
          ...o.headers,
        },
        timeout: o.timeoutMs ?? 120_000,
      },
      (res) => {
        const status = res.statusCode ?? 502;
        if (o.raw && status < 400) return resolve(res);
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("error", reject);
        res.on("end", () => {
          const text = Buffer.concat(parts).toString("utf8");
          let j: any = null;
          try {
            j = text ? JSON.parse(text) : null;
          } catch {}
          if (status >= 400) return reject(new DeskHostError(status, j?.error ?? `the desk host answered ${status}`));
          resolve(status === 204 ? null : j);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("the desk host did not answer in time")));
    req.on("error", (e) =>
      reject(
        e instanceof DeskHostError
          ? e
          : new DeskHostError(503, `The bot computers' host is not answering (${(e as Error).message.slice(0, 100)})`),
      ),
    );
    if (o.stream) {
      void (async () => {
        try {
          if (Buffer.isBuffer(o.stream)) req.write(o.stream);
          else
            for await (const c of o.stream as AsyncIterable<Buffer>)
              if (!req.write(c)) await new Promise((r) => req.once("drain", r));
          req.end();
        } catch (e) {
          req.destroy(e as Error);
        }
      })();
    } else req.end(data);
  });
}

class HostSession implements DeskSession {
  constructor(
    private link: HostLink,
    private id: string,
  ) {}
  async call(tool: string, args: Record<string, unknown>): Promise<DeskReply> {
    try {
      return (await hostCall(this.link, "POST", `/v1/desks/${this.id}/call`, {
        body: { tool, args },
        timeoutMs: 120_000,
      })) as DeskReply;
    } catch (e) {
      // the same as a container desk: a failed tool is an error with deskctl's words
      throw new Error((e as Error).message);
    }
  }
}

async function readAll(res: http.IncomingMessage, onChunk: (c: Buffer) => Promise<void>): Promise<number> {
  let n = 0;
  for await (const c of res as AsyncIterable<Buffer>) {
    n += c.length;
    await onChunk(c);
  }
  return n;
}

const enc = encodeURIComponent;

export class HostDeskRunner implements DeskRunner {
  readonly kind = "vm" as const;
  constructor(private readonly link: HostLink) {}

  async start(s: DeskSpec) {
    const r = await hostCall(this.link, "POST", "/v1/desks", {
      body: {
        spec: {
          tenantId: s.tenantId,
          computerId: s.computerId,
          name: s.name,
          homeUrl: s.homeUrl,
          allow: s.allow,
          deny: s.deny,
          record: s.record,
          maxSeconds: s.maxSeconds,
          downloads: s.downloads,
          home: s.home,
          maintenance: s.maintenance,
        },
      },
      timeoutMs: 150_000,
    });
    return { containerId: String(r.containerId), ip: (r.ip as string | null) ?? null };
  }
  async stop(id: string) {
    await hostCall(this.link, "POST", `/v1/desks/${enc(id)}/stop`, { body: {} }).catch(() => {});
  }
  async running(id: string) {
    const r = await hostCall(this.link, "GET", `/v1/desks/${enc(id)}`).catch(() => null);
    return r?.running === true;
  }
  async session(id: string): Promise<DeskSession> {
    return new HostSession(this.link, enc(id));
  }
  async recording(id: string) {
    const r = (await hostCall(this.link, "GET", `/v1/desks/${enc(id)}/recording`, {
      raw: true,
      timeoutMs: 300_000,
    }).catch(() => null)) as http.IncomingMessage | null;
    if (!r || r.statusCode === 204) return null;
    const parts: Buffer[] = [];
    await readAll(r, async (c) => void parts.push(c));
    return Buffer.concat(parts);
  }
  async readDownload(id: string, name: string, onChunk: (c: Buffer) => Promise<void>) {
    const r = await hostCall(this.link, "GET", `/v1/desks/${enc(id)}/downloads?name=${enc(name)}`, {
      raw: true,
      timeoutMs: 6 * 3_600_000,
    });
    return readAll(r, onChunk);
  }
  async putUpload(id: string, name: string, data: Buffer) {
    const r = await hostCall(this.link, "PUT", `/v1/desks/${enc(id)}/uploads?name=${enc(name)}`, {
      stream: data,
      headers: { "content-type": "application/octet-stream", "content-length": String(data.length) },
    });
    return String(r.path);
  }
  async ensureHome(tenantId: string, volume: string, quotaBytes: number) {
    await hostCall(this.link, "POST", "/v1/homes", { body: { tenantId, volume, quotaBytes } });
  }
  async removeHome(volume: string) {
    await hostCall(this.link, "DELETE", `/v1/homes/${enc(volume)}`).catch(() => {});
  }
  async homeSnapshot(id: string, onChunk: (c: Buffer) => Promise<void>) {
    const r = await hostCall(this.link, "GET", `/v1/desks/${enc(id)}/home`, { raw: true, timeoutMs: 30 * 60_000 });
    return readAll(r, onChunk);
  }
  async homeRestore(id: string, chunks: AsyncIterable<Buffer>) {
    await hostCall(this.link, "PUT", `/v1/desks/${enc(id)}/home`, {
      stream: chunks,
      headers: { "content-type": "application/gzip" },
      timeoutMs: 30 * 60_000,
    });
  }
  async homeSize(id: string) {
    return Number((await hostCall(this.link, "GET", `/v1/desks/${enc(id)}/home-size`)).bytes ?? 0);
  }
  async homeCleanApps(id: string) {
    await hostCall(this.link, "POST", `/v1/desks/${enc(id)}/home-clean`, { body: {} });
  }
  async status(id: string, after: number): Promise<{ files: DeskFile[]; requests: DeskRequest[]; next: number }> {
    return hostCall(this.link, "GET", `/v1/desks/${enc(id)}/status?after=${Math.max(0, Math.floor(after))}`);
  }
  async runCommand(
    id: string,
    a: { cmd: string; cwd: string; timeoutS: number },
    onChunk: (c: Buffer) => void,
  ): Promise<{ exitCode: number; timedOut: boolean }> {
    const r = (await hostCall(this.link, "POST", `/v1/desks/${enc(id)}/run`, {
      body: a,
      raw: true,
      timeoutMs: (Math.min(120, a.timeoutS) + 30) * 1000,
    })) as http.IncomingMessage;
    const reader = new FrameReader(FROM_GUEST);
    let exitCode = -1;
    for await (const c of r as AsyncIterable<Buffer>)
      for (const f of reader.push(c)) {
        if (f.type === FRAME.OUTPUT) onChunk(Buffer.from(f.payload));
        else if (f.type === FRAME.EXIT) exitCode = f.payload.readInt32BE(0);
      }
    return { exitCode, timedOut: exitCode === 124 || exitCode === 137 };
  }

  /** The egress proxy's control API (per-desktop site policy, events, robots.txt), through the desk host. */
  egress(method: string, path: string, body: unknown, token: string) {
    return hostCall(this.link, method, `/v1/egress${path}`, {
      body,
      headers: { authorization: `Bearer ${token}` },
      timeoutMs: 15_000,
    });
  }

  /** The desk host's state and its abnormal-behaviour alerts (Admin → Status). */
  async overview() {
    const [health, alerts] = await Promise.all([
      hostCall(this.link, "GET", "/v1/health", { timeoutMs: 5000 }),
      hostCall(this.link, "GET", "/v1/alerts", { timeoutMs: 5000 }),
    ]);
    return { health, alerts: (alerts?.alerts ?? []) as DeskHostAlert[] };
  }
}

export interface DeskHostAlert {
  at: string;
  level: "critical" | "warning";
  kind: string;
  deskId?: string;
  tenantId?: string;
  detail: string;
}
