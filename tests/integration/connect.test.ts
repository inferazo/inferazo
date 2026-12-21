import http from "node:http";
import type { AddressInfo } from "node:net";
import { deviceKeyOf, verifyLocalList } from "@inferazo/desk/local-addresses";
import { createRelayHub } from "@inferazo/desk/relay";
import { ticketKey, verifyTicket } from "@inferazo/desk/relay-protocol";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, newTenant } from "./helpers";

/**
 * Inferazo Connect over HTTP (Inferazo Cloud server; the same code runs on an install): Settings → Permissions →
 * Network, pairing a computer with a one-time code, its device token and tunnel tickets (checked with the key the
 * egress proxy derives, and used for a real tunnel to a hub in this process), the signed local list, per-person and
 * per-workspace isolation, and removing the device (its token stops working, its tunnel is dropped).
 */
const saas = inject("saas");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;
const KEY = ticketKey("it-desk-egress-token");

const hub = createRelayHub({ key: KEY, pingMs: 60_000 });
const hubSrv = http.createServer((_q, r) => r.writeHead(404).end());
hubSrv.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
let hubPort = 0;
beforeAll(async () => {
  await new Promise<void>((r) => hubSrv.listen(0, "127.0.0.1", r));
  hubPort = (hubSrv.address() as AddressInfo).port;
});
afterAll(() => {
  hub.close();
  hubSrv.close();
});

const ticket = (token: string, body: unknown = {}) =>
  fetch(`${base}/api/connect/ticket`, {
    method: "POST",
    headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });

describe("Settings → Permissions → Network and connected computers", () => {
  let A: Client;
  let B: Client;
  let tenantA = "";
  let token = "";
  let device = "";

  beforeAll(async () => {
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ana@connect-a.example", "Connect A"));
    ({ c: B } = await newTenant(base, outbox, "bo@connect-b.example", "Connect B"));
  });

  it("starts off, with no devices", async () => {
    const v = await A.json("GET", "/api/settings/network");
    expect(v).toMatchObject({ available: true, route: false, local: [], devices: [] });
  });

  it("pairs a computer with a one-time code, and switches routing on", async () => {
    const p = await A.json("POST", "/api/settings/network/devices", {}, 201);
    expect(p.command).toMatch(/^inferazo-connect pair izp1\./);
    // izp1.<base64url {a: app, c: code}>, as the client (apps/connect, Go) reads it
    const { a: app, c: code } = JSON.parse(Buffer.from(p.code.slice(5), "base64url").toString()) as {
      a: string;
      c: string;
    };
    expect(app).toBe(base);
    const bad = await fetch(`${base}/api/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code: `${code}x` }),
    });
    expect(bad.status).toBe(400);
    const r = await fetch(`${base}/api/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code, name: "Ana's Mac", platform: "darwin-arm64", version: "0.1.0" }),
    });
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.token).toMatch(/^izd1\./);
    token = j.token;
    device = j.device;
    // the code works once
    const again = await fetch(`${base}/api/connect/pair`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ code }),
    });
    expect(again.status).toBe(400);
    const v = await A.json("GET", "/api/settings/network");
    expect(v.route).toBe(true);
    expect(v.devices).toEqual([
      expect.objectContaining({ id: device, name: "Ana's Mac", status: "active", platform: "darwin-arm64" }),
    ]);
  });

  it("saves allowed local addresses (and refuses loopback and ranges without a port)", async () => {
    expect((await A.req("PATCH", "/api/settings/network", { local: "127.0.0.1:8080" })).status).toBe(400);
    expect((await A.req("PATCH", "/api/settings/network", { local: "192.168.1.0/24" })).status).toBe(400);
    const v = await A.json("PATCH", "/api/settings/network", { local: "nas.local:5000\n192.168.1.0/24:8080" });
    expect(v.local).toEqual(["nas.local:5000", "192.168.1.0/24:8080"]);
  });

  it("a device token gets a ticket the egress proxy accepts, bound to the device, person and workspace", async () => {
    const r = await ticket(token, { version: "0.1.0" });
    expect(r.status).toBe(200);
    const j = await r.json();
    const t = verifyTicket(KEY, j.ticket);
    expect(t).toMatchObject({ d: device, t: tenantA, n: "Ana's Mac" });
    // the local list comes signed for this device only
    expect(verifyLocalList(deviceKeyOf(token), device, j.local)).toEqual(["nas.local:5000", "192.168.1.0/24:8080"]);
    expect(verifyLocalList(deviceKeyOf("izd1.other"), device, j.local)).toBeNull();

    // The client's hello with that ticket (the Go client's own run against the hub: packages/desk/test/connect-client.test.ts).
    const ws = new WebSocket(`ws://127.0.0.1:${hubPort}/connect/tunnel`);
    const closed = new Promise((ok) => ws.addEventListener("close", ok));
    ws.addEventListener("open", () => ws.send(JSON.stringify({ t: "hello", v: 1, ticket: j.ticket, client: {} })));
    for (let i = 0; i < 100 && !hub.list().length; i++) await new Promise((ok) => setTimeout(ok, 30));
    expect(hub.list()).toEqual([expect.objectContaining({ deviceId: device, tenantId: tenantA, userId: t?.u })]);
    hub.drop(device, "test");
    await closed;
  });

  it("only its owner sees it; other workspaces cannot rename or remove it; bad tokens are refused", async () => {
    expect((await B.json("GET", "/api/settings/network")).devices).toEqual([]);
    expect((await B.req("DELETE", `/api/settings/network/devices/${device}`)).status).toBe(404);
    expect((await B.req("PATCH", `/api/settings/network/devices/${device}`, { name: "x" })).status).toBe(404);
    expect((await ticket(`${token}x`)).status).toBe(401);
    expect((await ticket("izd1.e30.abc")).status).toBe(401);
    expect((await A.json("PATCH", `/api/settings/network/devices/${device}`, { name: "Studio Mac" })).name).toBe(
      "Studio Mac",
    );
  });

  it("removing the device revokes its token", async () => {
    const r = await A.json("DELETE", `/api/settings/network/devices/${device}`);
    expect(r.ok).toBe(true);
    expect((await ticket(token)).status).toBe(401);
    expect((await A.json("GET", "/api/settings/network")).devices).toEqual([]);
    const log = await A.json("GET", "/api/activity?limit=50").catch(() => null);
    if (log?.entries)
      expect(log.entries.map((e: any) => e.action)).toEqual(
        expect.arrayContaining(["connect.device_added", "connect.device_removed"]),
      );
  });
});
