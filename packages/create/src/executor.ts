/**
 * Where a render runs. In production: a new short-lived container per render from the media-render image, created
 * only through the Docker socket proxy (role "media-render", packages/docker-proxy checkMediaRender), with no
 * network, a read-only root, every capability dropped, uid 65534, 4 GB / 2 CPU / 512 processes, the job's "in"
 * folder read-only at /in and its "out" folder at /out (sub-folders of the render scratch volume) and tmpfs /tmp.
 * It is killed at the time cap (10 minutes) and always removed. For developers and tests the same render code
 * runs in a child process on this machine ("local").
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const RENDER_ROLE = "media-render";

export interface RenderRun {
  tenantId: string;
  jobId: string;
  /** The job's folder: in/ (job.json and files), out/ (results), on this machine. */
  dir: string;
}

export interface RenderOutcome {
  exitCode: number;
  timedOut: boolean;
  log: string;
}

export interface RenderExecutor {
  readonly kind: "docker" | "local";
  run(r: RenderRun, o?: { timeoutMs?: number; signal?: AbortSignal }): Promise<RenderOutcome>;
}

export interface DockerRenderOptions {
  image: string;
  socketPath: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /** Named volume holding the render scratch folder, and where it is mounted in this process. */
  volume?: string;
  volumeDir?: string;
}

export function renderContainerName(tenantId: string, jobId: string): string {
  return `iz-render-${createHash("sha256").update(`${tenantId}:${jobId}`).digest("hex").slice(0, 16)}`;
}

function mount(o: DockerRenderOptions, source: string, target: string, readOnly: boolean) {
  if (o.volume && o.volumeDir) {
    const sub = path.relative(o.volumeDir, source);
    if (!sub || sub.startsWith("..") || path.isAbsolute(sub)) throw new Error(`${source} is outside the render folder`);
    return {
      Type: "volume",
      Source: o.volume,
      Target: target,
      ReadOnly: readOnly,
      VolumeOptions: { Subpath: sub, NoCopy: true },
    };
  }
  return { Type: "bind", Source: source, Target: target, ReadOnly: readOnly };
}

/** The container body. Exported so tests check every wall and that the proxy accepts exactly this. */
export function renderSpec(o: DockerRenderOptions, r: RenderRun) {
  const mem = (o.memoryMb ?? 4096) * 1024 * 1024;
  return {
    Image: o.image,
    User: "65534:65534",
    WorkingDir: "/tmp",
    Env: ["HOME=/tmp", "RENDER_WORK_DIR=/tmp/work", "RENDER_DEADLINE_S=570"],
    Labels: { "inferazo.role": RENDER_ROLE, "inferazo.tenant": r.tenantId, "inferazo.job": r.jobId },
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=1536m" },
      Mounts: [mount(o, path.join(r.dir, "in"), "/in", true), mount(o, path.join(r.dir, "out"), "/out", false)],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Memory: mem,
      MemorySwap: mem,
      NanoCpus: Math.round((o.cpus ?? 2) * 1e9),
      PidsLimit: o.pids ?? 512,
      Init: true,
      IpcMode: "private",
      LogConfig: { Type: "json-file", Config: { "max-size": "2m" } },
    },
  };
}

class DockerError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function call(socketPath: string, method: string, p: string, body?: unknown, timeoutMs = 30_000): Promise<any> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? undefined : Buffer.from(JSON.stringify(body));
    const req = http.request(
      {
        socketPath,
        method,
        path: p,
        headers: data ? { "content-type": "application/json", "content-length": data.length } : {},
        timeout: timeoutMs,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => {
          const raw = Buffer.concat(chunks);
          const status = res.statusCode ?? 500;
          if (status >= 300 && status !== 304) {
            let msg = raw.toString("utf8");
            try {
              msg = JSON.parse(msg).message ?? msg;
            } catch {}
            reject(
              new DockerError(status, `docker ${method} ${p.split("?")[0]}: ${status} ${String(msg).slice(0, 300)}`),
            );
            return;
          }
          const ct = String(res.headers["content-type"] ?? "");
          if (ct.includes("json")) {
            try {
              resolve(JSON.parse(raw.toString("utf8")));
              return;
            } catch {}
          }
          resolve(raw);
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("docker did not answer")));
    req.on("error", reject);
    req.end(data);
  });
}

/** Docker's multiplexed log stream (8-byte headers) to text. */
export function demuxLogs(buf: Buffer): string {
  const out: string[] = [];
  let i = 0;
  while (i + 8 <= buf.length) {
    const len = buf.readUInt32BE(i + 4);
    out.push(buf.subarray(i + 8, i + 8 + len).toString("utf8"));
    i += 8 + len;
  }
  return out.length ? out.join("") : buf.toString("utf8");
}

export class DockerRenderExecutor implements RenderExecutor {
  readonly kind = "docker";
  private readonly o: DockerRenderOptions;
  constructor(o: DockerRenderOptions) {
    this.o = o;
  }

  async run(r: RenderRun, opt: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RenderOutcome> {
    const s = this.o.socketPath;
    const name = renderContainerName(r.tenantId, r.jobId);
    await call(s, "DELETE", `/containers/${name}?force=1`).catch(() => {});
    const created = await call(s, "POST", `/containers/create?name=${name}`, renderSpec(this.o, r));
    const id = String(created.Id);
    let timedOut = false;
    const kill = () => call(s, "POST", `/containers/${id}/kill`).catch(() => {});
    const timer = setTimeout(
      () => {
        timedOut = true;
        void kill();
      },
      opt.timeoutMs ?? 10 * 60_000,
    );
    opt.signal?.addEventListener("abort", () => void kill(), { once: true });
    try {
      await call(s, "POST", `/containers/${id}/start`);
      const waited = await call(s, "POST", `/containers/${id}/wait`, undefined, (opt.timeoutMs ?? 600_000) + 60_000);
      const logs = await call(s, "GET", `/containers/${id}/logs?stdout=1&stderr=1&tail=200`).catch(() =>
        Buffer.alloc(0),
      );
      return {
        exitCode: Number(waited?.StatusCode ?? -1),
        timedOut,
        log: demuxLogs(Buffer.isBuffer(logs) ? logs : Buffer.from(String(logs))).slice(-4000),
      };
    } finally {
      clearTimeout(timer);
      await call(s, "DELETE", `/containers/${id}?force=1`).catch(() => {});
    }
  }
}

/** Developers and tests: the same render code in a child process (needs Chromium and ffmpeg on this machine). */
export class LocalRenderExecutor implements RenderExecutor {
  readonly kind = "local";
  async run(r: RenderRun, opt: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<RenderOutcome> {
    const main = path.join(path.dirname(fileURLToPath(import.meta.url)), "render", "main.ts");
    return new Promise((resolve) => {
      const p = spawn(process.execPath, [main, path.join(r.dir, "in"), path.join(r.dir, "out")], {
        env: { ...process.env, RENDER_WORK_DIR: path.join(r.dir, "work") },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let log = "";
      const add = (b: Buffer) => {
        log = (log + b.toString()).slice(-8000);
      };
      p.stdout.on("data", add);
      p.stderr.on("data", add);
      let timedOut = false;
      const timer = setTimeout(
        () => {
          timedOut = true;
          p.kill("SIGKILL");
        },
        opt.timeoutMs ?? 10 * 60_000,
      );
      opt.signal?.addEventListener("abort", () => p.kill("SIGKILL"), { once: true });
      p.on("close", (code) => {
        clearTimeout(timer);
        resolve({ exitCode: code ?? -1, timedOut, log: log.slice(-4000) });
      });
    });
  }
}
