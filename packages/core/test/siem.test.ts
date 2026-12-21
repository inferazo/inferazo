import { execFileSync } from "node:child_process";
import { createHmac } from "node:crypto";
import dgram from "node:dgram";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import tls from "node:tls";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { formatSyslog, frameOctetCounting, type SiemEvent, sendToSiem, severityOf, signWebhook } from "../src/siem";

const ev = (over: Partial<SiemEvent> = {}): SiemEvent => ({
  id: "e1",
  seq: 7,
  hash: "ab".repeat(32),
  prevHash: "cd".repeat(32),
  time: "2026-12-17T10:00:00.000Z",
  tenantId: "t1",
  actorId: "u1",
  actorEmail: "ann@example.com",
  action: "auth.sign_in",
  label: "Signed in",
  details: [],
  detail: {},
  targetType: null,
  targetId: null,
  model: null,
  promptTokens: null,
  completionTokens: null,
  costUsd: null,
  promptText: null,
  ...over,
});

/** Parses one RFC 5424 message into its header fields, SD element and JSON body. */
function parse5424(m: string) {
  const r = /^<(\d+)>1 (\S+) (\S+) (\S+) (\S+) (\S+) (\[.*?[^\\]\]) ﻿(.*)$/s.exec(m);
  if (!r) throw new Error(`not RFC 5424: ${m.slice(0, 120)}`);
  return {
    pri: Number(r[1]),
    time: r[2],
    host: r[3],
    app: r[4],
    procid: r[5],
    msgid: r[6],
    sd: r[7]!,
    body: JSON.parse(r[8]!),
  };
}

describe("syslog formatting (RFC 5424)", () => {
  it("has the header, one structured-data element with the chain fields, and the event as JSON", () => {
    const m = parse5424(formatSyslog(ev(), { hostname: "app.example.com" }));
    expect(m.pri).toBe(13 * 8 + 5); // log audit, notice (a sign-in)
    expect(m).toMatchObject({ time: "2026-12-17T10:00:00.000Z", host: "app.example.com", app: "inferazo" });
    expect(m.procid).toBe("-");
    expect(m.msgid).toBe("auth.sign_in");
    expect(m.sd).toContain('[inferazo@32473 tenant="t1" seq="7"');
    expect(m.sd).toContain(`hash="${"ab".repeat(32)}"`);
    expect(m.body).toMatchObject({ action: "auth.sign_in", label: "Signed in", actorEmail: "ann@example.com" });
  });

  it("escapes SD values, uses NILVALUE for an empty host, and honours the facility", () => {
    const m = formatSyslog(ev({ actorEmail: 'x"]\\y', action: "bot.run.failed" }), { facility: 16 });
    const p = parse5424(m);
    expect(p.pri).toBe(16 * 8 + 4);
    expect(p.host).toBe("-");
    expect(p.sd).toContain('actor="x\\"\\]\\\\y"');
    expect(severityOf("ask.question")).toBe(6);
  });

  it("frames TCP messages by octet count (UTF-8 bytes, not characters)", () => {
    const f = frameOctetCounting("héllo");
    expect(f.toString("utf8")).toBe("6 héllo");
  });

  it("signs webhooks with HMAC-SHA256 over timestamp.body", () => {
    const want = createHmac("sha256", "k").update("123.{}").digest("hex");
    expect(signWebhook("k", "123", "{}")).toBe(`sha256=${want}`);
  });
});

describe("sending", () => {
  let dir: string;
  let key: string;
  let cert: string;
  beforeAll(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "siem-"));
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=DNS:localhost,IP:127.0.0.1",
        "-keyout",
        path.join(dir, "k.pem"),
        "-out",
        path.join(dir, "c.pem"),
      ],
      { stdio: "ignore" },
    );
    key = readFileSync(path.join(dir, "k.pem"), "utf8");
    cert = readFileSync(path.join(dir, "c.pem"), "utf8");
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it("sends octet-counted messages over TLS, trusting a given private CA", async () => {
    const got: Buffer[] = [];
    const server = tls.createServer({ key, cert }, (s) => s.on("data", (d: Buffer) => got.push(d)));
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    const done = new Promise<void>((ok) => server.on("secureConnection", (s) => s.on("end", () => ok())));
    await sendToSiem({ kind: "syslog", host: "127.0.0.1", port, transport: "tls", caPem: cert }, [
      ev(),
      ev({ seq: 8 }),
    ]);
    await done;
    server.close();
    const all = Buffer.concat(got).toString("utf8");
    // Two frames: "<len> <msg><len> <msg>"
    const frames: string[] = [];
    let rest = Buffer.from(all, "utf8");
    while (rest.length) {
      const sp = rest.indexOf(0x20);
      const n = Number(rest.subarray(0, sp).toString());
      frames.push(rest.subarray(sp + 1, sp + 1 + n).toString("utf8"));
      rest = rest.subarray(sp + 1 + n);
    }
    expect(frames.map((f) => parse5424(f).body.seq)).toEqual([7, 8]);
  });

  it("refuses a TLS server whose certificate is not trusted", async () => {
    const server = tls.createServer({ key, cert }, () => {});
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const port = (server.address() as AddressInfo).port;
    await expect(sendToSiem({ kind: "syslog", host: "127.0.0.1", port, transport: "tls" }, [ev()])).rejects.toThrow();
    server.close();
  });

  it("sends one datagram per message over UDP", async () => {
    const sock = dgram.createSocket("udp4");
    await new Promise<void>((ok) => sock.bind(0, "127.0.0.1", ok));
    const port = sock.address().port;
    const got = new Promise<string>((ok) => sock.once("message", (m) => ok(m.toString("utf8"))));
    await sendToSiem({ kind: "syslog", host: "127.0.0.1", port, transport: "udp" }, [ev()]);
    expect(parse5424(await got).body.id).toBe("e1");
    sock.close();
  });

  it("posts signed JSON to a webhook and fails on a non-2xx answer", async () => {
    const seen: { headers: http.IncomingHttpHeaders; body: string }[] = [];
    let status = 204;
    const server = http.createServer((req, res) => {
      let b = "";
      req.on("data", (d) => (b += d));
      req.on("end", () => {
        seen.push({ headers: req.headers, body: b });
        res.statusCode = status;
        res.end(status === 204 ? "" : "nope");
      });
    });
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
    await sendToSiem({ kind: "webhook", url, secret: "s3cret" }, [ev()]);
    const h = seen[0]!.headers;
    expect(h["x-inferazo-signature"]).toBe(signWebhook("s3cret", String(h["x-inferazo-timestamp"]), seen[0]!.body));
    expect(JSON.parse(seen[0]!.body)).toMatchObject({ source: "inferazo", test: false, events: [{ seq: 7 }] });
    status = 500;
    await expect(sendToSiem({ kind: "webhook", url, secret: "s3cret" }, [ev()])).rejects.toThrow(/500: nope/);
    server.close();
  });
});
