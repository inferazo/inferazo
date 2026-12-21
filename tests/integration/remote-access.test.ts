import { existsSync, readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { Client as pgClient } from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { Client, newTenant, signIn } from "./helpers";

/**
 * Remote access on the office's own server. "From outside" is a request carrying the remote entry's secret header,
 * exactly what the entry (Caddy) adds in a real install; the tunnel's status page and the outside address are a
 * small server this file starts (the real containers are checked by scripts/remote-e2e.sh).
 */
const env = inject("onprem");
const saas = inject("saas");
const base = env.APP_URL as string;
const outbox = env.MAIL_OUTBOX_DIR as string;
const dir = env.REMOTE_CONFIG_DIR as string;
const OUTSIDE = { "x-inferazo-remote": env.REMOTE_INGRESS_SECRET as string };
const OWNER = "dana@harbor.example";

let admin: Client;
let fake: Server;
let tunnelUp = true;
let statusAuth = "";

/** Someone outside the office: every request goes "through the remote entry". */
function outsider(from?: Client): Client {
  const c = new Client(base);
  if (from) c.cookies = new Map(from.cookies);
  c.extra = { ...OUTSIDE };
  return c;
}

const put = (body: Record<string, unknown>) => admin.json("PUT", "/api/settings/remote", body);
const log = async (action: string) => (await admin.json("GET", `/api/activity?action=${action}`)).activity as any[];

beforeAll(async () => {
  // Other on-prem suites share this install and its first admin; whichever file runs first onboards her.
  admin = await signIn(base, outbox, OWNER);
  if ((await admin.get("/api/me")).status !== 200)
    await admin.json("POST", "/api/onboarding", { name: "Harbor Legal" }, 201);
  fake = createServer(async (req, res) => {
    if (req.url === "/api/status") {
      statusAuth = req.headers.authorization ?? "";
      const status = tunnelUp ? "running" : "start error";
      res.setHeader("content-type", "application/json");
      res.end(
        JSON.stringify({
          tcp: [
            { name: "inferazo-https", status, err: tunnelUp ? "" : "connection refused" },
            { name: "inferazo-http", status, err: "" },
          ],
        }),
      );
      return;
    }
    // The outside address: passes the request on as the remote entry does.
    const r = await fetch(base + req.url, { headers: OUTSIDE });
    res.statusCode = r.status;
    res.setHeader("content-type", "application/json");
    res.end(await r.text());
  }).listen(T.remoteFakePort, "127.0.0.1");
  await put({
    mode: "off",
    provider: "frp",
    tls: "acme",
    requireStrongAuth: true,
    requireDevice: true,
    sessionHours: 12,
  });
}, 120_000);

afterAll(async () => {
  await put({ mode: "off", requireStrongAuth: true, requireDevice: true }).catch(() => {});
  fake?.close();
});

describe("remote access (on-prem)", () => {
  it("is off by default, admin-only, and not offered on Inferazo Cloud", async () => {
    const v = await admin.json("GET", "/api/settings/remote");
    expect(v.settings).toMatchObject({ mode: "off", requireStrongAuth: true, requireDevice: true, sessionHours: 12 });
    expect(v.entryReady).toBe(true);
    expect(v.modes.map((m: any) => m.mode)).toEqual(["off", "lan", "away"]);
    expect((await new Client(base).get("/api/settings/remote")).status).toBe(401);
    const trial = (
      await newTenant(saas.APP_URL as string, saas.MAIL_OUTBOX_DIR as string, "rae@remote.example", "Remote Co")
    ).c;
    expect((await trial.get("/api/settings/remote")).status).toBe(404);
    // In the trial the header means nothing: the request is served as any other.
    trial.extra = { ...OUTSIDE };
    expect((await trial.get("/api/me")).status).toBe(200);
  });

  it("Off and Same network only: a request through the remote entry is refused, the office works as before", async () => {
    for (const mode of ["off", "lan"]) {
      await put({ mode });
      const r = await outsider(admin).get("/api/me");
      expect(r.status).toBe(403);
      expect((await r.json()).code).toBe("remote_off");
      expect((await outsider().get("/api/remote/ping")).status).toBe(403);
      expect((await outsider().post("/api/auth/sign-in/magic-link", { email: OWNER, callbackURL: "/" })).status).toBe(
        403,
      );
      expect((await admin.get("/api/me")).status).toBe(200);
      expect(await (await new Client(base).get("/api/remote/ping")).json()).toEqual({ ok: true, remote: false });
    }
    await put({ mode: "off" });
    const r = await admin.post("/api/settings/remote/devices", { name: "Phone" });
    expect(r.status).toBe(400);
  });

  it("Away from home needs a relay; saving writes the tunnel's and the entry's settings and is logged", async () => {
    const no = await admin.put("/api/settings/remote", { mode: "away" });
    expect(no.status).toBe(400);
    expect((await no.json()).error).toMatch(/relay/i);
    expect((await admin.put("/api/settings/remote", { relayHost: "https://relay.example" })).status).toBe(400);
    expect((await admin.put("/api/settings/remote", { mode: "public" })).status).toBe(400);
    expect((await admin.put("/api/settings/remote", { sessionHours: 0 })).status).toBe(400);
    const v = await put({ mode: "away", relayHost: "relay.harbor.example", relayPort: 7000 });
    expect(v.settings).toMatchObject({ mode: "away", provider: "frp", relayHost: "relay.harbor.example" });
    expect(v.configProblem).toBeNull();
    const frpc = readFileSync(path.join(dir, "frpc.toml"), "utf8");
    expect(frpc).toContain('serverAddr = "relay.harbor.example"');
    const token = /auth\.token = "([^"]+)"/.exec(frpc)?.[1];
    expect(token?.length).toBeGreaterThan(30);
    // The relay's file shown to the admin carries the same token the tunnel uses.
    expect(v.relay.frpsToml).toContain(`auth.token = "${token}"`);
    expect(v.relay.commands).toContain("fatedier/frps:");
    const caddy = readFileSync(path.join(dir, "Caddyfile"), "utf8");
    expect(caddy).toContain("header_up X-Inferazo-Remote {$REMOTE_INGRESS_SECRET}");
    expect(caddy).not.toContain(env.REMOTE_INGRESS_SECRET);
    expect((await log("remote.settings_change"))[0]).toMatchObject({ actorEmail: OWNER });
    expect((await log("remote.settings_change"))[0].detail).toMatchObject({ remote_mode: "away" });
  });

  it("health check: each step of the path, with the reason when one fails", async () => {
    const step = (h: any, name: string) => h.steps.find((s: any) => s.step === name);
    let h = await admin.json("POST", "/api/settings/remote/health");
    expect(step(h, "Mode").ok).toBe(true);
    expect(step(h, "Remote entry").ok).toBe(true);
    expect(step(h, "Tunnel")).toMatchObject({ ok: true, detail: "Connected to the relay at relay.harbor.example." });
    expect(statusAuth).toMatch(/^Basic /);
    expect(step(h, "From outside").ok).toBe(true);
    expect(step(h, "From outside").detail).toMatch(/through the remote entry/);
    // A public certificate needs a public https name; the test server's address is an IP.
    expect(step(h, "Address").ok).toBe(false);
    expect(h.ok).toBe(false);
    await put({ tls: "internal" });
    h = await admin.json("POST", "/api/settings/remote/health");
    expect(h.ok).toBe(true);
    tunnelUp = false;
    h = await admin.json("POST", "/api/settings/remote/health");
    expect(step(h, "Tunnel")).toMatchObject({ ok: false });
    expect(step(h, "Tunnel").detail).toMatch(/connection refused/);
    expect(h.ok).toBe(false);
    tunnelUp = true;
  });

  it("from outside an email link is refused while a passkey or SSO is required, and the refusal is logged", async () => {
    await expect(signIn(base, outbox, OWNER, OUTSIDE)).rejects.toThrow();
    const [e] = await log("auth.remote_refused");
    expect(e).toMatchObject({ actorEmail: OWNER, detail: { reason: "strong_auth", method: "magic_link" } });
  });

  let phone: Client;
  let deviceId = "";

  it("an added device: one-time link with a QR code, then the sign-in from outside works and is recorded", async () => {
    await put({ requireStrongAuth: false });
    // Not an added device yet.
    await expect(signIn(base, outbox, OWNER, OUTSIDE)).rejects.toThrow();
    expect((await log("auth.remote_refused"))[0].detail).toMatchObject({ reason: "device" });

    const inv = await admin.json("POST", "/api/settings/remote/devices", { name: "Dana's phone" }, 201);
    deviceId = inv.id;
    expect(inv.link).toMatch(new RegExp(`^${base}/remote/join\\?code=`));
    expect(inv.qrSvg).toMatch(/^<svg/);
    const code = new URL(inv.link).searchParams.get("code");
    phone = outsider();
    expect((await phone.post("/api/remote/join", { code: `${deviceId}.wrong` })).status).toBe(400);
    const joined = await phone.json("POST", "/api/remote/join", { code });
    expect(joined).toEqual({ ok: true, name: "Dana's phone" });
    expect(phone.cookies.has("iz_device")).toBe(true);
    // The link works once.
    expect((await outsider().post("/api/remote/join", { code })).status).toBe(400);
    expect((await log("remote.device_join"))[0].detail).toMatchObject({ device: "Dana's phone", from: "outside" });

    await signIn(base, outbox, OWNER, {}, phone);
    expect((await phone.json("GET", "/api/me")).role).toBe("owner");

    const v = await admin.json("GET", "/api/settings/remote");
    // The session's end is fixed at sign-in: 12 hours, not the office's 7 days.
    const hours = (new Date(v.sessions[0].endsAt).getTime() - Date.now()) / 3_600_000;
    expect(hours).toBeGreaterThan(11.9);
    expect(hours).toBeLessThanOrEqual(12);
    expect(v.devices[0]).toMatchObject({ name: "Dana's phone", status: "active", person: OWNER });
    expect(v.devices[0].lastSeenAt).toBeTruthy();
    expect(v.sessions).toHaveLength(1);
    expect(v.sessions[0]).toMatchObject({ email: OWNER, device: "Dana's phone", address: phone.ip });
    expect((await log("auth.remote_sign_in"))[0]).toMatchObject({
      actorEmail: OWNER,
      detail: { method: "magic_link", device: "Dana's phone", address: phone.ip, hours: 12 },
    });
    expect((await log("remote.device_first_use"))[0].detail).toMatchObject({ device: "Dana's phone" });
  });

  it("an office session does not travel: presented from outside it is ended", async () => {
    const office = await signIn(base, outbox, OWNER);
    expect((await office.get("/api/me")).status).toBe(200);
    expect((await outsider(office).get("/api/me")).status).toBe(401);
    expect((await office.get("/api/me")).status).toBe(401);
    // The remote session works in the office too (same rules, same end).
    const inOffice = new Client(base);
    inOffice.cookies = new Map(phone.cookies);
    expect((await inOffice.get("/api/me")).status).toBe(200);
  });

  it("revoking a device ends its sessions at once and the device cannot sign in again", async () => {
    const r = await admin.json("DELETE", `/api/settings/remote/devices/${deviceId}`);
    expect(r.ended).toBe(1);
    expect((await phone.get("/api/me")).status).toBe(401);
    await expect(signIn(base, outbox, OWNER, {}, phone)).rejects.toThrow();
    const v = await admin.json("GET", "/api/settings/remote");
    expect(v.devices[0]).toMatchObject({ status: "revoked" });
    expect(v.sessions).toHaveLength(0);
    expect((await log("remote.device_revoke"))[0].detail).toMatchObject({ device: "Dana's phone", sessions_ended: 1 });
    expect((await admin.del("/api/settings/remote/devices/nope")).status).toBe(404);
  });

  it("Revoke all remote sessions signs out everyone outside and nobody in the office", async () => {
    await put({ requireDevice: false, sessionHours: 2 });
    const a = await signIn(base, outbox, OWNER, OUTSIDE);
    const b = await signIn(base, outbox, OWNER, OUTSIDE);
    const c = await signIn(base, outbox, OWNER, OUTSIDE);
    expect((await admin.json("GET", "/api/settings/remote")).sessions).toHaveLength(3);
    // A remote session past its end is over, outside and in the office, whatever the cookie says.
    const sid = (await (await c.get("/api/auth/get-session")).json()).session.id;
    const pg = new pgClient({ connectionString: T.ownerUrlFor("iz_onprem") });
    await pg.connect();
    await pg.query("update remote_sessions set expires_at = now() - interval '1 minute' where session_id = $1", [sid]);
    await pg.end();
    expect((await c.get("/api/me")).status).toBe(401);
    const cInOffice = new Client(base);
    cInOffice.cookies = new Map(c.cookies);
    expect((await cInOffice.get("/api/me")).status).toBe(401);
    expect((await (await c.get("/api/auth/get-session")).json())?.session ?? null).toBeNull();
    const r = await admin.json("DELETE", "/api/settings/remote/sessions");
    expect(r.ended).toBe(2);
    expect((await a.get("/api/me")).status).toBe(401);
    expect((await b.get("/api/me")).status).toBe(401);
    expect((await admin.get("/api/me")).status).toBe(200);
    expect((await log("remote.sessions_revoke_all"))[0].detail).toMatchObject({ sessions_ended: 2 });
  });

  it("sign-in attempts from one outside address are cut off", async () => {
    const c = outsider();
    const codes: number[] = [];
    for (let i = 0; i < 25; i++)
      codes.push(
        (await c.post("/api/auth/sign-in/magic-link", { email: "nobody@harbor.example", callbackURL: "/" })).status,
      );
    expect(codes).toContain(429);
    expect(codes.at(-1)).toBe(429);
  });

  it("switching back to Off stops the tunnel and shuts everyone outside out", async () => {
    const away = await signIn(base, outbox, OWNER, OUTSIDE);
    expect((await away.get("/api/me")).status).toBe(200);
    await put({ mode: "off" });
    expect(existsSync(path.join(dir, "frpc.toml"))).toBe(false);
    expect(readFileSync(path.join(dir, "Caddyfile"), "utf8")).toContain("403");
    expect((await away.get("/api/me")).status).toBe(403);
    expect((await admin.get("/api/me")).status).toBe(200);
  });
});
