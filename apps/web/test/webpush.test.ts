import { createDecipheriv, createECDH, createPublicKey, hkdfSync, randomBytes, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { pushMessage } from "../lib/server/push";
import {
  encryptPayload,
  endpointAllowed,
  makeVapidKeys,
  sendPush,
  vapidAuthorization,
} from "../lib/server/push/webpush";

/**
 * Web Push without a library: an aes128gcm record we encrypt must open with the browser's side of RFC 8291, the
 * VAPID JWT must verify with our public key, payloads carry a count only, and the service worker never caches /api/.
 */
function browserKeys() {
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  return { ua, p256dh: ua.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

/** The browser's side: RFC 8291 decryption with the subscription's private key and auth secret. */
function decrypt(body: Buffer, ua: ReturnType<typeof createECDH>, auth: string): string {
  const salt = body.subarray(0, 16);
  const idlen = body[20] ?? 0;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const shared = ua.computeSecret(asPublic);
  const info = Buffer.concat([Buffer.from("WebPush: info\0"), ua.getPublicKey(), asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, Buffer.from(auth, "base64url"), info, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const d = createDecipheriv("aes-128-gcm", cek, nonce);
  d.setAuthTag(ct.subarray(ct.length - 16));
  const plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  expect(plain.at(-1)).toBe(2);
  return plain.subarray(0, plain.length - 1).toString();
}

describe("web push", () => {
  it("encrypts so the browser can open it", () => {
    const b = browserKeys();
    const body = encryptPayload(Buffer.from('{"body":"1 approval waiting"}'), b);
    expect(body.readUInt32BE(16)).toBe(4096);
    expect(decrypt(body, b.ua, b.auth)).toBe('{"body":"1 approval waiting"}');
  });

  it("signs a VAPID JWT for the push service's origin", () => {
    const keys = makeVapidKeys();
    const h = vapidAuthorization("https://fcm.googleapis.com/fcm/send/abc", keys, "mailto:n@example.com", 1_000_000);
    const [, t = "", k = ""] = /^vapid t=([^,]+), k=(.+)$/.exec(h) ?? [];
    expect(k).toBe(keys.publicKey);
    const [hd = "", cl = "", sig = ""] = t.split(".");
    const claims = JSON.parse(Buffer.from(cl, "base64url").toString());
    expect(claims).toMatchObject({
      aud: "https://fcm.googleapis.com",
      sub: "mailto:n@example.com",
      exp: 1000 + 12 * 3600,
    });
    const pub = Buffer.from(keys.publicKey, "base64url");
    const key = createPublicKey({
      key: {
        kty: "EC",
        crv: "P-256",
        x: pub.subarray(1, 33).toString("base64url"),
        y: pub.subarray(33).toString("base64url"),
      },
      format: "jwk",
    });
    expect(
      verify("sha256", Buffer.from(`${hd}.${cl}`), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(sig, "base64url")),
    ).toBe(true);
  });

  it("sends with the right headers, and reports gone subscriptions", async () => {
    const b = browserKeys();
    const seen: { url: string; init: RequestInit }[] = [];
    const fake = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response(null, { status: seen.length === 1 ? 201 : 410 });
    }) as unknown as typeof fetch;
    const t = { endpoint: "https://updates.push.services.mozilla.com/wpush/v2/x", ...b };
    expect(await sendPush(t, { body: "1 approval waiting" }, makeVapidKeys(), "mailto:a@b.c", fake)).toEqual({
      status: 201,
      gone: false,
    });
    const h = seen[0]?.init.headers as Record<string, string>;
    expect(h["content-encoding"]).toBe("aes128gcm");
    expect(h.authorization).toMatch(/^vapid t=/);
    expect(decrypt(Buffer.from(seen[0]?.init.body as Uint8Array), b.ua, b.auth)).toBe('{"body":"1 approval waiting"}');
    expect((await sendPush(t, {}, makeVapidKeys(), "mailto:a@b.c", fake)).gone).toBe(true);
  });

  it("Inferazo Cloud sends only to browser push services", () => {
    expect(endpointAllowed("https://fcm.googleapis.com/fcm/send/x", true)).toBe(true);
    expect(endpointAllowed("https://web.push.apple.com/abc", true)).toBe(true);
    expect(endpointAllowed("https://evil.example/x", true)).toBe(false);
    expect(endpointAllowed("http://127.0.0.1:9/x", true)).toBe(false);
    expect(endpointAllowed("http://127.0.0.1:9/x", false)).toBe(true);
  });

  it("payloads carry a count only", () => {
    expect(pushMessage(1, 0)).toEqual({ title: "Inferazo", body: "1 approval waiting", url: "/approvals" });
    expect(pushMessage(3, 2)?.body).toBe("3 approvals waiting");
    expect(pushMessage(0, 1)?.body).toBe("You were mentioned");
    expect(pushMessage(0, 0)).toBeNull();
  });

  it("the service worker never caches API answers or pages", () => {
    const sw = readFileSync(path.join(__dirname, "../public/sw.js"), "utf8");
    expect(sw).toContain('url.pathname.startsWith("/api/")');
    expect(sw).not.toMatch(/cache\.put|\.put\(/);
    expect(sw).toMatch(/SHELL_FILES = \[[^\]]*offline\.html/);
  });
});
