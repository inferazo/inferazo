import { mkdtempSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Alerts } from "../../desk-host/src/alerts.ts";
import { createDeskHostApi } from "../../desk-host/src/api.ts";
import { VmManager } from "../../desk-host/src/vms.ts";
import { FakeLauncher } from "../../desk-host/test/fake-guest.ts";
import { DockerDeskRunner, deskContainerSpec } from "../lib/server/desk";
import { HostDeskRunner } from "../lib/server/desk-host-client";
import { deskAlertScope, deskSafety } from "../lib/server/desk-safety";

describe("saas never starts a desktop in a plain runc container without the override", () => {
  const saas = { INFERAZO_MODE: "saas", COMPUTERS_IN_SAAS: "1" };
  it("refuses plain containers when trial computers or cloud desktops are on", () => {
    expect(deskSafety(saas)).toMatchObject({ isolation: "runc", refused: expect.stringMatching(/desk host/) });
    expect(deskSafety({ INFERAZO_MODE: "saas", COMPUTERS_IN_SAAS: "0" }).refused).toBeTruthy(); // cloud desks default on
    expect(deskSafety({ INFERAZO_MODE: "saas", COMPUTERS_IN_SAAS: "0", CLOUD_DESKS: "0" }).refused).toBeNull();
  });
  it("allows microVMs, gVisor and (onprem) containers; the override is allowed but flagged", () => {
    expect(deskSafety({ ...saas, DESK_HOST_SOCKET: "/run/x.sock" })).toMatchObject({ isolation: "vm", refused: null });
    expect(deskSafety({ ...saas, DESK_RUNTIME: "runsc" })).toMatchObject({ isolation: "gvisor", refused: null });
    expect(deskSafety({ INFERAZO_MODE: "onprem" })).toMatchObject({ isolation: "runc", refused: null });
    expect(deskSafety({ ...saas, DESKS_UNSAFE_RUNC: "1" })).toEqual({
      isolation: "runc",
      refused: null,
      unsafeOverride: true,
    });
  });
  it("the Docker runner refuses before touching Docker, and logs loudly under the override", async () => {
    const before = { ...process.env };
    Object.assign(process.env, saas);
    delete process.env.DESK_HOST_SOCKET;
    delete process.env.DESK_RUNTIME;
    delete process.env.DESKS_UNSAFE_RUNC;
    try {
      const r = new DockerDeskRunner("/nonexistent/docker.sock");
      await expect(r.start({ tenantId: "t", computerId: "c", name: "x" })).rejects.toThrow(/desk host/);
      process.env.DESKS_UNSAFE_RUNC = "1";
      const err = vi.spyOn(console, "error").mockImplementation(() => {});
      await expect(r.start({ tenantId: "t", computerId: "c", name: "x" })).rejects.toThrow(); // no Docker here
      expect(err.mock.calls.some((c) => String(c[0]).includes('"level":"critical"'))).toBe(true);
      err.mockRestore();
    } finally {
      process.env = before;
    }
  });
  it("a gVisor desk names runsc, and the socket proxy can require it", () => {
    const pol = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/desk:test",
      DOCKER_PROXY_DESK_IMAGES: "inferazo/desk:test",
      DOCKER_PROXY_DESK_RUNTIME: "runsc",
    });
    const spec = { tenantId: "t", computerId: "c", name: "x" };
    const plain = deskContainerSpec(spec, { DESK_IMAGE: "inferazo/desk:test" });
    expect(() => checkCreate(plain, { ...pol, networks: ["none"] })).toThrow(/runsc/);
    const gv = deskContainerSpec(spec, { DESK_IMAGE: "inferazo/desk:test", DESK_RUNTIME: "runsc" });
    expect(gv.HostConfig).toMatchObject({ Runtime: "runsc" });
    expect(() => checkCreate(gv, { ...pol, networks: ["none"] })).not.toThrow();
  });
  it("the socket proxy refuses desks altogether when the desk role is off (the hosted service with microVMs)", () => {
    const pol = policyFromEnv({
      DOCKER_PROXY_IMAGES: "inferazo/desk:test",
      DOCKER_PROXY_DESK_IMAGES: "inferazo/desk:test",
      DOCKER_PROXY_ROLES: "bot-sandbox",
    });
    const c = deskContainerSpec({ tenantId: "t", computerId: "c", name: "x" }, { DESK_IMAGE: "inferazo/desk:test" });
    expect(() => checkCreate(c, { ...pol, networks: ["none"] })).toThrow();
  });
});

describe("who sees the desk host's alerts", () => {
  it("owners/admins on their own server; on the hosted service operators see all, admins their own", () => {
    expect(deskAlertScope({ tenantId: "a", role: "member" }, {})).toBeNull();
    expect(deskAlertScope({ tenantId: "a", role: "admin" }, { INFERAZO_MODE: "onprem" })).toBe("all");
    const env = { INFERAZO_MODE: "saas", DESK_ALERT_ADMINS: "ops@example.com" };
    expect(deskAlertScope({ tenantId: "a", role: "owner", email: "Ops@example.com" }, env)).toBe("all");
    expect(deskAlertScope({ tenantId: "a", role: "owner", email: "x@example.com" }, env)).toBe("tenant");
  });
});

describe("the web app drives microVM desktops through the desk host", () => {
  const SECRET = "k".repeat(48);
  const dir = mkdtempSync(path.join(os.tmpdir(), "izweb-dh-"));
  const sock = path.join(dir, "api.sock");
  const launcher = new FakeLauncher();
  const alerts = new Alerts();
  const vms = new VmManager({ stateDir: dir, launcher, alerts, mkfs: async () => {}, bootTimeoutMs: 5000 });
  const api = createDeskHostApi({ secret: SECRET, vms, alerts });
  const runner = new HostDeskRunner({ socketPath: sock, secret: SECRET });
  beforeAll(() => new Promise<void>((r) => api.listen(sock, r)));
  afterAll(async () => {
    await vms.close();
    api.close();
  });

  it("start, steps, files, home, terminal and stop, all over the signed socket", async () => {
    const home = `iz-desk-home-${"c".repeat(32)}`;
    await runner.ensureHome("t1", home, 512 * 1024 ** 2);
    const { containerId, ip } = await runner.start({
      tenantId: "t1",
      computerId: "pc1",
      name: "Bot",
      homeUrl: "https://example.com/",
      home: { volume: home, profile: false },
    });
    expect(containerId).toMatch(/^izvm-/);
    expect(ip).toBe("10.213.0.10");
    expect(await runner.running(containerId)).toBe(true);
    const s = await runner.session(containerId);
    expect((await s.call("screenshot", {})).text).toMatch(/^ok: screenshot/);
    await expect(s.call("fail", {})).rejects.toThrow("nope");
    expect(await runner.putUpload(containerId, "a.txt", Buffer.from("hi"))).toBe("/tmp/uploads/a.txt");
    const got: Buffer[] = [];
    expect(await runner.readDownload(containerId, "a.pdf", async (c) => void got.push(c))).toBe(3);
    expect(Buffer.concat(got).toString()).toBe("PDF");
    expect(await runner.homeSize(containerId)).toBe(4096);
    expect((await runner.status(containerId, 0)).next).toBe(1);
    expect((await runner.recording(containerId))?.length).toBe(2000);
    const out: Buffer[] = [];
    expect(
      await runner.runCommand(containerId, { cmd: "ls", cwd: "/home/desk", timeoutS: 5 }, (c) => out.push(c)),
    ).toEqual({
      exitCode: 0,
      timedOut: false,
    });
    expect(Buffer.concat(out).toString()).toBe("ran: ls\n");
    async function* snap() {
      yield Buffer.from("restored-");
      yield Buffer.from("home");
    }
    await runner.homeRestore(containerId, snap());
    expect(launcher.guests.get(containerId)?.home.toString()).toBe("restored-home");
    await runner.stop(containerId);
    expect(await runner.running(containerId)).toBe(false);
  });

  it("a wrong secret gets nothing", async () => {
    const bad = new HostDeskRunner({ socketPath: sock, secret: "z".repeat(48) });
    await expect(bad.start({ tenantId: "t1", computerId: "pc2", name: "x" })).rejects.toThrow(/bad signature/);
    expect(await bad.running(`izvm-${"0".repeat(32)}`)).toBe(false);
  });
});
