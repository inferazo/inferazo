import { createHash } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import { type CatalogEntry, isReadOnly } from "./catalog";

/**
 * Runs external MCP servers, one per tenant and connector, never shared between tenants.
 *
 * docker (the default): `docker run -i --rm` over stdio with a read-only root, no capabilities, no new
 *   privileges, 256 MB of memory, half a CPU, 128 processes, and either no network ("none") or the network
 *   named by GATEWAY_DOCKER_NETWORK. Secrets go in through the environment of the docker CLI (`-e NAME`), so
 *   they never appear on a command line. Each container is labelled with its tenant and connector.
 * process (development, and our own trusted test fixtures): a child process with only the declared
 *   variables plus a minimal PATH/HOME, in its own working directory.
 *
 * Idle servers are stopped after GATEWAY_IDLE_MS (default 10 minutes).
 */
export interface Launch {
  tenantId: string;
  connectorId: string;
  entry: CatalogEntry;
  env: Record<string, string>;
  runner: "docker" | "process";
  /** process runner: what to start. */
  command?: string;
  args?: string[];
  cwd?: string;
  /** docker runner: image to run (defaults to the catalog's image). */
  image?: string;
  dockerNetwork?: string;
  /** --add-host entries, e.g. "host.docker.internal:host-gateway" (GATEWAY_DOCKER_EXTRA_HOSTS, comma-separated). */
  extraHosts?: string[];
}

export function dockerArgs(l: Launch): string[] {
  const image = l.image ?? l.entry.launch.docker?.image;
  if (!image) throw new Error(`${l.entry.name} has no container image; build it first (scripts/build-mcp-images.sh)`);
  const net = l.entry.network === "none" ? "none" : (l.dockerNetwork ?? "bridge");
  const short = createHash("sha256").update(`${l.tenantId}:${l.connectorId}`).digest("hex").slice(0, 12);
  return [
    "run",
    "-i",
    "--rm",
    "--name",
    `iz-mcp-${short}-${Date.now().toString(36)}`,
    "--label",
    `inferazo.tenant=${l.tenantId}`,
    "--label",
    `inferazo.connector=${l.connectorId}`,
    "--read-only",
    "--tmpfs",
    "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--memory",
    "256m",
    "--cpus",
    "0.5",
    "--pids-limit",
    "128",
    "--network",
    net,
    ...(net === "none" ? [] : (l.extraHosts ?? []).flatMap((h) => ["--add-host", h])),
    ...Object.keys(l.env).flatMap((k) => ["-e", k]),
    image,
    ...(l.entry.launch.docker?.args ?? []),
  ];
}

interface Running {
  client: Client;
  transport: StdioClientTransport;
  tools?: ToolDef[];
  lastUsed: number;
  fingerprint: string;
}

const NAME_OK = /^[A-Z][A-Z0-9_]{0,63}$/;

export class ExternalPool {
  private running = new Map<string, Running>();
  private starting = new Map<string, Promise<Running>>();
  private reaper?: NodeJS.Timeout;

  constructor(private readonly idleMs = Number(process.env.GATEWAY_IDLE_MS ?? 600_000)) {}

  private fingerprint(l: Launch): string {
    return createHash("sha256")
      .update(JSON.stringify([l.runner, l.command, l.args, l.image, l.dockerNetwork, l.env]))
      .digest("hex");
  }

  private async start(l: Launch): Promise<Running> {
    for (const k of Object.keys(l.env)) if (!NAME_OK.test(k)) throw new Error(`Bad variable name ${k}`);
    const declared = new Set(l.entry.env.map((e) => e.name));
    for (const k of Object.keys(l.env))
      if (!declared.has(k)) throw new Error(`${k} is not a variable ${l.entry.name} takes`);
    const base = getDefaultEnvironment();
    const transport =
      l.runner === "docker"
        ? new StdioClientTransport({
            command: process.env.DOCKER_BIN ?? "docker",
            args: dockerArgs(l),
            env: { ...base, ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}), ...l.env },
            stderr: "pipe",
          })
        : new StdioClientTransport({
            command: l.command ?? "node",
            args: l.args ?? [],
            cwd: l.cwd,
            env: { PATH: base.PATH ?? "/usr/bin:/bin", HOME: l.cwd ?? "/tmp", ...l.env },
            stderr: "pipe",
          });
    const client = new Client({ name: "inferazo-gateway", version: "0.3.0" }, { capabilities: {} });
    await client.connect(transport, { timeout: 60_000 });
    return { client, transport, lastUsed: Date.now(), fingerprint: this.fingerprint(l) };
  }

  private async get(l: Launch): Promise<Running> {
    const key = `${l.tenantId}:${l.connectorId}`;
    const fp = this.fingerprint(l);
    const cur = this.running.get(key);
    if (cur && cur.fingerprint === fp) {
      cur.lastUsed = Date.now();
      return cur;
    }
    if (cur) await this.stop(key);
    let p = this.starting.get(key);
    if (!p) {
      p = this.start(l).finally(() => this.starting.delete(key));
      this.starting.set(key, p);
    }
    const r = await p;
    this.running.set(key, r);
    this.ensureReaper();
    return r;
  }

  private ensureReaper() {
    if (this.reaper) return;
    this.reaper = setInterval(
      () => {
        const now = Date.now();
        for (const [k, r] of this.running) if (now - r.lastUsed > this.idleMs) void this.stop(k);
      },
      Math.min(this.idleMs, 60_000),
    );
    this.reaper.unref();
  }

  async stop(key: string): Promise<void> {
    const r = this.running.get(key);
    this.running.delete(key);
    if (r) await r.client.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    await Promise.all([...this.running.keys()].map((k) => this.stop(k)));
  }

  /** Keys of running servers (tenant:connector), for tests and the status page. */
  keys(): string[] {
    return [...this.running.keys()];
  }

  instance(l: Launch): ConnectorInstance {
    return {
      listTools: async () => {
        const r = await this.get(l);
        if (!r.tools) {
          const { tools } = await r.client.listTools();
          r.tools = tools.map((t) => ({
            name: t.name,
            description: t.description ?? "",
            inputSchema: t.inputSchema as Record<string, unknown>,
            access: isReadOnly(l.entry, t as never) ? "read" : "write",
          }));
        }
        return r.tools;
      },
      callTool: async (name, args) => {
        const r = await this.get(l);
        const res = await r.client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 });
        const content = ((res.content as { type: string; text?: string }[]) ?? []).map((c) => ({
          type: "text" as const,
          text: c.type === "text" ? (c.text ?? "") : `[${c.type} content]`,
        }));
        return { content, ...(res.isError ? { isError: true } : {}) } satisfies ToolResult;
      },
    };
  }
}
