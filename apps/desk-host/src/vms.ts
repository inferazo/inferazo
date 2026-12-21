import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, rm, stat, truncate, unlink, writeFile } from "node:fs/promises";
import type net from "node:net";
import path from "node:path";
import type { Duplex } from "node:stream";
import { deskEnv } from "@inferazo/desk/desk-env";
import {
  encodeFrame,
  execAllowed,
  FRAME,
  FROM_GUEST,
  FrameReader,
  type GuestOp,
  openGuest,
  ProtocolViolation,
  readJsonLine,
  runFramed,
} from "@inferazo/desk/guest-protocol";
import { DESK_ID, slotAddress } from "@inferazo/desk/host-protocol";
import { DeskctlSession } from "@inferazo/gateway/deskctl";
import { type Alerts, unexpectedProcesses } from "./alerts.ts";

/**
 * Desktops as Firecracker microVMs (docs/security/desk-isolation.md). One VM per desktop session, in a fixed slot
 * (its tap device izd<slot>, its address 10.213.0.<10+slot>, its own uid 900000+<slot> for the VMM), started and
 * stopped by the root helper (infra/desk-host/vmctl.py) behind a unix socket: this process has no root, no Docker
 * and no network access of its own. It holds only:
 *   - the desktops' disk images it makes (homes/<volume>.ext4 kept per bot computer, dl/<volume>.ext4 per session;
 *     the file's size is the quota), made with mkfs.ext4 as this user;
 *   - one vsock channel per VM (guest-protocol.ts) for the bot's steps, files, the screen and the terminal.
 */

export const HOME_VOLUME = /^iz-desk-home-[a-f0-9]{16,64}$/;
export const DL_VOLUME = /^iz-desk-dl-[a-f0-9]{16,64}$/;
const TENANT = /^[A-Za-z0-9_-]{1,128}$/;

/** What the web app sends to start a desktop (its DeskSpec, minus what the desk host decides itself). */
export interface StartSpec {
  tenantId: string;
  computerId: string;
  name?: string;
  homeUrl?: string;
  allow?: string[];
  deny?: string[];
  record?: boolean;
  maxSeconds?: number;
  downloads?: { volume: string; maxFileBytes: number; types: string[]; quotaBytes: number };
  home?: { volume: string; profile: boolean };
  maintenance?: boolean;
}

export interface LaunchRequest {
  slot: number;
  id: string;
  vcpus: number;
  memMib: number;
  home: string | null;
  downloads: string | null;
}

/** The root helper's operations (vmctl.py); a fake in tests. */
export interface Launcher {
  /** Boot the VM; resolves with the host path of its vsock unix socket. */
  start(r: LaunchRequest): Promise<{ vsock: string }>;
  stop(slot: number, id: string): Promise<void>;
  running(slot: number, id: string): Promise<boolean>;
  /** Host-side escape indicators (processes or files of a VM's uid outside its jail, a VMM outside its chroot). */
  check(): Promise<string[]>;
}

/** Makes the ext4 image files (mkfs.ext4 as this user; a fake in tests). */
export type MakeFs = (file: string, label: string) => Promise<void>;

export interface VmOptions {
  stateDir: string;
  launcher: Launcher;
  mkfs: MakeFs;
  alerts: Alerts;
  slots?: number;
  perTenant?: number;
  vcpus?: number;
  memMib?: number;
  bridgeIp?: string;
  /** The proxy the browser uses (the egress proxy on the desk bridge). */
  proxyPort?: number;
  bootTimeoutMs?: number;
}

export interface Desk {
  id: string;
  slot: number;
  tenantId: string;
  computerId: string;
  vsock: string;
  home: string | null;
  downloads: string | null;
  startedAt: number;
  session?: DeskctlSession;
}

export class HttpishError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const clampInt = (v: unknown, lo: number, hi: number, dflt: number) => {
  const n = Math.floor(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : dflt;
};
const strs = (v: unknown, max: number) =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && x.length < 2048).slice(0, max) : [];

/** Check and clean a start request (everything in it came from the web app, but nothing is taken on trust). */
export function cleanSpec(b: unknown): StartSpec {
  const s = (b && typeof b === "object" ? b : {}) as Record<string, any>;
  if (!TENANT.test(String(s.tenantId ?? ""))) throw new HttpishError(400, "bad tenant");
  if (!TENANT.test(String(s.computerId ?? ""))) throw new HttpishError(400, "bad computer");
  const homeUrl =
    typeof s.homeUrl === "string" && /^(https?:\/\/|about:blank$)/.test(s.homeUrl) ? s.homeUrl : undefined;
  const out: StartSpec = {
    tenantId: s.tenantId,
    computerId: s.computerId,
    name: typeof s.name === "string" ? s.name.slice(0, 80) : undefined,
    homeUrl: homeUrl?.slice(0, 2048),
    allow: s.allow ? strs(s.allow, 1000) : undefined,
    deny: strs(s.deny, 1000),
    record: s.record === true,
    maxSeconds: clampInt(s.maxSeconds, 30, 6 * 3600, 900),
    maintenance: s.maintenance === true,
  };
  if (s.home) {
    if (!HOME_VOLUME.test(String(s.home.volume))) throw new HttpishError(400, "bad home volume");
    out.home = { volume: s.home.volume, profile: s.home.profile === true };
  }
  if (s.downloads) {
    if (!DL_VOLUME.test(String(s.downloads.volume))) throw new HttpishError(400, "bad downloads volume");
    out.downloads = {
      volume: s.downloads.volume,
      maxFileBytes: clampInt(s.downloads.maxFileBytes, 0, 2 * 1024 ** 3, 0),
      types: strs(s.downloads.types, 50),
      quotaBytes: clampInt(s.downloads.quotaBytes, 64 * 1024 ** 2, 4 * 1024 ** 3, 256 * 1024 ** 2),
    };
  }
  return out;
}

export class VmManager {
  readonly desks = new Map<string, Desk>();
  private readonly slots: number;
  private readonly perTenant: number;
  private readonly vcpus: number;
  private readonly memMib: number;
  private readonly bridgeIp: string;
  private readonly proxyPort: number;
  private busy = new Set<number>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly o: VmOptions) {
    this.slots = Math.min(16, Math.max(1, o.slots ?? 8));
    this.perTenant = o.perTenant ?? 4; // MAX_PLAN_DESKTOPS (packages/core/src/plans.ts); see main.ts
    this.vcpus = Math.min(4, Math.max(1, o.vcpus ?? 2));
    this.memMib = Math.min(4096, Math.max(1024, o.memMib ?? 2560));
    this.bridgeIp = o.bridgeIp ?? "10.213.0.1";
    this.proxyPort = o.proxyPort ?? 3128;
  }

  private file(kind: "homes" | "dl", volume: string) {
    return path.join(this.o.stateDir, kind, `${volume}.ext4`);
  }

  get(id: string): Desk {
    const d = DESK_ID.test(id) ? this.desks.get(id) : undefined;
    if (!d) throw new HttpishError(404, "no such desktop");
    return d;
  }

  /** A bot computer's home image (sparse; its size is the quota). Made once, kept between sessions. */
  async ensureHome(volume: string, quotaBytes: number) {
    if (!HOME_VOLUME.test(volume)) throw new HttpishError(400, "bad home volume");
    const f = this.file("homes", volume);
    if (existsSync(f)) return;
    await mkdir(path.dirname(f), { recursive: true, mode: 0o750 });
    const bytes = Math.min(Math.max(Number(quotaBytes) || 0, 128 * 1024 ** 2), 8 * 1024 ** 3);
    await writeFile(f, "", { mode: 0o640 });
    await truncate(f, bytes);
    await this.o.mkfs(f, "home");
  }

  async removeHome(volume: string) {
    if (!HOME_VOLUME.test(volume)) return;
    if ([...this.desks.values()].some((d) => d.home === volume))
      throw new HttpishError(409, "that computer's desktop is running");
    await unlink(this.file("homes", volume)).catch(() => {});
  }

  async start(spec: StartSpec): Promise<{ containerId: string; ip: string }> {
    // The same computer again (a new task replaces its desktop), as the container runner does by name.
    for (const d of this.desks.values())
      if (d.tenantId === spec.tenantId && d.computerId === spec.computerId) await this.stop(d.id);
    const mine = [...this.desks.values()].filter((d) => d.tenantId === spec.tenantId).length;
    if (this.perTenant > 0 && mine >= this.perTenant)
      throw new HttpishError(409, `at most ${this.perTenant} desktops per workspace at once`);
    let slot = -1;
    for (let i = 0; i < this.slots; i++)
      if (!this.busy.has(i)) {
        slot = i;
        break;
      }
    if (slot < 0) throw new HttpishError(409, "every desktop slot on the desk host is busy");
    this.busy.add(slot);
    const id = `izvm-${randomBytes(16).toString("hex")}`;
    let launched = false;
    try {
      if (spec.home && !existsSync(this.file("homes", spec.home.volume)))
        throw new HttpishError(409, "the computer's home does not exist");
      if (spec.downloads) {
        const f = this.file("dl", spec.downloads.volume);
        await mkdir(path.dirname(f), { recursive: true, mode: 0o750 });
        await rm(f, { force: true });
        await writeFile(f, "", { mode: 0o640 });
        await truncate(f, spec.downloads.quotaBytes + 32 * 1024 ** 2);
        await this.o.mkfs(f, "downloads");
      }
      const { vsock } = await this.o.launcher.start({
        slot,
        id,
        vcpus: this.vcpus,
        memMib: this.memMib,
        home: spec.home?.volume ?? null,
        downloads: spec.downloads?.volume ?? null,
      });
      launched = true;
      const d: Desk = {
        id,
        slot,
        tenantId: spec.tenantId,
        computerId: spec.computerId,
        vsock,
        home: spec.home?.volume ?? null,
        downloads: spec.downloads?.volume ?? null,
        startedAt: Date.now(),
      };
      this.desks.set(id, d);
      const env = {
        ...deskEnv(spec, `http://${this.bridgeIp}:${this.proxyPort}`),
        DESK_VM: "1",
      };
      const s = await this.guestWhenUp(d, { op: "config", env });
      const ok = await readJsonLine<{ ok?: boolean }>(s, this.o.bootTimeoutMs ?? 90_000).finally(() => s.destroy());
      if (ok.ok !== true) throw new HttpishError(500, "the desktop did not start");
      return { containerId: id, ip: slotAddress(slot, this.bridgeIp.split(".").slice(0, 3).join(".")) };
    } catch (e) {
      if (e instanceof ProtocolViolation)
        this.o.alerts.raise("protocol", e.message, { deskId: id, tenantId: spec.tenantId });
      this.desks.delete(id);
      if (launched) await this.o.launcher.stop(slot, id).catch(() => {});
      if (spec.downloads) await rm(this.file("dl", spec.downloads.volume), { force: true });
      this.busy.delete(slot);
      throw e;
    }
  }

  /** The guest agent comes up a moment after the VM: retry the vsock connect until it answers. */
  private async guestWhenUp(d: Desk, op: GuestOp): Promise<net.Socket> {
    const until = Date.now() + (this.o.bootTimeoutMs ?? 90_000);
    let last: unknown;
    while (Date.now() < until) {
      try {
        return await openGuest(d.vsock, op, 5000);
      } catch (e) {
        last = e;
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    throw last instanceof Error ? last : new Error("the desktop did not come up");
  }

  async stop(id: string) {
    const d = this.desks.get(id);
    if (!d) return;
    this.desks.delete(id);
    await d.session?.close().catch(() => {});
    await this.o.launcher.stop(d.slot, d.id).catch(() => {});
    if (d.downloads) await rm(this.file("dl", d.downloads), { force: true });
    this.busy.delete(d.slot);
  }

  async running(id: string): Promise<boolean> {
    const d = DESK_ID.test(id) ? this.desks.get(id) : undefined;
    return !!d && (await this.o.launcher.running(d.slot, d.id).catch(() => false));
  }

  /** A raw stream to the guest (vnc, mcp), with protocol errors raised as alerts. */
  async open(id: string, op: GuestOp): Promise<net.Socket> {
    const d = this.get(id);
    return openGuest(d.vsock, op);
  }

  /** The bot's steps: deskctl's MCP server in the guest, one session per desktop. */
  session(id: string): DeskctlSession {
    const d = this.get(id);
    d.session ??= new DeskctlSession(() => openGuest(d.vsock, { op: "mcp" }) as Promise<Duplex>);
    return d.session;
  }

  /** One allowed command in the guest (deskctl's file/home commands, desk-run), output streamed, exit code. */
  async exec(
    id: string,
    argv: string[],
    o: { stdin?: AsyncIterable<Buffer> | Buffer; onChunk: (c: Buffer) => void | Promise<void>; timeoutMs: number },
  ): Promise<number> {
    if (!execAllowed(argv)) throw new HttpishError(400, "that command is not allowed in a desktop");
    const d = this.get(id);
    const s = await openGuest(d.vsock, { op: "exec", argv });
    try {
      return await runFramed(s, o);
    } catch (e) {
      if (e instanceof ProtocolViolation)
        this.o.alerts.raise("protocol", `${argv[0]} ${argv[1] ?? ""}: ${e.message}`, {
          deskId: id,
          tenantId: d.tenantId,
        });
      throw e;
    }
  }

  /** Collect a command's output (small answers: status, sizes, paths). */
  async execCollect(id: string, argv: string[], maxBytes: number, timeoutMs: number, stdin?: Buffer) {
    const parts: Buffer[] = [];
    let n = 0;
    const code = await this.exec(id, argv, {
      stdin,
      timeoutMs,
      onChunk: (c) => {
        n += c.length;
        if (n > maxBytes) throw new HttpishError(502, "the desktop answered too much");
        parts.push(c);
      },
    });
    return { code, out: Buffer.concat(parts) };
  }

  /** The terminal: `desk-run --shell` on a pty in the guest, as a plain byte stream plus resize. */
  async shell(id: string, cols: number, rows: number) {
    const d = this.get(id);
    const s = await openGuest(d.vsock, { op: "shell", cols, rows });
    const { PassThrough, Duplex: D } = await import("node:stream");
    const out = new PassThrough();
    const reader = new FrameReader(FROM_GUEST);
    s.on("data", (c: Buffer) => {
      try {
        for (const f of reader.push(c)) {
          if (f.type === FRAME.OUTPUT) out.write(Buffer.from(f.payload));
          else if (f.type === FRAME.EXIT) out.end();
        }
      } catch (e) {
        this.o.alerts.raise("protocol", `shell: ${(e as Error).message}`, { deskId: id, tenantId: d.tenantId });
        s.destroy();
        out.destroy();
      }
    });
    s.on("close", () => out.end());
    const stream = new D({
      read() {},
      write(chunk: Buffer, _enc, cb) {
        s.write(encodeFrame(FRAME.STDIN, chunk), cb);
      },
      destroy(err, cb) {
        s.destroy();
        cb(err);
      },
    });
    out.on("data", (c: Buffer) => stream.push(c));
    out.on("end", () => stream.push(null));
    return {
      stream,
      resize: async (c: number, r: number) => {
        s.write(encodeFrame(FRAME.RESIZE, Buffer.from(JSON.stringify({ cols: c, rows: r }))));
      },
    };
  }

  /** Watch every running desktop: a VM gone while in use, unexpected root processes, host escape indicators. */
  async sweep() {
    for (const d of [...this.desks.values()]) {
      const up = await this.o.launcher.running(d.slot, d.id).catch(() => false);
      if (!up) {
        this.desks.delete(d.id);
        this.busy.delete(d.slot);
        if (d.downloads) await rm(this.file("dl", d.downloads), { force: true });
        this.o.alerts.vmExit(`${d.tenantId}:${d.computerId}`, `the VM in slot ${d.slot} ended while in use`, {
          deskId: d.id,
          tenantId: d.tenantId,
        });
        continue;
      }
      try {
        const s = await openGuest(d.vsock, { op: "ps" }, 5000);
        const r = await readJsonLine<{
          procs?: { pid: number; ppid?: number; uid: number; comm: string }[];
          agent?: number;
        }>(s, 5000).finally(() => s.destroy());
        const odd = unexpectedProcesses(Array.isArray(r.procs) ? r.procs : [], r.agent);
        if (odd.length)
          this.o.alerts.raise("process", `unexpected processes: ${odd.slice(0, 10).join(", ")}`, {
            deskId: d.id,
            tenantId: d.tenantId,
          });
      } catch (e) {
        if (e instanceof ProtocolViolation)
          this.o.alerts.raise("protocol", `ps: ${e.message}`, { deskId: d.id, tenantId: d.tenantId });
      }
    }
    for (const i of await this.o.launcher
      .check()
      .catch((e) => [`the root helper's check failed: ${(e as Error).message}`]))
      this.o.alerts.raise("escape", i);
  }

  watch(everyMs = 60_000) {
    this.timer = setInterval(() => void this.sweep().catch(() => {}), everyMs);
    this.timer.unref();
  }

  async close() {
    clearInterval(this.timer);
    for (const id of [...this.desks.keys()]) await this.stop(id);
  }

  status() {
    return {
      slots: this.slots,
      running: this.desks.size,
      vcpus: this.vcpus,
      memMib: this.memMib,
    };
  }

  /** Size in bytes of a desktop's downloads image file (for the tests). */
  async imageBytes(kind: "homes" | "dl", volume: string) {
    return (await stat(this.file(kind, volume))).size;
  }
}
