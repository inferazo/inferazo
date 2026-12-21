import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { Alerts } from "../../apps/desk-host/src/alerts.ts";
import { createDeskHostApi } from "../../apps/desk-host/src/api.ts";
import { VmManager } from "../../apps/desk-host/src/vms.ts";
import { FakeLauncher } from "../../apps/desk-host/test/fake-guest.ts";
import { runMigrations } from "../../packages/db/src/migrate";
import { T } from "./env";
import { type Client, newTenant } from "./helpers";

/**
 * Bot computers on the hosted service (docs/security/desk-isolation.md), over HTTP, with two more saas servers on a
 * database of their own:
 *  - "bare": no desk host, no gVisor, no fake runner: a start is refused (503 desks_not_isolated), never a container.
 *  - "vm": DESK_HOST_SOCKET points at a desk host (the real API and VM manager; the VMs are fakes that speak the real
 *    vsock protocol): a computer starts as a microVM, its steps go through the signed socket, and the Status page
 *    reports the isolation and the desk host's alerts.
 */
const saas = inject("saas") as Record<string, string>;
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const DB = "iz_deskhost";
const bareP = Number(process.env.IT_DESKHOST_BARE_PORT ?? 3121);
const vmP = Number(process.env.IT_DESKHOST_VM_PORT ?? 3122);
const SECRET = "it-desk-host-secret-0123456789abcdef0123456789";
const tmp = mkdtempSync(path.join(os.tmpdir(), "it-deskhost-"));
const sock = path.join(tmp, "api.sock");
const launcher = new FakeLauncher();
const alerts = new Alerts();
const vms = new VmManager({ stateDir: tmp, launcher, alerts, mkfs: async () => {}, bootTimeoutMs: 5000 });
const api = createDeskHostApi({ secret: SECRET, vms, alerts });
const procs: ChildProcess[] = [];

function serverEnv(port: number, extra: Record<string, string>) {
  const { COMPUTERS_RUNNER: _r, ...base } = saas;
  return {
    ...base,
    ...extra,
    APP_URL: `http://127.0.0.1:${port}`,
    DATABASE_URL: T.appUrl(DB),
    STORAGE_DIR: path.join(tmp, `files-${port}`),
    MAIL_OUTBOX_DIR: path.join(tmp, `outbox-${port}`),
    BACKUP_DIR: path.join(tmp, `backups-${port}`),
    QDRANT_COLLECTION: `it_deskhost_${port}_${Date.now()}`,
    DOCKER_HOST: `unix://${path.join(tmp, "no-docker.sock")}`,
    SPEND_ALERT_LOOP: "0",
    BILLING_LOOP: "0",
    CODE_WORKSPACE: "0",
    CODE_WORKSPACE_IN_SAAS: "0",
    CREATE_IN_SAAS: "0",
  };
}

/** `next start` in its own process group, so stopping it stops the server itself, not only pnpm. */
function start(port: number, env: Record<string, string>): ChildProcess {
  const p = spawn(
    "pnpm",
    ["--filter", "@inferazo/web", "exec", "next", "start", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: root,
      env: { ...process.env, ...env, NODE_ENV: "production", NEXT_TELEMETRY_DISABLED: "1" },
      stdio: "ignore",
      detached: true,
    },
  );
  procs.push(p);
  return p;
}

async function stop(p: ChildProcess) {
  try {
    if (p.pid) process.kill(-p.pid, "SIGTERM");
  } catch {}
  await new Promise((r) => setTimeout(r, 500));
}

async function up(port: number) {
  for (let i = 0; i < 180; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`server :${port} did not start`);
}

// One extra server at a time (each is a full Next.js server; the suite's other files are timing-sensitive).
beforeAll(async () => {
  const c = new pg.Client({ connectionString: T.ownerUrl });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${DB} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${DB}`);
  await c.end();
  await runMigrations({ ownerUrl: T.ownerUrlFor(DB), appUser: "inferazo_app", appPassword: "inferazo_app" });
  await new Promise<void>((r) => api.listen(sock, r));
}, 120_000);

afterAll(async () => {
  for (const p of procs) await stop(p);
  await vms.close();
  api.close();
});

describe("hosted service without a desk host", () => {
  let server: ChildProcess;
  beforeAll(async () => {
    server = start(bareP, serverEnv(bareP, {}));
    await up(bareP);
  }, 120_000);
  afterAll(() => stop(server));

  it("refuses to start a computer rather than run it as a plain container", async () => {
    const base = `http://127.0.0.1:${bareP}`;
    const { c: A } = await newTenant(base, path.join(tmp, `outbox-${bareP}`), "ann@bare.example", "Bare");
    const pc = await A.json("POST", "/api/computers", { name: "desk-1" }, 201);
    const r = await A.req("POST", `/api/computers/${pc.id}/start`);
    expect(r.status).toBe(503);
    const body = await r.json();
    expect(body.code).toBe("desks_not_isolated");
    expect(body.error).toMatch(/desk host/);
    const st = await A.json("GET", "/api/status");
    expect(st.deskHost).toMatchObject({ isolation: "runc", refused: expect.stringMatching(/desk host/) });
  });
});

describe("hosted service with the desk host", () => {
  const base = `http://127.0.0.1:${vmP}`;
  const outbox = path.join(tmp, `outbox-${vmP}`);
  let A: Client;
  let B: Client;
  let pcA = "";

  let server: ChildProcess;
  beforeAll(async () => {
    server = start(
      vmP,
      serverEnv(vmP, { DESK_HOST_SOCKET: sock, DESK_HOST_SECRET: SECRET, DESK_ALERT_ADMINS: "ops@deskhost.example" }),
    );
    await up(vmP);
    ({ c: A } = await newTenant(base, outbox, "ops@deskhost.example", "Ops"));
    ({ c: B } = await newTenant(base, outbox, "bob@deskhost.example", "Other"));
  }, 120_000);
  afterAll(() => stop(server));

  it("starts a computer as a microVM and drives it through the signed socket", async () => {
    pcA = (await A.json("POST", "/api/computers", { name: "desk-1" }, 201)).id;
    const started = await A.json("POST", `/api/computers/${pcA}/start`);
    expect(started.status).toBe("running");
    expect(launcher.started).toHaveLength(1);
    expect(launcher.started[0]).toMatchObject({ vcpus: 2, memMib: 2560 });
    const obs = await A.json("POST", `/api/computers/${pcA}/observe`);
    expect(obs.text).toBeTruthy();
    const view = await A.json("POST", `/api/computers/${pcA}/view`, { interactive: false });
    expect(view.url).toMatch(/^\/desk\//);
  });

  it("another workspace cannot see or drive it", async () => {
    expect((await B.req("POST", `/api/computers/${pcA}/observe`)).status).toBe(404);
    expect((await B.req("POST", `/api/computers/${pcA}/stop`)).status).toBe(404);
  });

  it("the Status page shows the isolation, and alerts to the operator only", async () => {
    alerts.raise("escape", "test indicator", { tenantId: "someone-else", deskId: "x" });
    const a = await A.json("GET", "/api/status");
    expect(a.deskHost).toMatchObject({ isolation: "vm", refused: null, up: true, running: 1 });
    expect(a.deskHost.alerts.some((x: any) => x.kind === "escape")).toBe(true);
    const b = await B.json("GET", "/api/status");
    expect((b.deskHost?.alerts ?? []).some((x: any) => x.kind === "escape")).toBe(false);
  });

  it("stopping stops the VM", async () => {
    await A.json("POST", `/api/computers/${pcA}/stop`);
    expect(launcher.guests.size).toBe(0);
  });
});
