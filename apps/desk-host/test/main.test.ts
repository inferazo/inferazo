import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, statSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { HostDeskRunner } from "../../web/lib/server/desk-host-client";
import { FakeLauncher } from "./fake-guest.ts";

/**
 * The desk host as it runs on the server: its own process, from the same esbuild bundle the web image ships
 * (package.json "bundle"), the root helper reached over its unix
 * socket (faked here, with the same request rules as infra/desk-host/vmctl.py), the web app's client on the API
 * socket. Firecracker itself is exercised only by infra/desk-host/escape-test.sh on the server.
 */
const ROOT = path.resolve(import.meta.dirname, "../../..");
const SECRET = "s".repeat(64);
const dir = mkdtempSync(path.join(os.tmpdir(), "izdh-main-"));
const vmctlSock = path.join(dir, "vmctl.sock");
const apiSock = path.join(dir, "state", "api", "api.sock");
const viewSock = path.join(dir, "view.sock");
const fake = new FakeLauncher();
const requests: Record<string, unknown>[] = [];
let child: ChildProcess;
let vmctl: net.Server;
let logs = "";

/** vmctl.py's own checks (check_request), so the desk host never sends what the real helper would refuse. */
function vmctlAccepts(r: Record<string, unknown>) {
  if (!["start", "stop", "status", "reset", "check"].includes(String(r.op))) return false;
  if (["start", "stop", "status"].includes(String(r.op))) {
    if (!Number.isInteger(r.slot) || (r.slot as number) < 0 || (r.slot as number) >= 16) return false;
    if (!/^izvm-[a-f0-9]{32}$/.test(String(r.id))) return false;
  }
  if (r.op === "start") {
    if (!Number.isInteger(r.vcpus) || (r.vcpus as number) < 1 || (r.vcpus as number) > 4) return false;
    if (!Number.isInteger(r.memMib) || (r.memMib as number) < 1024 || (r.memMib as number) > 4096) return false;
    if (r.home != null && !/^iz-desk-home-[a-f0-9]{16,64}$/.test(String(r.home))) return false;
    if (r.downloads != null && !/^iz-desk-dl-[a-f0-9]{16,64}$/.test(String(r.downloads))) return false;
  }
  return true;
}

beforeAll(async () => {
  vmctl = net.createServer((c) => {
    let got = "";
    c.on("data", async (d: Buffer) => {
      got += d.toString();
      if (!got.includes("\n")) return;
      const r = JSON.parse(got.slice(0, got.indexOf("\n"))) as Record<string, unknown>;
      requests.push(r);
      if (!vmctlAccepts(r)) return c.end(`${JSON.stringify({ ok: false, error: "refused" })}\n`);
      let out: Record<string, unknown> = { ok: true };
      if (r.op === "start") out = { ok: true, ...(await fake.start(r as never)) };
      if (r.op === "stop") await fake.stop(r.slot as number, r.id as string);
      if (r.op === "status") out = { ok: true, running: await fake.running(r.slot as number, r.id as string) };
      if (r.op === "check") out = { ok: true, indicators: fake.indicators };
      c.end(`${JSON.stringify(out)}\n`);
    });
  });
  await new Promise<void>((r) => vmctl.listen(vmctlSock, r));
  const bundle = path.join(dir, "desk-host.mjs");
  await build({
    entryPoints: [path.join(ROOT, "apps/desk-host/src/main.ts")],
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: bundle,
    logLevel: "silent",
    banner: { js: "import { createRequire } from 'module'; const require = createRequire(import.meta.url);" },
  });
  child = spawn(process.execPath, [bundle], {
    env: {
      PATH: process.env.PATH,
      DESK_HOST_SECRET: SECRET,
      DESK_VIEW_SECRET: "v".repeat(64),
      DESK_HOST_STATE: path.join(dir, "state"),
      DESK_VMCTL_SOCKET: vmctlSock,
      DESK_VIEW_LISTEN: viewSock,
      DESK_EGRESS_CONTROL_SOCKET: path.join(dir, "no-egress.sock"),
      DESK_HOST_SLOTS: "4",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout?.on("data", (d) => (logs += d));
  child.stderr?.on("data", (d) => (logs += d));
  for (let i = 0; i < 100 && !(logs.includes('"msg":"listening"') && existsSync(viewSock)); i++)
    await new Promise((r) => setTimeout(r, 100));
  await new Promise((r) => setTimeout(r, 100));
}, 30_000);

afterAll(async () => {
  child?.kill("SIGTERM");
  await new Promise((r) => setTimeout(r, 300));
  vmctl?.close();
});

describe("the desk host process", () => {
  it("resets the VMs at start and listens only on unix sockets, with the API socket group-only", () => {
    expect(existsSync(apiSock), logs).toBe(true);
    expect(statSync(apiSock).mode & 0o777).toBe(0o660);
    // Same group as its directory (izdesk-api on the server), not the process's primary group.
    expect(statSync(apiSock).gid).toBe(statSync(path.dirname(apiSock)).gid);
    expect(statSync(viewSock).mode & 0o777).toBe(0o666);
    expect(requests[0]).toEqual({ op: "reset" });
    expect(logs).toMatch(/"slots":4/);
  });

  it("drives a VM through the root helper, sending only requests the real helper accepts", async () => {
    const runner = new HostDeskRunner({ socketPath: apiSock, secret: SECRET });
    const { containerId, ip } = await runner.start({ tenantId: "t1", computerId: "pc1", name: "Bot" });
    expect(containerId).toMatch(/^izvm-[a-f0-9]{32}$/);
    expect(ip).toMatch(/^10\.213\.0\.1[0-3]$/);
    const s = await runner.session(containerId);
    expect((await s.call("screenshot", {})).text).toMatch(/^ok: screenshot/);
    const env = fake.guests.get(containerId)?.env ?? {};
    expect(env.DESK_VM).toBe("1");
    expect(env.DESK_PROXY).toBe("http://10.213.0.1:3128");
    await runner.stop(containerId);
    expect(await runner.running(containerId)).toBe(false);
    const sent = requests.filter((r) => r.op !== "reset");
    expect(sent.length).toBeGreaterThan(0);
    for (const r of sent) expect(vmctlAccepts(r), JSON.stringify(r)).toBe(true);
  });

  it("refuses unsigned or wrongly signed callers", async () => {
    const bad = new HostDeskRunner({ socketPath: apiSock, secret: "x".repeat(64) });
    await expect(bad.start({ tenantId: "t1", computerId: "pc9", name: "x" })).rejects.toThrow();
    const raw = await new Promise<string>((resolve) => {
      const c = net.createConnection(apiSock, () =>
        c.write("POST /v1/desks HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\nConnection: close\r\n\r\n{}"),
      );
      let got = "";
      c.on("data", (d) => (got += d));
      c.on("end", () => resolve(got));
    });
    expect(raw.split("\r\n")[0]).toMatch(/ 401 /);
  });
});

describe("the root helper's request rules (vmctl.py --selftest)", () => {
  it("passes", () => {
    let py = "";
    try {
      py = execFileSync("python3", ["-I", path.join(ROOT, "infra/desk-host/vmctl.py"), "--selftest"]).toString();
    } catch (e) {
      throw new Error(`vmctl selftest failed: ${(e as Error).message}`);
    }
    expect(py).toMatch(/selftest ok/);
  });
});
