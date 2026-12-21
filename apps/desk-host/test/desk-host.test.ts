import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { signView, viewKey } from "@inferazo/desk";
import { FRAME, FROM_GUEST, FrameReader } from "@inferazo/desk/guest-protocol";
import { AUTH_HEADER, signRequest } from "@inferazo/desk/host-protocol";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Alerts } from "../src/alerts.ts";
import { createDeskHostApi, createViewServer } from "../src/api.ts";
import { VmManager } from "../src/vms.ts";
import { FakeLauncher } from "./fake-guest.ts";

const SECRET = "s".repeat(48);
const dir = mkdtempSync(path.join(os.tmpdir(), "izdh-state-"));
const sock = path.join(dir, "api.sock");
const launcher = new FakeLauncher();
const alerts = new Alerts(path.join(dir, "alerts.jsonl"));
const made: string[] = [];
const vms = new VmManager({
  stateDir: dir,
  launcher,
  alerts,
  mkfs: async (f) => {
    made.push(f);
  },
  slots: 3,
  perTenant: 2,
  bootTimeoutMs: 5000,
});
const api = createDeskHostApi({ secret: SECRET, vms, alerts });
const VIEW = { DESK_VIEW_SECRET: "v".repeat(40) };
const view = createViewServer({ key: viewKey(VIEW), vms });
let viewPort = 0;

beforeAll(async () => {
  await new Promise<void>((r) => api.listen(sock, r));
  await new Promise<void>((r) => view.listen(0, "127.0.0.1", r));
  viewPort = (view.address() as AddressInfo).port;
});
afterAll(async () => {
  await vms.close();
  api.close();
  view.close();
});

function call(
  method: string,
  p: string,
  body?: unknown,
  o: { token?: string | null; raw?: Buffer } = {},
): Promise<{ status: number; body: Buffer; json: any }> {
  const data = o.raw ?? (body === undefined ? undefined : Buffer.from(JSON.stringify(body)));
  const token =
    o.token === null ? undefined : (o.token ?? signRequest(SECRET, method, p, o.raw ? "stream" : (data ?? "")));
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath: sock, method, path: p, headers: token ? { [AUTH_HEADER]: token } : {} },
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (c: Buffer) => parts.push(c));
        res.on("end", () => {
          const b = Buffer.concat(parts);
          let j: any = null;
          try {
            j = JSON.parse(b.toString());
          } catch {}
          resolve({ status: res.statusCode ?? 0, body: b, json: j });
        });
      },
    );
    req.on("error", reject);
    req.end(data);
  });
}

const HOME = `iz-desk-home-${"a".repeat(32)}`;
const DL = `iz-desk-dl-${"b".repeat(32)}`;

describe("desk host API", () => {
  let id = "";

  it("refuses unsigned, wrongly signed and replayed requests, and raises one alert", async () => {
    expect((await call("GET", "/v1/health", undefined, { token: null })).status).toBe(401);
    expect(
      (await call("GET", "/v1/health", undefined, { token: signRequest("t".repeat(48), "GET", "/v1/health", "") }))
        .status,
    ).toBe(401);
    const t = signRequest(SECRET, "GET", "/v1/health", "");
    expect((await call("GET", "/v1/health", undefined, { token: t })).status).toBe(200);
    expect((await call("GET", "/v1/health", undefined, { token: t })).json.error).toBe("token used twice");
    expect(alerts.recent().filter((a) => a.kind === "refused").length).toBe(1);
  });

  it("starts a desktop in a microVM slot with the desktop's settings and the bridge proxy", async () => {
    expect((await call("POST", "/v1/homes", { volume: HOME, quotaBytes: 1024 ** 3 })).status).toBe(200);
    expect(made).toContain(path.join(dir, "homes", `${HOME}.ext4`));
    expect(await vms.imageBytes("homes", HOME)).toBe(1024 ** 3);
    const r = await call("POST", "/v1/desks", {
      spec: {
        tenantId: "t1",
        computerId: "c1",
        homeUrl: "https://example.com/",
        deny: ["bad.example"],
        home: { volume: HOME, profile: false },
        downloads: { volume: DL, maxFileBytes: 1000, types: ["pdf"], quotaBytes: 128 * 1024 ** 2 },
        record: true,
      },
    });
    expect(r.status).toBe(200);
    expect(r.json.containerId).toMatch(/^izvm-[a-f0-9]{32}$/);
    expect(r.json.ip).toBe("10.213.0.10");
    id = r.json.containerId;
    const g = launcher.guests.get(id);
    expect(g?.env).toMatchObject({
      DESK_PROXY: "http://10.213.0.1:3128",
      DESK_VM: "1",
      DESK_HOME_URL: "https://example.com/",
      DESK_DENY: "bad.example",
      DESK_PROFILE: "tmp",
      DESK_RECORD: "1",
      DESK_DL_TYPES: "pdf",
    });
    expect(launcher.started.at(-1)).toMatchObject({ slot: 0, vcpus: 2, memMib: 2560, home: HOME, downloads: DL });
    expect((await call("GET", `/v1/desks/${id}`)).json.running).toBe(true);
  });

  it("refuses bad specs and anything past the slots or the workspace's share", async () => {
    expect((await call("POST", "/v1/desks", { spec: { tenantId: "t1;rm", computerId: "x" } })).status).toBe(400);
    expect(
      (await call("POST", "/v1/desks", { spec: { tenantId: "t1", computerId: "c9", home: { volume: "../../etc" } } }))
        .status,
    ).toBe(400);
    const second = await call("POST", "/v1/desks", { spec: { tenantId: "t1", computerId: "c2" } });
    expect(second.status).toBe(200);
    const third = await call("POST", "/v1/desks", { spec: { tenantId: "t1", computerId: "c3" } });
    expect(third.status).toBe(409);
    expect(third.json.error).toMatch(/per workspace/);
    const other = await call("POST", "/v1/desks", { spec: { tenantId: "t2", computerId: "c1" } });
    expect(other.status).toBe(200);
    const full = await call("POST", "/v1/desks", { spec: { tenantId: "t3", computerId: "c1" } });
    expect(full.json.error).toMatch(/slot/);
    await call("POST", `/v1/desks/${second.json.containerId}/stop`, {});
    await call("POST", `/v1/desks/${other.json.containerId}/stop`, {});
  });

  it("drives the bot's steps over deskctl's MCP server in the guest", async () => {
    const r = await call("POST", `/v1/desks/${id}/call`, { tool: "click", args: { element: 3 } });
    expect(r.status).toBe(200);
    expect(r.json.text).toBe('ok: click {"element":3}');
    expect(r.json.meta).toEqual({ url: "about:blank" });
    const bad = await call("POST", `/v1/desks/${id}/call`, { tool: "fail", args: {} });
    expect(bad.status).toBe(422);
    expect(bad.json.error).toBe("nope");
  });

  it("moves files in and out, snapshots and restores the home, runs the terminal", async () => {
    const up = await call("PUT", `/v1/desks/${id}/uploads?name=doc.pdf`, undefined, { raw: Buffer.from("hello") });
    expect(up.json.path).toBe("/tmp/uploads/doc.pdf");
    expect(launcher.guests.get(id)?.uploads.get("doc.pdf")?.toString()).toBe("hello");
    expect((await call("GET", `/v1/desks/${id}/downloads?name=a.pdf`)).body.toString()).toBe("PDF");
    expect((await call("GET", `/v1/desks/${id}/downloads?name=missing.pdf`)).status).toBe(404);
    expect((await call("GET", `/v1/desks/${id}/status?after=4`)).json).toMatchObject({ next: 5 });
    expect((await call("GET", `/v1/desks/${id}/home-size`)).json.bytes).toBe(4096);
    expect((await call("GET", `/v1/desks/${id}/recording`)).body.length).toBe(2000);
    expect((await call("GET", `/v1/desks/${id}/home`)).body.toString()).toBe("home-tar");
    expect((await call("PUT", `/v1/desks/${id}/home`, undefined, { raw: Buffer.from("new-home") })).status).toBe(200);
    expect(launcher.guests.get(id)?.home.toString()).toBe("new-home");
    const run = await call("POST", `/v1/desks/${id}/run`, { cmd: "exit 3", cwd: "/home/desk", timeoutS: 5 });
    const frames = new FrameReader(FROM_GUEST).push(run.body);
    expect(frames.at(-1)?.type).toBe(FRAME.EXIT);
    expect(frames.at(-1)?.payload.readInt32BE(0)).toBe(3);
  });

  it("takes a stream token only for uploads, never for a start", async () => {
    const p = "/v1/desks";
    const r = await call("POST", p, undefined, {
      token: signRequest(SECRET, "POST", p, "stream"),
      raw: Buffer.from("{}"),
    });
    expect(r.status).toBe(401);
  });

  it("serves the screen only for a running desktop of the token's workspace", async () => {
    const key = viewKey(VIEW);
    const get = (claims: { t: string; k: string }) =>
      fetch(
        `http://127.0.0.1:${viewPort}/desk/${signView({ ...claims, c: "c1", v: true, e: Date.now() + 60_000 }, key)}/vnc.html`,
      );
    const ok = await get({ t: "t1", k: id });
    expect(ok.status).toBe(200);
    expect(await ok.text()).toBe("noVNC page.");
    expect((await get({ t: "t2", k: id })).status).toBe(502); // another workspace's token
    expect((await get({ t: "t1", k: `izvm-${"0".repeat(32)}` })).status).toBe(502);
  });

  it("raises alerts for protocol violations, unexpected root processes, VM exits, crash loops and escape indicators", async () => {
    const g = launcher.guests.get(id);
    if (!g) throw new Error("no guest");
    g.evil = "bad-frame";
    expect((await call("GET", `/v1/desks/${id}/home-size`)).status).toBe(500);
    g.evil = "root-shell";
    launcher.indicators = ["process 4242 (uid 900003) runs outside its jail: /usr/bin/bash"];
    await vms.sweep();
    const kinds = alerts.recent().map((a) => a.kind);
    expect(kinds).toEqual(expect.arrayContaining(["protocol", "process", "escape"]));
    expect(alerts.recent().find((a) => a.kind === "process")?.detail).toMatch(/sh as root/);
    launcher.indicators = [];
    for (let i = 0; i < 3; i++) {
      const r = await call("POST", "/v1/desks", { spec: { tenantId: "t9", computerId: "loop" } });
      launcher.crash(r.json.containerId);
      await vms.sweep();
    }
    expect(alerts.recent().some((a) => a.kind === "crash_loop" && a.tenantId === "t9")).toBe(true);
    const list = await call("GET", "/v1/alerts");
    expect(list.json.alerts.length).toBeGreaterThan(3);
  });

  it("stops the VM and removes the session's downloads image; the home stays", async () => {
    expect((await call("DELETE", `/v1/homes/${HOME}`)).status).toBe(409); // still running
    await call("POST", `/v1/desks/${id}/stop`, {});
    expect((await call("GET", `/v1/desks/${id}`)).json.running).toBe(false);
    await expect(vms.imageBytes("dl", DL)).rejects.toThrow();
    expect(await vms.imageBytes("homes", HOME)).toBe(1024 ** 3);
    expect((await call("DELETE", `/v1/homes/${HOME}`)).status).toBe(200);
    await expect(vms.imageBytes("homes", HOME)).rejects.toThrow();
  });

  it("passes only the egress policy paths to the egress proxy", async () => {
    // no egress socket configured here: everything under /v1/egress is 404, and other paths never forward
    expect((await call("PUT", "/v1/egress/__desk", { ip: "10.213.0.10" })).status).toBe(404);
    writeFileSync(path.join(dir, "x"), "");
    expect((await call("GET", "/v1/egress/../../etc/passwd")).status).toBe(404);
  });
});
