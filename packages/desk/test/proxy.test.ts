import http from "node:http";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createDeskProxy } from "../src/proxy.ts";
import { signView, type ViewClaims, viewKey } from "../src/token.ts";

/**
 * The desk proxy against a stand-in for websockify inside a desktop: plain HTTP for noVNC's files and a raw
 * upgrade that echoes. The pipe opener connects over TCP here instead of `docker exec ... socat`.
 */
const key = viewKey({ APP_SECRET: "test-secret-test-secret-test-secret" });
let inner: http.Server;
let innerPort = 0;
let proxy: http.Server;
let base = "";
const opened: ViewClaims[] = [];

beforeAll(async () => {
  inner = http.createServer((req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "x-frame-options": "DENY" });
    res.end(`inner saw ${req.url}`);
  });
  inner.on("upgrade", (req, socket) => {
    socket.write(
      `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nX-Path: ${req.url}\r\n\r\n`,
    );
    socket.on("data", (d) => socket.write(d));
  });
  await new Promise<void>((r) => inner.listen(0, "127.0.0.1", r));
  innerPort = (inner.address() as net.AddressInfo).port;
  proxy = createDeskProxy({
    key,
    pipe: (c) => {
      opened.push(c);
      return net.connect(innerPort, "127.0.0.1");
    },
  });
  await new Promise<void>((r) => proxy.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(proxy.address() as net.AddressInfo).port}`;
});
afterAll(async () => {
  proxy.close();
  inner.close();
});

const tok = (v: boolean, e = Date.now() + 60_000) => signView({ t: "A", c: "pc", k: "iz-desk-a", v, e }, key);

describe("desk proxy", () => {
  it("refuses missing, forged and expired tokens without opening a pipe", async () => {
    const n = opened.length;
    for (const p of ["/desk/x.y/vnc.html", "/vnc.html", `/desk/${tok(true, Date.now() - 5)}/vnc.html`]) {
      expect((await fetch(base + p)).status).toBe(403);
    }
    expect(opened.length).toBe(n);
  });

  it("forwards files, forces view_only from the token and only lets the web app frame it", async () => {
    const r = await fetch(`${base}/desk/${tok(true)}/vnc.html?autoconnect=1&view_only=0`);
    expect(r.status).toBe(200);
    expect(await r.text()).toMatch(/inner saw \/vnc\.html\?autoconnect=1&view_only=1/);
    expect(r.headers.get("x-frame-options")).toBeNull();
    expect(r.headers.get("content-security-policy")).toBe("frame-ancestors 'self'");
    const t = await fetch(`${base}/desk/${tok(false)}/vnc.html`);
    expect(await t.text()).toMatch(/view_only=0/);
    expect(opened.at(-1)?.k).toBe("iz-desk-a");
    expect((await fetch(`${base}/desk/${tok(true)}/x`, { method: "POST" })).status).toBe(405);
  });

  it("tunnels the websocket to the desktop, without the browser's cookies", async () => {
    const port = Number(new URL(base).port);
    const s = net.connect(port, "127.0.0.1");
    await new Promise((r) => s.once("connect", r));
    s.write(
      `GET /desk/${tok(true)}/websockify HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nCookie: session=secret\r\n\r\n`,
    );
    const head = await new Promise<string>((r) => s.once("data", (d) => r(String(d))));
    expect(head).toMatch(/101 Switching/);
    expect(head).toMatch(/X-Path: \/websockify/);
    s.write("ping-123");
    const echo = await new Promise<string>((r) => s.once("data", (d) => r(String(d))));
    expect(echo).toBe("ping-123");
    s.destroy();
  });
});

describe("desk proxy: the admin's terminal", () => {
  it("opens only with a take-over link that carries the terminal claim; keys in, output out, resize, exit", async () => {
    const { Duplex } = await import("node:stream");
    const sizes: number[][] = [];
    const shells: ViewClaims[] = [];
    const p = createDeskProxy({
      key,
      pipe: () => net.connect(innerPort, "127.0.0.1"),
      shell: async (c, size) => {
        shells.push(c);
        sizes.push([size.cols, size.rows]);
        const d = new Duplex({
          read() {},
          write(chunk, _e, cb) {
            const t = String(chunk);
            if (t === "exit\r") d.push(null);
            else d.push(Buffer.from(`echo:${t}`));
            cb();
          },
        });
        return { stream: d, resize: async (cols, rows) => void sizes.push([cols, rows]) };
      },
    });
    await new Promise<void>((r) => p.listen(0, "127.0.0.1", r));
    const port = (p.address() as net.AddressInfo).port;
    const claims = (v: boolean, s?: boolean) =>
      signView({ t: "A", c: "pc", k: "iz-desk-a", v, e: Date.now() + 60_000, ...(s === undefined ? {} : { s }) }, key);
    const refused = async (t: string) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}/desk/${t}/terminal`);
      return new Promise<boolean>((r) => {
        ws.onopen = () => r(false);
        ws.onerror = () => r(true);
      });
    };
    // a view link, a take-over link without the claim, a view link with the claim: refused, no shell opened
    expect(await refused(claims(true))).toBe(true);
    expect(await refused(claims(false))).toBe(true);
    expect(await refused(claims(true, true))).toBe(true);
    expect(shells).toEqual([]);

    const ws = new WebSocket(`ws://127.0.0.1:${port}/desk/${claims(false, true)}/terminal?cols=120&rows=40`);
    ws.binaryType = "arraybuffer";
    const got: string[] = [];
    let exited = false;
    ws.onmessage = (m) => {
      if (typeof m.data === "string") exited = exited || JSON.parse(m.data).t === "exit";
      else got.push(Buffer.from(m.data as ArrayBuffer).toString());
    };
    await new Promise((r) => {
      ws.onopen = r;
    });
    ws.send(JSON.stringify({ t: "in", d: "ls\r" }));
    ws.send(JSON.stringify({ t: "resize", cols: 80, rows: 24 }));
    ws.send(JSON.stringify({ t: "resize", cols: 5, rows: 24 })); // ignored: too small
    ws.send("not json"); // ignored
    await new Promise((r) => setTimeout(r, 100));
    expect(got.join("")).toBe("echo:ls\r");
    expect(sizes).toEqual([
      [120, 40],
      [80, 24],
    ]);
    ws.send(JSON.stringify({ t: "in", d: "exit\r" }));
    await new Promise((r) => setTimeout(r, 100));
    expect(exited).toBe(true);
    expect(shells.at(-1)?.k).toBe("iz-desk-a");
    p.close();
  });
});
