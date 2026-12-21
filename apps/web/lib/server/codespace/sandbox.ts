import { createHash } from "node:crypto";
import { chmod, mkdir } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import { StreamDemux } from "@inferazo/terminal";

/**
 * One long-lived container per active project (infra/workspace/Dockerfile), started only through the Docker socket
 * proxy (packages/docker-proxy, checkCodeWorkspace), which refuses anything looser than codeWorkspaceSpec: no
 * network, read-only root, tmpfs /tmp, no capabilities, no-new-privileges, uid 65534, init, 1 GB / 1 CPU / 512
 * processes, and exactly three folders of the project from the codespace volume (/work, /sock, /home/iz). The web
 * process talks to it in three ways only: files on the volume, unix sockets in /sock, and exec of the image's own
 * helpers (iz-agent, iz-setup, iz-run, iz-stop, iz-dev), as the sandbox user.
 */
export interface ProjectDirs {
  root: string;
  work: string;
  sock: string;
  home: string;
  gitDir: string;
}

export interface WorkspaceRef {
  tenantId: string;
  projectId: string;
  dirs: ProjectDirs;
  /** Preview base path (with the key) and port, passed as IZ_BASE / IZ_PORT. */
  base: string;
  port: number;
}

export interface ExecResult {
  exitCode: number;
}

export interface Workspace {
  readonly kind: "docker" | "fake";
  /** Start the project's container if it is not running. Returns true when it was started now. */
  ensure(ref: WorkspaceRef): Promise<boolean>;
  running(ref: Pick<WorkspaceRef, "tenantId" | "projectId">): Promise<boolean>;
  stop(ref: Pick<WorkspaceRef, "tenantId" | "projectId">): Promise<void>;
  /** Run one helper and stream its output (stdout and stderr, in order) to onData. */
  exec(
    ref: WorkspaceRef,
    cmd: string[],
    onData: (chunk: string, stream: "out" | "err") => void,
    o?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<ExecResult>;
}

export const HELPERS = ["iz-agent", "iz-setup", "iz-run", "iz-stop", "iz-dev"] as const;

export function containerNameFor(tenantId: string, projectId: string): string {
  return `iz-cws-${createHash("sha256").update(`${tenantId}:${projectId}`).digest("hex").slice(0, 16)}`;
}

export interface DockerWorkspaceOptions {
  image: string;
  socketPath: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /** Named volume holding the codespace folder, and where it is mounted in this process (production). */
  volume?: string;
  volumeDir?: string;
}

function mount(o: DockerWorkspaceOptions, source: string, target: string) {
  if (o.volume && o.volumeDir) {
    const sub = path.relative(o.volumeDir, source);
    if (!sub || sub.startsWith("..") || path.isAbsolute(sub)) throw new Error(`${source} is outside the codespace`);
    return { Type: "volume", Source: o.volume, Target: target, VolumeOptions: { Subpath: sub, NoCopy: true } };
  }
  return { Type: "bind", Source: source, Target: target };
}

export function workspaceEnv(ref: WorkspaceRef): string[] {
  const proxy = "http://127.0.0.1:3128";
  return [
    "HOME=/home/iz",
    `IZ_BASE=${ref.base}`,
    `IZ_PORT=${ref.port}`,
    `HTTP_PROXY=${proxy}`,
    `HTTPS_PROXY=${proxy}`,
    `http_proxy=${proxy}`,
    `https_proxy=${proxy}`,
    "NO_PROXY=127.0.0.1,localhost",
    "no_proxy=127.0.0.1,localhost",
    "NODE_USE_ENV_PROXY=1",
    "npm_config_cache=/home/iz/.npm",
    "PIP_CACHE_DIR=/home/iz/.cache/pip",
    "PATH=/work/node_modules/.bin:/work/.venv/bin:/usr/local/bin:/usr/local/sbin:/usr/sbin:/usr/bin:/sbin:/bin",
    "PI_CODING_AGENT_DIR=/sock/agent",
    "PI_OFFLINE=1",
    "CI=1",
    "BROWSER=none",
    "PYTHONUNBUFFERED=1",
    "NEXT_TELEMETRY_DISABLED=1",
  ];
}

/** The container body (Docker Engine API). Exported so tests check every wall and that the proxy accepts it. */
export function codeWorkspaceSpec(o: DockerWorkspaceOptions, ref: WorkspaceRef) {
  const mem = (o.memoryMb ?? 1024) * 1024 * 1024;
  return {
    Image: o.image,
    User: "65534:65534",
    WorkingDir: "/work",
    Env: workspaceEnv(ref),
    Labels: {
      "inferazo.role": "code-workspace",
      "inferazo.tenant": ref.tenantId,
      "inferazo.project": ref.projectId,
    },
    HostConfig: {
      NetworkMode: "none",
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=256m" },
      Mounts: [mount(o, ref.dirs.work, "/work"), mount(o, ref.dirs.sock, "/sock"), mount(o, ref.dirs.home, "/home/iz")],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Memory: mem,
      MemorySwap: mem,
      NanoCpus: Math.round((o.cpus ?? 1) * 1e9),
      PidsLimit: o.pids ?? 512,
      Init: true,
      IpcMode: "private",
      LogConfig: { Type: "json-file", Config: { "max-size": "8m" } },
    },
  };
}

/** The folders the sandbox (uid 65534) writes to: open them to it (they hold no secrets; repo.git stays closed). */
export async function prepareDirs(d: ProjectDirs): Promise<void> {
  for (const p of [d.work, d.sock, d.home, path.join(d.sock, "agent")]) {
    await mkdir(p, { recursive: true });
    await chmod(p, 0o777);
  }
}

class DockerError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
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
          const text = Buffer.concat(chunks).toString("utf8");
          const status = res.statusCode ?? 500;
          if (status >= 300 && status !== 304) {
            let msg = text;
            try {
              msg = JSON.parse(text).message ?? text;
            } catch {}
            reject(
              new DockerError(status, `docker ${method} ${p.split("?")[0]}: ${status} ${String(msg).slice(0, 300)}`),
            );
          } else {
            try {
              resolve(text ? JSON.parse(text) : {});
            } catch {
              resolve(text);
            }
          }
        });
      },
    );
    req.on("timeout", () => req.destroy(new Error("docker did not answer")));
    req.on("error", reject);
    req.end(data);
  });
}

export { StreamDemux };

export class DockerWorkspace implements Workspace {
  readonly kind = "docker";
  constructor(private readonly o: DockerWorkspaceOptions) {}

  private async inspect(name: string): Promise<{ Id: string; State: { Running: boolean } } | null> {
    try {
      return await call(this.o.socketPath, "GET", `/containers/${name}/json`);
    } catch (e) {
      if (e instanceof DockerError && e.status === 404) return null;
      throw e;
    }
  }

  async running(ref: Pick<WorkspaceRef, "tenantId" | "projectId">): Promise<boolean> {
    const c = await this.inspect(containerNameFor(ref.tenantId, ref.projectId));
    return !!c?.State?.Running;
  }

  async ensure(ref: WorkspaceRef): Promise<boolean> {
    const name = containerNameFor(ref.tenantId, ref.projectId);
    const c = await this.inspect(name);
    if (c?.State?.Running) return false;
    if (c) await call(this.o.socketPath, "DELETE", `/containers/${c.Id}?force=1`).catch(() => {});
    await prepareDirs(ref.dirs);
    const created = await call(
      this.o.socketPath,
      "POST",
      `/containers/create?name=${name}`,
      codeWorkspaceSpec(this.o, ref),
    );
    await call(this.o.socketPath, "POST", `/containers/${created.Id}/start`);
    return true;
  }

  async stop(ref: Pick<WorkspaceRef, "tenantId" | "projectId">): Promise<void> {
    const name = containerNameFor(ref.tenantId, ref.projectId);
    const c = await this.inspect(name);
    if (!c) return;
    await call(this.o.socketPath, "POST", `/containers/${c.Id}/stop?t=3`, undefined, 20_000).catch(() => {});
    await call(this.o.socketPath, "DELETE", `/containers/${c.Id}?force=1`).catch(() => {});
  }

  async exec(
    ref: WorkspaceRef,
    cmd: string[],
    onData: (chunk: string, stream: "out" | "err") => void,
    o: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ExecResult> {
    if (!HELPERS.includes(cmd[0] as (typeof HELPERS)[number])) throw new Error(`not a workspace helper: ${cmd[0]}`);
    const name = containerNameFor(ref.tenantId, ref.projectId);
    const created = await call(this.o.socketPath, "POST", `/containers/${name}/exec`, {
      AttachStdin: false,
      AttachStdout: true,
      AttachStderr: true,
      Tty: false,
      Cmd: cmd,
    });
    const id = String(created.Id ?? "");
    const body = Buffer.from(JSON.stringify({ Detach: false, Tty: false }));
    await new Promise<void>((resolve, reject) => {
      const req = http.request({
        socketPath: this.o.socketPath,
        method: "POST",
        path: `/exec/${id}/start`,
        headers: {
          "content-type": "application/json",
          "content-length": body.length,
          connection: "Upgrade",
          upgrade: "tcp",
        },
      });
      const dec = { out: new TextDecoder(), err: new TextDecoder() };
      const demux = new StreamDemux((b, s) => onData(dec[s].decode(b, { stream: true }), s));
      let timer: NodeJS.Timeout | undefined;
      const attach = (src: NodeJS.ReadableStream & { destroy(): void }) => {
        src.on("data", (c: Buffer) => demux.push(c));
        src.on("end", () => resolve());
        src.on("close", () => resolve());
        src.on("error", () => resolve());
        if (o.timeoutMs) timer = setTimeout(() => src.destroy(), o.timeoutMs);
        o.signal?.addEventListener("abort", () => src.destroy(), { once: true });
      };
      req.on("upgrade", (_res, sock, head) => {
        if (head.length) demux.push(head);
        attach(sock);
        sock.on("close", () => clearTimeout(timer));
      });
      req.on("response", (res) => {
        // Some Docker versions answer 200 and stream on the plain response.
        if ((res.statusCode ?? 500) >= 300) {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () =>
            reject(new Error(`exec start: ${res.statusCode} ${Buffer.concat(chunks).toString().slice(0, 300)}`)),
          );
        } else {
          attach(res);
          res.on("close", () => clearTimeout(timer));
        }
      });
      req.on("error", reject);
      req.end(body);
    });
    // The stream ends when the process exits; Docker may need a moment to record the exit code.
    for (let i = 0; i < 20; i++) {
      const j = await call(this.o.socketPath, "GET", `/exec/${id}/json`).catch(() => null);
      if (j && j.Running === false) return { exitCode: Number(j.ExitCode ?? -1) };
      await new Promise((r) => setTimeout(r, 150));
    }
    return { exitCode: -1 };
  }
}
