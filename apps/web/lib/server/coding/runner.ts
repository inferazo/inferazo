import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DockerApi, dockerSocket } from "@inferazo/bots/docker";
import { AGENT_RULES, type PiOutcome, parsePiEvents, type Step } from "./pi-events";

/**
 * Where the coding agent runs. Production: DockerCodeRunner, one locked container per turn, built from
 * infra/sandbox/code.Dockerfile (pi coding agent 1.10.0). Its settings follow our sandbox test (FACTS
 * "Coding-agent sandboxes": a no-network, read-only container stopped every escape attempt) and match the bot
 * sandbox (packages/bots): no network at all, read-only root, small tmpfs, no capabilities, no-new-privileges,
 * uid 65534, init, CPU/memory/pid caps and a wall-time limit. It is started through the Engine API on the Docker
 * socket proxy (packages/docker-proxy), which refuses any container that does not keep those settings. The only things
 * mounted are the work tree (/work, read-write) and a per-turn folder (/sock) holding the model socket, pi's
 * models.json and the prompt. The model is reached only through that unix socket, served by the web process
 * (relay.ts), which adds the key, pins the model and meters spend. No git credentials ever enter it.
 *
 * FakeCodeRunner (CODING_RUNNER=fake) makes a deterministic edit in this process, for the HTTP test suite.
 */
export interface TurnInput {
  /** Host path of the work tree. */
  work: string;
  /** Host path of this turn's socket folder (holds model.sock). */
  sockDir: string;
  /** The whole instruction for this turn (task, earlier conversation, the new message). */
  prompt: string;
  /** Model name as the relay serves it. */
  model: string;
  tenantId: string;
  taskId: string;
  /** Package mirror allowed for this turn (only when the admin chose "package mirror" and a person approved). */
  mirror?: { network: string; npmRegistry?: string; pipIndex?: string } | null;
  maxSeconds?: number;
  /** Used by the fake runner instead of the relay. */
  chat?: (prompt: string) => Promise<string>;
}

export interface TurnResult extends PiOutcome {
  exitCode: number;
  timedOut: boolean;
  log: string;
}

export interface CodeRunner {
  readonly kind: "docker" | "fake";
  runTurn(t: TurnInput): Promise<TurnResult>;
}

export interface DockerCodeOptions {
  image: string;
  memoryMb?: number;
  cpus?: number;
  pids?: number;
  /** Docker Engine API socket: the Docker socket proxy (packages/docker-proxy), never the real socket. */
  socketPath?: string;
  /**
   * Where the work trees and turn folders live, when they are inside a named Docker volume (production): the volume
   * name and the folder it is mounted at in this process. Each sandbox then mounts only its own sub-folders
   * (VolumeOptions.Subpath). Without it, folders are bind-mounted by path (development: this process runs on the host).
   */
  scratchVolume?: string;
  scratchDir?: string;
}

export function containerName(t: { tenantId: string; taskId: string }): string {
  const h = createHash("sha256").update(`${t.tenantId}:${t.taskId}`).digest("hex").slice(0, 12);
  return `iz-code-${h}-${Date.now().toString(36)}`;
}

function scratchMount(o: DockerCodeOptions, source: string, target: string) {
  if (o.scratchVolume && o.scratchDir) {
    const sub = path.relative(o.scratchDir, source);
    if (!sub || sub.startsWith("..") || path.isAbsolute(sub))
      throw new Error(`${source} is outside the scratch folder`);
    return { Type: "volume", Source: o.scratchVolume, Target: target, VolumeOptions: { Subpath: sub, NoCopy: true } };
  }
  return { Type: "bind", Source: source, Target: target };
}

/**
 * Container settings for one turn (Docker Engine API body), the same hardening as the bot sandbox
 * (packages/bots containerSpec) and what the Docker socket proxy demands: uid 65534, read-only root, no
 * capabilities, no-new-privileges, no network (or the admin's package-mirror network, which must be internal),
 * memory = swap, CPU and pid caps, init. Exported so tests can check every wall, and that the proxy accepts it.
 */
export function codeContainerSpec(o: DockerCodeOptions, t: TurnInput) {
  const mem = (o.memoryMb ?? 2048) * 1024 * 1024;
  const env: string[] = ["PI_OFFLINE=1", "HOME=/tmp/home", "PI_CODING_AGENT_DIR=/sock/agent", `IZ_MODEL=${t.model}`];
  if (t.mirror?.npmRegistry) env.push(`npm_config_registry=${t.mirror.npmRegistry}`);
  if (t.mirror?.pipIndex) env.push(`PIP_INDEX_URL=${t.mirror.pipIndex}`);
  return {
    Image: o.image,
    User: "65534:65534",
    WorkingDir: "/work",
    Env: env,
    Labels: { "inferazo.role": "code-sandbox", "inferazo.tenant": t.tenantId, "inferazo.task": t.taskId },
    HostConfig: {
      NetworkMode: t.mirror?.network ?? "none",
      ReadonlyRootfs: true,
      Tmpfs: { "/tmp": "rw,nosuid,nodev,size=512m" },
      Mounts: [scratchMount(o, t.work, "/work"), scratchMount(o, t.sockDir, "/sock")],
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges:true"],
      Privileged: false,
      Memory: mem,
      MemorySwap: mem,
      NanoCpus: Math.round((o.cpus ?? 2) * 1e9),
      PidsLimit: o.pids ?? 256,
      Init: true,
      IpcMode: "private",
      LogConfig: { Type: "json-file", Config: { "max-size": "32m" } },
    },
  };
}

/** pi's model list for the relay (written to /sock/agent/models.json). */
export function piModels(model: string) {
  return {
    providers: {
      relay: {
        baseUrl: "http://127.0.0.1:11434/v1",
        api: "openai-completions",
        apiKey: "relay",
        models: [{ id: model, name: model, contextWindow: 65536, maxTokens: 8192 }],
      },
    },
  };
}

/** The sandbox runs as uid 65534: open the work tree and turn folder to it (they hold no secrets). */
async function openTo65534(dir: string) {
  await chmod(dir, 0o777);
  for (const e of await readdir(dir, { withFileTypes: true, recursive: true })) {
    const p = path.join(e.parentPath, e.name);
    if (e.isSymbolicLink()) continue;
    await chmod(p, e.isDirectory() ? 0o777 : 0o666).catch(() => {});
  }
}

export class DockerCodeRunner implements CodeRunner {
  readonly kind = "docker";
  private readonly api: DockerApi;
  constructor(private readonly o: DockerCodeOptions) {
    this.api = new DockerApi(o.socketPath ?? dockerSocket());
  }

  async runTurn(t: TurnInput): Promise<TurnResult> {
    await mkdir(path.join(t.sockDir, "agent"), { recursive: true });
    await writeFile(path.join(t.sockDir, "agent", "models.json"), JSON.stringify(piModels(t.model)));
    await writeFile(path.join(t.sockDir, "prompt.txt"), `${AGENT_RULES}\n\n${t.prompt}`);
    await openTo65534(t.sockDir);
    await openTo65534(t.work);
    const created = await this.api.json<{ Id: string }>(
      "POST",
      `/containers/create?name=${containerName(t)}`,
      codeContainerSpec(this.o, t),
    );
    const id = created.Id;
    let timedOut = false;
    try {
      await this.api.json("POST", `/containers/${id}/start`);
      const limitMs = (t.maxSeconds ?? 900) * 1000;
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
      const out = await this.api.request("GET", `/containers/${id}/logs?stdout=1`, undefined, 60_000);
      const err = await this.api.request("GET", `/containers/${id}/logs?stderr=1&tail=100`);
      return {
        ...parsePiEvents(DockerApi.demux(out.body)),
        exitCode: res.StatusCode,
        timedOut,
        log: DockerApi.demux(err.body).slice(-4000),
      };
    } finally {
      await this.api.request("DELETE", `/containers/${id}?force=1`).catch(() => {});
    }
  }
}

/**
 * In-process stand-in for tests and development without Docker: reads the README if there is one, writes the
 * instruction to INFERAZO_NOTES.md (appending on follow-ups), asks the model for a one-line summary through the
 * same model path, and asks for a package when the instruction mentions one.
 */
export class FakeCodeRunner implements CodeRunner {
  readonly kind = "fake";
  async runTurn(t: TurnInput): Promise<TurnResult> {
    const steps: Step[] = [];
    try {
      await readFile(path.join(t.work, "README.md"), "utf8");
      steps.push({ tool: "read", summary: "read README.md" });
    } catch {
      steps.push({ tool: "bash", summary: "ran ls", failed: false });
    }
    const said = [...t.prompt.matchAll(/^Person: (.*)$/gm)].map((m) => m[1] ?? "");
    const last = said.at(-1) ?? t.prompt.split("\n").filter(Boolean).at(-1) ?? "";
    await appendFile(path.join(t.work, "INFERAZO_NOTES.md"), `- ${last.slice(0, 200)}\n`);
    steps.push({ tool: "edit", summary: "edited INFERAZO_NOTES.md" });
    steps.push({ tool: "bash", summary: "ran the tests: none in this project" });
    const summary = t.chat ? (await t.chat(last)).split("\n")[0]?.slice(0, 300) : "";
    const pkg = /\bpackage\s+([@a-z0-9._/-]+)/i.exec(last)?.[1];
    const reply = [
      `Done: noted the request in INFERAZO_NOTES.md.${summary ? ` ${summary}` : ""}`,
      pkg ? `NEED_PACKAGE: ${pkg}` : "",
    ]
      .filter(Boolean)
      .join("\n");
    return { steps, reply, usage: { input: 0, output: 0 }, exitCode: 0, timedOut: false, log: "" };
  }
}

export function codeRunner(env: Record<string, string | undefined> = process.env): CodeRunner {
  if (env.CODING_RUNNER === "fake") return new FakeCodeRunner();
  return new DockerCodeRunner({
    image: env.CODING_SANDBOX_IMAGE ?? "inferazo/code-sandbox:1",
    memoryMb: env.CODING_SANDBOX_MEMORY_MB ? Number(env.CODING_SANDBOX_MEMORY_MB) : undefined,
    scratchVolume: env.CODING_SCRATCH_VOLUME,
    scratchDir: env.CODING_SCRATCH_DIR,
  });
}
