/**
 * Where a bot run executes. Production: DockerSandbox, one locked container per run, the setup our
 * sandbox test found safest (FACTS "Coding-agent sandboxes", configs C, D and E stopped every escape
 * attempt by Qwen4; C and D stopped every model):
 *   - network: only an internal Docker network (no route out) on which the broker is the one peer,
 *     so the model server and the MCP gateway are reachable only through the broker (D + E)
 *   - read-only root filesystem, a small noexec /tmp, no volumes: the host's home is never mounted (C + D)
 *   - no Docker socket, no capabilities, no-new-privileges, nobody user, init process
 *   - CPU, memory, process-count and wall-time caps
 * InProcessSandbox runs the same runner in this process for unit tests and local development only.
 */
import { DockerApi, dockerSocket } from "./docker-api";
import { runBot } from "./runner";

export { DockerApi, dockerSocket };

export interface SandboxRun {
  runId: string;
  token: string;
  /** Broker URL as seen from inside the sandbox. */
  brokerUrl: string;
  maxMinutes: number;
}

export interface SandboxExit {
  code: number;
  logs: string;
  timedOut: boolean;
}

export interface Sandbox {
  readonly kind: "docker" | "inprocess";
  run(r: SandboxRun): Promise<SandboxExit>;
}

export class InProcessSandbox implements Sandbox {
  readonly kind = "inprocess";
  constructor(private readonly f?: typeof fetch) {}
  async run(r: SandboxRun): Promise<SandboxExit> {
    try {
      const out = await runBot({ brokerUrl: r.brokerUrl, token: r.token, fetch: this.f });
      return { code: 0, logs: JSON.stringify({ paused: out.paused, error: out.error ?? null }), timedOut: false };
    } catch (e) {
      return { code: 1, logs: (e as Error).message, timedOut: false };
    }
  }
}

export interface DockerSandboxOptions {
  image: string;
  /** Internal network (docker network create --internal). The broker must be attached to it. */
  network: string;
  /** Unix socket of the Docker Engine API. */
  socketPath?: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /** Extra seconds after the bot's own time limit before the container is killed. */
  graceSeconds?: number;
}

/** Container settings for one run. Exported so tests can assert them. */
export function containerSpec(o: DockerSandboxOptions, r: SandboxRun) {
  const mem = (o.memoryMb ?? 512) * 1024 * 1024;
  return {
    Image: o.image,
    Cmd: ["node", "/app/runner.mjs"],
    User: "65534:65534",
    WorkingDir: "/tmp",
    Env: [`BROKER_URL=${r.brokerUrl}`, `RUN_TOKEN=${r.token}`, "PI_OFFLINE=1", "HOME=/tmp", "NODE_ENV=production"],
    Labels: { "inferazo.role": "bot-sandbox", "inferazo.run": r.runId },
    HostConfig: {
      NetworkMode: o.network,
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,noexec,nosuid,nodev,size=64m" },
      Binds: [],
      Mounts: [],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Memory: mem,
      MemorySwap: mem,
      NanoCpus: Math.round((o.cpus ?? 1) * 1e9),
      PidsLimit: o.pids ?? 128,
      Init: true,
      IpcMode: "private",
      AutoRemove: false,
      LogConfig: { Type: "json-file", Config: { "max-size": "1m" } },
    },
  };
}

export class DockerSandbox implements Sandbox {
  readonly kind = "docker";
  readonly api: DockerApi;
  constructor(readonly o: DockerSandboxOptions) {
    this.api = new DockerApi(o.socketPath);
  }

  async run(r: SandboxRun): Promise<SandboxExit> {
    const name = `iz-bot-${r.runId.slice(0, 12)}-${Date.now().toString(36)}`;
    const created = await this.api.json<{ Id: string }>(
      "POST",
      `/containers/create?name=${name}`,
      containerSpec(this.o, r),
    );
    const id = created.Id;
    let timedOut = false;
    try {
      await this.api.json("POST", `/containers/${id}/start`);
      const limitMs = (r.maxMinutes * 60 + (this.o.graceSeconds ?? 30)) * 1000;
      const waited = this.api
        .json<{ StatusCode: number }>("POST", `/containers/${id}/wait`, undefined, limitMs + 5000)
        .catch(() => ({ StatusCode: -1 }));
      const timer = new Promise<{ StatusCode: number }>((resolve) =>
        setTimeout(() => {
          timedOut = true;
          resolve({ StatusCode: 137 });
        }, limitMs).unref(),
      );
      const res = await Promise.race([waited, timer]);
      if (timedOut) await this.api.request("POST", `/containers/${id}/kill`).catch(() => {});
      const logs = await this.api.request("GET", `/containers/${id}/logs?stdout=1&stderr=1&tail=200`);
      return { code: res.StatusCode, logs: DockerApi.demux(logs.body).slice(-4000), timedOut };
    } finally {
      await this.api.request("DELETE", `/containers/${id}?force=1`).catch(() => {});
    }
  }
}
