import { execFileSync, spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEgress } from "../src/egress.ts";
import {
  cleanLocalList,
  deviceKeyOf,
  matchLocal,
  parseLocalEntry,
  signLocalList,
  verifyLocalList,
} from "../src/local-addresses.ts";
import { createRelayHub } from "../src/relay.ts";
import { decodeFrame, Mux, signTicket, ticketKey, verifyTicket, WINDOW_BYTES } from "../src/relay-protocol.ts";

/**
 * Inferazo Connect end to end: the egress proxy with its relay hub (this repo's server end), and the real client
 * (apps/connect, Go) built here and run the way a person's computer runs it: it reads its saved pairing, asks a
 * stand-in app for a ticket and the signed local list, and holds the tunnel. A "website" and a "NAS" stand in on
 * this machine: the binary is built with -tags testhooks, which lets INFERAZO_CONNECT_TEST_HOOKS map names and
 * addresses (release builds have no such hook). Needs Go (CI installs it); the client's own tests: go test in
 * apps/connect.
 */
const goBin = (() => {
  try {
    execFileSync("go", ["version"], { stdio: "ignore" });
    return "go";
  } catch {
    return null;
  }
})();
if (!goBin && process.env.CI) throw new Error("Go is needed for the Inferazo Connect end-to-end test");
const repo = path.resolve(import.meta.dirname, "../../..");
const work = mkdtempSync(path.join(os.tmpdir(), "izconnect-"));
const exe = path.join(work, process.platform === "win32" ? "inferazo-connect.exe" : "inferazo-connect");

const TOKEN = "egress-test-token";
const KEY = ticketKey(TOKEN);
const hub = createRelayHub({ key: KEY, pingMs: 60_000 });
const dialled: string[] = [];
const e = createEgress({
  controlToken: TOKEN,
  relay: hub,
  // the server's own view of DNS: intranet.local is private here; everything else public
  resolve: async (h) => (h === "intranet.local" ? ["10.0.0.5"] : ["93.184.215.14"]),
  dial: (a) => {
    dialled.push(a);
    return "127.0.0.1";
  },
});
const hubSrv = http.createServer((_q, r) => r.writeHead(404).end());
hubSrv.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));

// The website (TLS in real life; here bytes are bytes) and a NAS on the person's home network.
const site = net.createServer((s) => {
  s.write("hello from site\n");
  s.on("data", (d) => s.write(d));
  s.on("error", () => {});
});
const nas = http.createServer((_q, r) => r.end("nas page"));

// The app as the client sees it, on one address like nginx gives in production: POST /api/connect/ticket (a ticket
// and the person's local list signed for this device, as apps/web/lib/server/connect.ts issueTicket answers) and
// /connect/tunnel passed on to the hub.
const DEVICE_TOKEN = "izd1.e2e-device-token";
const okTicket = () => signTicket(KEY, { d: "dev1", u: "u1", t: "t1", n: "Mac" });
const app = { ticket: okTicket, local: [] as string[], status: 200 };
const appSrv = http.createServer((q, r) => {
  if (q.method !== "POST" || q.url !== "/api/connect/ticket" || q.headers.authorization !== `Bearer ${DEVICE_TOKEN}`)
    return void r.writeHead(401, { "content-type": "application/json" }).end("{}");
  r.writeHead(app.status, { "content-type": "application/json" }).end(
    JSON.stringify({
      ticket: app.ticket(),
      local: signLocalList(deviceKeyOf(DEVICE_TOKEN), "dev1", app.local),
      name: "Mac",
    }),
  );
});
let hubPort = 0;
appSrv.on("upgrade", (req, socket, head) => {
  const up = net.connect(hubPort, "127.0.0.1", () => {
    let h = `${req.method} ${req.url} HTTP/1.1\r\n`;
    for (let i = 0; i < req.rawHeaders.length; i += 2) h += `${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}\r\n`;
    up.write(`${h}\r\n`);
    up.write(head);
    up.pipe(socket);
    socket.pipe(up);
  });
  up.on("error", () => socket.destroy());
  up.on("close", () => socket.destroy());
  socket.on("error", () => up.destroy());
  socket.on("close", () => up.destroy());
});

let proxyPort = 0;
let controlPort = 0;
let sitePort = 0;
let nasPort = 0;
let appPort = 0;
const listen = (srv: net.Server) =>
  new Promise<number>((r) => srv.listen(0, "127.0.0.1", () => r((srv.address() as AddressInfo).port)));

const procs: { kill: () => void }[] = [];
beforeAll(async () => {
  proxyPort = await listen(e.proxy);
  controlPort = await listen(e.control);
  hubPort = await listen(hubSrv);
  sitePort = await listen(site);
  nasPort = await listen(nas);
  appPort = await listen(appSrv);
  if (goBin)
    execFileSync(goBin, ["build", "-tags", "testhooks", "-o", exe, "./cmd/inferazo-connect"], {
      cwd: path.join(repo, "apps/connect"),
      stdio: "inherit",
      env: { ...process.env, CGO_ENABLED: "0" },
    });
}, 240_000);
afterAll(() => {
  for (const p of procs) p.kill();
  hub.close();
  for (const s of [e.proxy, e.control, hubSrv, site, nas, appSrv]) s.close();
});

const control = async (method: string, path: string, body?: unknown) => {
  const r = await fetch(`http://127.0.0.1:${controlPort}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  return { status: r.status, json: (await r.json()) as any };
};

type TunnelEvent = { kind: string; device?: string; host?: string; port?: number; reason?: string; why?: string };

/** The person's computer: the Go client with a saved pairing for the stand-in app, and the person's signed list. */
function client(list: string[] = []) {
  app.local = list;
  const cfg = path.join(work, `device-${procs.length}.json`);
  writeFileSync(
    cfg,
    JSON.stringify({ app: `http://127.0.0.1:${appPort}`, device: "dev1", token: DEVICE_TOKEN, name: "Mac" }),
  );
  const p = spawn(exe, ["run", "--events"], {
    env: {
      ...process.env,
      INFERAZO_CONNECT_CONFIG: cfg,
      INFERAZO_CONNECT_TEST_HOOKS: JSON.stringify({
        resolve: { "lan.example.com": ["192.168.1.9"], "nas.home": ["192.168.1.20"], "*": ["93.184.215.14"] },
        dial: { "192.168.1.20": `127.0.0.1:${nasPort}`, "*": `127.0.0.1:${sitePort}` },
      }),
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const events: TunnelEvent[] = [];
  let buf = "";
  p.stdout.on("data", (d) => {
    buf += d.toString();
    for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      try {
        events.push(JSON.parse(line));
      } catch {}
    }
  });
  let stderr = "";
  p.stderr.on("data", (d) => {
    stderr += d.toString();
  });
  const exit = new Promise<number | null>((r) => p.on("exit", (code) => r(code)));
  const c = { events, exit, stderr: () => stderr, kill: () => p.kill() };
  procs.push(c);
  return c;
}

const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** CONNECT through the proxy as Chromium does; the first line back and, when it opened, what the far end said. */
function connectVia(host: string, port = 443): Promise<{ status: string; first: string }> {
  return new Promise((resolve) => {
    const s = net.connect(proxyPort, "127.0.0.1", () =>
      s.write(`CONNECT ${host}:${port} HTTP/1.1\r\nHost: ${host}:${port}\r\n\r\n`),
    );
    let buf = "";
    s.on("data", (d) => {
      buf += d.toString();
      if (buf.includes("\r\n\r\n") && (!buf.startsWith("HTTP/1.1 200") || buf.includes("site\n"))) {
        const [head = "", rest = ""] = buf.split("\r\n\r\n");
        s.destroy();
        resolve({ status: head.split("\r\n")[0] ?? "", first: rest });
      }
    });
    s.on("close", () => resolve({ status: buf.split("\r\n")[0] ?? "", first: "" }));
    s.on("error", () => {});
  });
}

function getVia(url: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    http
      .get({ host: "127.0.0.1", port: proxyPort, path: url }, (res) => {
        let t = "";
        res.on("data", (d) => {
          t += d;
        });
        res.on("end", () => resolve({ status: res.statusCode ?? 0, text: t }));
      })
      .on("error", reject);
  });
}

const route = { tenantId: "t1", userId: "u1", devices: ["dev1"] };

describe.skipIf(!goBin)("Inferazo Connect tunnel, with the Go client", () => {
  it("refuses a hello without a valid ticket, and the client stops when the app no longer accepts it", async () => {
    app.ticket = () => signTicket(ticketKey("another-install"), { d: "dev1", u: "u1", t: "t1", n: "Mac" });
    const bad = client();
    await until(() => bad.events.some((x) => x.kind === "closed" && x.why === "ticket"));
    app.ticket = () => signTicket(KEY, { d: "dev1", u: "u1", t: "t1", n: "Mac" }, Date.now() - 120_000);
    await until(() => bad.events.filter((x) => x.kind === "closed" && x.why === "ticket").length >= 2, 8000);
    expect(hub.list()).toHaveLength(0);
    // Removed in Settings: the ticket endpoint answers 401 and the client exits with 2.
    app.status = 401;
    expect(await bad.exit).toBe(2);
    expect(bad.stderr()).toContain("Pair it again");
    app.status = 200;
    app.ticket = okTicket;
  }, 20_000);

  it("tickets are bound to their device, person and workspace, and expire", () => {
    const tk = signTicket(KEY, { d: "dev1", u: "u1", t: "t1", n: "Mac" });
    expect(verifyTicket(KEY, tk)).toMatchObject({ d: "dev1", u: "u1", t: "t1" });
    const [body = "", sig = ""] = tk.split(".");
    const forged = Buffer.from(JSON.stringify({ ...JSON.parse(Buffer.from(body, "base64url").toString()), u: "u2" }));
    expect(verifyTicket(KEY, `${forged.toString("base64url")}.${sig}`)).toBeNull();
    expect(verifyTicket(KEY, tk, Date.now() + 61_000)).toBeNull();
  });

  it("routes a desktop's https through the person's computer, falls back when it can't, and is per person", async () => {
    const c = client();
    await until(() => c.events.some((x) => x.kind === "online"));
    expect(hub.list({ tenantId: "t1", userId: "u1" })).toHaveLength(1);
    expect(hub.list()[0]).toMatchObject({ platform: expect.stringMatching(/-/), version: expect.stringMatching(/\d/) });

    await control("PUT", "/__desk", {
      ip: "127.0.0.1",
      allow: ["site.example.com", "*.example.com", "intranet.local"],
    });
    // No route yet: the server's own network (the dial hook saw the checked address).
    dialled.length = 0;
    await connectVia("site.example.com");
    expect(dialled).toEqual(["93.184.215.14"]);

    // Someone else's route never uses this person's tunnel.
    let p = await control("PATCH", "/__desk", { ip: "127.0.0.1", route: { ...route, userId: "u2" } });
    expect(p.json.routed).toBe(false);
    p = await control("PATCH", "/__desk", { ip: "127.0.0.1", route: { ...route, tenantId: "t2" } });
    expect(p.json.routed).toBe(false);

    p = await control("PATCH", "/__desk", { ip: "127.0.0.1", route });
    expect(p.json.routed).toBe(true);
    dialled.length = 0;
    const r = await connectVia("site.example.com");
    expect(r.status).toBe("HTTP/1.1 200 Connection Established");
    expect(r.first).toBe("hello from site\n");
    expect(dialled).toEqual([]); // nothing left from the server
    await until(() => hub.list()[0]?.routed === 1);

    const ev = await control("GET", "/__events?ip=127.0.0.1&since=0");
    expect(
      ev.json.events.some((x: any) => x.method === "CONNECT" && x.host === "site.example.com" && x.device === "dev1"),
    ).toBe(true);

    // The server's rules still come first: a private answer on the server side is refused before the relay.
    const opens = c.events.filter((x) => x.kind === "opened" || x.kind === "refused").length;
    expect((await connectVia("intranet.local")).status).toContain("403");
    expect(c.events.filter((x) => x.kind === "opened" || x.kind === "refused").length).toBe(opens);

    // ...and the client refuses a name that resolves to its own home network (DNS on the person's side).
    expect((await connectVia("lan.example.com")).status).toContain("403");
    await until(() => c.events.some((x) => x.kind === "refused" && x.host === "lan.example.com"));
    expect(c.events.find((x) => x.kind === "refused" && x.host === "lan.example.com")?.reason).toBe("lan");
    const ev2 = await control("GET", "/__events?ip=127.0.0.1&since=0");
    expect(ev2.json.events.some((x: any) => x.host === "lan.example.com" && x.reason === "relay_lan")).toBe(true);

    // Removing the device drops its tunnel and the client stops; the desktop goes back to the server's network.
    const d = await control("DELETE", "/__relay?device=dev1&tenant=t1");
    expect(d.json.dropped).toBe(true);
    expect(await c.exit).toBe(2);
    expect(c.events.some((x) => x.kind === "closed" && x.why === "removed")).toBe(true);
    dialled.length = 0;
    await connectVia("site.example.com");
    expect(dialled).toEqual(["93.184.215.14"]);
    await control("DELETE", "/__desk", { ip: "127.0.0.1" });
  }, 30_000);

  it("allowed local addresses: only through the person's computer, only after approval, only if listed on both sides", async () => {
    const c = client(["nas.home:8080"]);
    await until(() => c.events.some((x) => x.kind === "online"));
    await control("PUT", "/__desk", { ip: "127.0.0.1", allow: ["site.example.com"] });
    await control("PATCH", "/__desk", { ip: "127.0.0.1", route, local: ["nas.home:8080", "printer.home:80"] });

    let r = await getVia("http://nas.home:8080/");
    expect(r.status).toBe(403);
    expect(r.text).toContain("open_local_address");
    // Not on the list: an approval cannot be given for it.
    expect((await control("PATCH", "/__desk", { ip: "127.0.0.1", localApprove: "other.home:80" })).status).toBe(400);
    await control("PATCH", "/__desk", { ip: "127.0.0.1", localApprove: "nas.home:8080" });
    r = await getVia("http://nas.home:8080/");
    expect(r).toEqual({ status: 200, text: "nas page" });

    // On the server's list but not in the client's signed copy: the person's computer refuses it.
    await control("PATCH", "/__desk", { ip: "127.0.0.1", localApprove: "printer.home:80" });
    r = await getVia("http://printer.home/");
    expect(r.status).toBe(403);
    await until(() => c.events.some((x) => x.kind === "refused" && x.host === "printer.home"));

    // With the computer offline, a local address is refused, never tried from the server.
    c.kill();
    await c.exit;
    await until(() => hub.list().length === 0);
    dialled.length = 0;
    r = await getVia("http://nas.home:8080/");
    expect(r.status).toBe(403);
    expect(r.text).toContain("not connected");
    expect(dialled).toEqual([]);
    await control("DELETE", "/__desk", { ip: "127.0.0.1" });
  }, 30_000);
});

describe("streams", () => {
  it("carry megabytes both ways with flow control (never more than a window in flight)", async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    // a and b are the two ends; frames cross asynchronously, as over a socket
    const a: Mux = new Mux((buf) => setImmediate(() => deliver(b, buf)));
    const b: Mux = new Mux((buf) => setImmediate(() => deliver(a, buf)));
    function deliver(to: Mux, buf: Buffer) {
      const f = decodeFrame(buf);
      if (!f) return;
      if (to === b && f.type === 4) {
        inFlight += f.payload.length;
        maxInFlight = Math.max(maxInFlight, inFlight);
      }
      if (to === a && f.type === 7) inFlight -= f.payload.readUInt32BE(0);
      to.route(f.type, f.id, Buffer.from(f.payload));
    }
    const sa = a.make(1);
    const sb = b.make(1);
    const big = Buffer.alloc(3 * 1024 * 1024, 7);
    let got = 0;
    sb.on("data", (c: Buffer) => {
      got += c.length;
    });
    const ended = new Promise((r) => sb.on("end", r));
    sa.end(big);
    await ended;
    expect(got).toBe(big.length);
    expect(maxInFlight).toBeLessThanOrEqual(WINDOW_BYTES);
  });
});

describe("the server's local-address checks", () => {
  it("parses local entries and refuses loopback and link-local", () => {
    expect(parseLocalEntry("nas.local")).toMatchObject({ host: "nas.local", ports: [80, 443] });
    expect(parseLocalEntry("192.168.1.20:8080")).toMatchObject({ host: "192.168.1.20", ports: [8080] });
    expect(parseLocalEntry("192.168.1.0/24")).toContain("add the port");
    expect(parseLocalEntry("192.168.1.0/24:8080")).toMatchObject({ cidr: { bits: 24 }, ports: [8080] });
    expect(parseLocalEntry("localhost:3000")).toContain("own address");
    expect(parseLocalEntry("127.0.0.1:3000")).toContain("loopback");
    expect(parseLocalEntry("169.254.169.254:80")).toContain("link-local");
    expect(cleanLocalList("nas.local, nas.local  bad_name").entries).toEqual(["nas.local"]);
    expect(matchLocal(["192.168.1.0/24:8080"], "192.168.2.1", 8080)).toBeNull();
  });

  it("only a list the web app signed for this device is used", () => {
    const token = "izd1.secret-token";
    const l = signLocalList(deviceKeyOf(token), "dev1", ["nas.local:5000"]);
    expect(verifyLocalList(deviceKeyOf(token), "dev1", l)).toEqual(["nas.local:5000"]);
    expect(verifyLocalList(deviceKeyOf(token), "dev2", l)).toBeNull();
    expect(
      verifyLocalList(deviceKeyOf(token), "dev1", { ...l, entries: ["nas.local:5000", "10.0.0.0/8:22"] }),
    ).toBeNull();
    expect(verifyLocalList(deviceKeyOf("other"), "dev1", l)).toBeNull();
  });
});
