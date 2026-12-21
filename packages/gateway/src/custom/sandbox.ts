import { createHash } from "node:crypto";
import type { Duplex } from "node:stream";
import { attachRun, call, proxySocket } from "@inferazo/docker-proxy/client";
import { ReadBuffer, serializeMessage } from "@modelcontextprotocol/sdk/shared/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";

/**
 * A hand-added stdio MCP server runs in its own container, created through the Docker socket proxy (never the
 * real socket): role "mcp-server", uid 65534, read-only root, every capability dropped, no-new-privileges,
 * tmpfs /tmp and /home only, no host mounts at all, 512 MB, half a CPU, 128 processes, network "none" unless
 * the admin picked a network the proxy allows. The default image (MCP_SANDBOX_IMAGE) carries node and python
 * with npx/uvx; an admin may name another image, which the proxy refuses unless the operator allow-listed it.
 * Secrets go in as environment variables of the container only.
 */
export interface SandboxOptions {
  tenantId: string;
  connectorId: string;
  image?: string;
  command: string[];
  network: string;
  env: Record<string, string>;
  socketPath?: string;
  defaultImage?: string;
}

const ENV_NAME = /^[A-Z][A-Z0-9_]{0,63}$/;

export function sandboxCreateBody(o: SandboxOptions): Record<string, unknown> {
  for (const k of Object.keys(o.env)) if (!ENV_NAME.test(k)) throw new Error(`Bad variable name ${k}`);
  const image = o.image ?? o.defaultImage ?? process.env.MCP_SANDBOX_IMAGE ?? "inferazo/mcp-sandbox:latest";
  const mem = 512 * 1024 * 1024;
  return {
    Image: image,
    Cmd: o.command,
    User: "65534:65534",
    Env: [...Object.entries(o.env).map(([k, v]) => `${k}=${v}`), "HOME=/home/mcp", "NPM_CONFIG_CACHE=/tmp/npm"],
    WorkingDir: "/home/mcp",
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
    Labels: {
      "inferazo.role": "mcp-server",
      "inferazo.tenant": o.tenantId,
      "inferazo.connector": o.connectorId,
    },
    HostConfig: {
      AutoRemove: true,
      ReadonlyRootfs: true,
      CapDrop: ["ALL"],
      SecurityOpt: ["no-new-privileges"],
      NetworkMode: o.network,
      Memory: mem,
      MemorySwap: mem,
      NanoCpus: 500_000_000,
      PidsLimit: 128,
      Mounts: [
        { Type: "tmpfs", Target: "/tmp", TmpfsOptions: { SizeBytes: 256 * 1024 * 1024 } },
        { Type: "tmpfs", Target: "/home/mcp", TmpfsOptions: { SizeBytes: 64 * 1024 * 1024 } },
      ],
    },
  };
}

/** An MCP transport over a byte stream (newline-delimited JSON-RPC, as stdio servers speak). */
export class StreamTransport implements Transport {
  onclose?: () => void;
  onerror?: (e: Error) => void;
  onmessage?: (m: JSONRPCMessage) => void;
  private buf = new ReadBuffer();
  private stream?: Duplex;
  constructor(
    private readonly open: () => Promise<Duplex>,
    private readonly onClosed?: () => Promise<void>,
  ) {}
  async start() {
    this.stream = await this.open();
    this.stream.on("data", (c: Buffer) => {
      this.buf.append(c);
      for (;;) {
        let m: JSONRPCMessage | null;
        try {
          m = this.buf.readMessage();
        } catch (e) {
          this.onerror?.(e as Error);
          continue;
        }
        if (!m) break;
        this.onmessage?.(m);
      }
    });
    this.stream.on("error", (e) => this.onerror?.(e));
    this.stream.on("end", () => this.onclose?.());
  }
  async send(m: JSONRPCMessage) {
    const s = this.stream;
    if (!s) throw new Error("Not connected");
    await new Promise<void>((res, rej) => s.write(serializeMessage(m), (e) => (e ? rej(e) : res())));
  }
  async close() {
    this.stream?.end();
    this.stream?.destroy();
    await this.onClosed?.().catch(() => {});
    this.onclose?.();
  }
}

export function sandboxTransport(o: SandboxOptions): Transport {
  const socketPath = o.socketPath ?? proxySocket();
  const body = sandboxCreateBody(o);
  const short = createHash("sha256").update(`${o.tenantId}:${o.connectorId}`).digest("hex").slice(0, 12);
  let id = "";
  return new StreamTransport(
    async () => {
      const r = await attachRun(socketPath, body, `iz-mcp-${short}-${Date.now().toString(36)}`);
      id = r.id;
      return r.stream;
    },
    async () => {
      if (id) await call(socketPath, "POST", `/containers/${id}/kill`, {}).catch(() => {});
    },
  );
}
