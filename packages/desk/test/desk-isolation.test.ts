import type { AddressInfo } from "node:net";
import net from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createEgress } from "../src/egress.ts";
import {
  encodeFrame,
  execAllowed,
  exitFrame,
  FRAME,
  FROM_GUEST,
  FrameReader,
  MAX_FRAME,
  ProtocolViolation,
} from "../src/guest-protocol.ts";
import { NonceCache, signRequest, slotAddress, verifyRequest } from "../src/host-protocol.ts";

const SECRET = "x".repeat(40);

describe("desk host request tokens", () => {
  it("accepts a fresh signed request once, and nothing changed", () => {
    const n = new NonceCache();
    const body = JSON.stringify({ tool: "screenshot" });
    const t = signRequest(SECRET, "POST", "/v1/desks/izvm-" + "a".repeat(32) + "/call", body);
    expect(verifyRequest(SECRET, t, "POST", `/v1/desks/izvm-${"a".repeat(32)}/call`, body, n)).toEqual({
      ok: true,
      stream: false,
    });
    // replayed
    expect(verifyRequest(SECRET, t, "POST", `/v1/desks/izvm-${"a".repeat(32)}/call`, body, n).ok).toBe(false);
  });

  it("refuses another body, path, method, secret, an old token and no token", () => {
    const n = new NonceCache();
    const p = "/v1/desks";
    const t = signRequest(SECRET, "POST", p, "{}");
    expect(verifyRequest(SECRET, t, "POST", p, '{"a":1}', n)).toMatchObject({ ok: false });
    expect(verifyRequest(SECRET, t, "POST", "/v1/egress/__desk", "{}", n)).toMatchObject({ ok: false });
    expect(verifyRequest(SECRET, t, "PUT", p, "{}", n)).toMatchObject({ ok: false });
    expect(verifyRequest("y".repeat(40), t, "POST", p, "{}", n)).toMatchObject({ ok: false });
    const old = signRequest(SECRET, "POST", p, "{}", Date.now() - 120_000);
    expect(verifyRequest(SECRET, old, "POST", p, "{}", n)).toMatchObject({ ok: false, why: "token expired" });
    expect(verifyRequest(SECRET, undefined, "POST", p, "{}", n)).toMatchObject({ ok: false, why: "no token" });
    expect(() => signRequest("short", "GET", "/", "")).toThrow(/32/);
  });

  it("takes a stream token only on the upload routes", () => {
    const n = new NonceCache();
    const id = `izvm-${"b".repeat(32)}`;
    const up = `/v1/desks/${id}/uploads?name=a.pdf`;
    expect(verifyRequest(SECRET, signRequest(SECRET, "PUT", up, "stream"), "PUT", up, "stream", n).ok).toBe(true);
    const home = `/v1/desks/${id}/home`;
    expect(verifyRequest(SECRET, signRequest(SECRET, "PUT", home, "stream"), "PUT", home, "stream", n).ok).toBe(true);
    // a stream token cannot start a desktop or change the egress policy
    for (const p of ["/v1/desks", "/v1/egress/__desk"]) {
      const t = signRequest(SECRET, "POST", p, "stream");
      expect(verifyRequest(SECRET, t, "POST", p, "stream", n).ok).toBe(false);
      expect(verifyRequest(SECRET, t, "POST", p, "{}", n).ok).toBe(false);
    }
  });

  it("gives every slot its own fixed address on the desk bridge", () => {
    expect(slotAddress(0)).toBe("10.213.0.10");
    expect(slotAddress(7)).toBe("10.213.0.17");
  });
});

describe("guest channel framing", () => {
  it("round-trips frames split anywhere", () => {
    const r = new FrameReader(FROM_GUEST);
    const all = Buffer.concat([
      encodeFrame(FRAME.OUTPUT, Buffer.from("hello ")),
      encodeFrame(FRAME.OUTPUT, Buffer.from("world")),
      exitFrame(3),
    ]);
    const got: { type: number; payload: Buffer }[] = [];
    for (let i = 0; i < all.length; i += 3) got.push(...r.push(all.subarray(i, i + 3)));
    expect(Buffer.concat(got.filter((f) => f.type === FRAME.OUTPUT).map((f) => f.payload)).toString()).toBe(
      "hello world",
    );
    expect(got.at(-1)?.payload.readInt32BE(0)).toBe(3);
  });

  it("treats an unknown frame type or an oversized frame from a desktop as a violation", () => {
    expect(() => new FrameReader(FROM_GUEST).push(encodeFrame(FRAME.STDIN, Buffer.from("x")))).toThrow(
      ProtocolViolation,
    );
    const big = Buffer.alloc(5);
    big.writeUInt8(FRAME.OUTPUT, 0);
    big.writeUInt32BE(MAX_FRAME + 1, 1);
    expect(() => new FrameReader(FROM_GUEST).push(big)).toThrow(/frame of/);
  });

  it("lets the desk host run only deskctl's file and home commands and the terminal wrapper", () => {
    expect(execAllowed(["deskctl", "status", "0"])).toBe(true);
    expect(execAllowed(["deskctl", "put-upload", "a.pdf"])).toBe(true);
    expect(execAllowed(["desk-run", "--timeout", "30", "--cwd", "/home/desk", "--", "ls"])).toBe(true);
    expect(execAllowed(["deskctl", "mcp"])).toBe(false);
    expect(execAllowed(["bash", "-c", "id"])).toBe(false);
    expect(execAllowed(["desk-run", "--shell"])).toBe(false);
    expect(execAllowed(["deskctl", "status\0"])).toBe(false);
    expect(execAllowed("deskctl status")).toBe(false);
  });
});

describe("egress floors a desktop cannot get past", () => {
  // The server's own public address resolves for "app.example"; metadata, private ranges, Docker's bridges and
  // loopback by name; everything else is a public address.
  const SERVER_IP = "203.0.113.10"; // a documentation address (RFC 5737)
  const names: Record<string, string> = {
    "app.example": SERVER_IP,
    "metadata.example": "169.254.169.254",
    "docker.example": "172.17.0.1",
    "lan.example": "192.168.1.10",
    "ten.example": "10.213.0.1",
    "loop.example": "127.0.0.1",
    "cgnat.example": "100.64.0.1",
    "v6local.example": "fd00::1",
  };
  const e = createEgress({
    controlToken: "t",
    denyAddresses: [SERVER_IP],
    resolve: async (h) => [names[h] ?? "93.184.215.14"],
  });
  let proxyPort = 0;
  let controlPort = 0;
  beforeAll(async () => {
    await new Promise<void>((r) => e.proxy.listen(0, "127.0.0.1", r));
    await new Promise<void>((r) => e.control.listen(0, "127.0.0.1", r));
    proxyPort = (e.proxy.address() as AddressInfo).port;
    controlPort = (e.control.address() as AddressInfo).port;
    await fetch(`http://127.0.0.1:${controlPort}/__desk`, {
      method: "PUT",
      headers: { authorization: "Bearer t", "content-type": "application/json" },
      body: JSON.stringify({ ip: "127.0.0.1", open: true, allow: [], deny: [] }),
    });
  });
  afterAll(() => {
    e.proxy.close();
    e.control.close();
  });
  const connect = (target: string) =>
    new Promise<string>((resolve) => {
      const s = net.connect(proxyPort, "127.0.0.1", () =>
        s.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`),
      );
      s.once("data", (b: Buffer) => {
        resolve(b.toString("latin1").split("\r\n")[0] ?? "");
        s.destroy();
      });
      s.on("error", () => resolve("error"));
    });

  it("refuses the server's own address, metadata, private ranges, Docker bridges and loopback", async () => {
    for (const t of [
      "app.example:443",
      `${SERVER_IP}:443`,
      `${SERVER_IP}:5432`,
      "metadata.example:443",
      "169.254.169.254:443",
      "docker.example:443",
      "172.17.0.1:443",
      "lan.example:443",
      "ten.example:443",
      "10.213.0.1:443",
      "loop.example:443",
      "127.0.0.1:443",
      "cgnat.example:443",
      "v6local.example:443",
    ])
      expect(await connect(t), t).toMatch(/403/);
  });
});
