import { createCipheriv, createECDH, createPrivateKey, hkdfSync, randomBytes, sign } from "node:crypto";

/**
 * Web Push with no third-party library: VAPID (RFC 8292) and aes128gcm message encryption (RFC 8291 / RFC 8188),
 * built on node:crypto. Only the push service sees the encrypted record; our payloads carry no workspace content
 * anyway ("1 approval waiting").
 */
export interface VapidKeys {
  publicKey: string; // base64url, 65-byte uncompressed P-256 point
  privateKey: string; // base64url, 32-byte scalar
}

export interface PushTarget {
  endpoint: string;
  p256dh: string; // base64url
  auth: string; // base64url
}

const b64u = (b: Buffer) => b.toString("base64url");
const unb64u = (s: string) => Buffer.from(s, "base64url");

export function makeVapidKeys(): VapidKeys {
  const e = createECDH("prime256v1");
  e.generateKeys();
  return { publicKey: b64u(e.getPublicKey()), privateKey: b64u(e.getPrivateKey()) };
}

function privateKeyObject(k: VapidKeys) {
  const pub = unb64u(k.publicKey);
  return createPrivateKey({
    key: {
      kty: "EC",
      crv: "P-256",
      d: k.privateKey,
      x: b64u(pub.subarray(1, 33)),
      y: b64u(pub.subarray(33, 65)),
    },
    format: "jwk",
  });
}

/** The Authorization header: vapid t=<ES256 JWT for the push service's origin>, k=<our public key>. */
export function vapidAuthorization(endpoint: string, keys: VapidKeys, subject: string, now = Date.now()): string {
  const aud = new URL(endpoint).origin;
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud, exp: Math.floor(now / 1000) + 12 * 3600, sub: subject })));
  const sig = sign("sha256", Buffer.from(`${header}.${claims}`), {
    key: privateKeyObject(keys),
    dsaEncoding: "ieee-p1363",
  });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${keys.publicKey}`;
}

/** Encrypts a payload for one subscription (a single aes128gcm record). */
export function encryptPayload(
  payload: Buffer,
  t: Pick<PushTarget, "p256dh" | "auth">,
  salt = randomBytes(16),
  asKeys = (() => {
    const e = createECDH("prime256v1");
    e.generateKeys();
    return e;
  })(),
): Buffer {
  const uaPublic = unb64u(t.p256dh);
  const authSecret = unb64u(t.auth);
  if (uaPublic.length !== 65 || authSecret.length < 16) throw new Error("Bad push subscription keys");
  const asPublic = asKeys.getPublicKey();
  const shared = asKeys.computeSecret(uaPublic);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0"), uaPublic, asPublic]);
  const ikm = Buffer.from(hkdfSync("sha256", shared, authSecret, keyInfo, 32));
  const cek = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16));
  const nonce = Buffer.from(hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12));
  const c = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([c.update(Buffer.concat([payload, Buffer.from([2])])), c.final(), c.getAuthTag()]);
  const rs = Buffer.alloc(4);
  rs.writeUInt32BE(4096);
  return Buffer.concat([salt, rs, Buffer.from([asPublic.length]), asPublic, body]);
}

/** Known browser push services. On Inferazo Cloud only these are contacted (a subscription is an address we POST to). */
export const PUSH_HOSTS = [
  /^fcm\.googleapis\.com$/,
  /^updates\.push\.services\.mozilla\.com$/,
  /^[a-z0-9-]+\.push\.apple\.com$/,
  /^[a-z0-9.-]+\.notify\.windows\.com$/,
  /^push\.services\.mozilla\.com$/,
];

export function endpointAllowed(endpoint: string, strict: boolean): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (u.protocol !== "https:") return !strict && u.protocol === "http:";
  return !strict || PUSH_HOSTS.some((r) => r.test(u.hostname));
}

export interface SendResult {
  status: number;
  /** The subscription is gone (404/410): delete it. */
  gone: boolean;
}

export async function sendPush(
  t: PushTarget,
  payload: unknown,
  keys: VapidKeys,
  subject: string,
  fetchFn: typeof fetch = fetch,
): Promise<SendResult> {
  const body = encryptPayload(Buffer.from(JSON.stringify(payload)), t);
  const r = await fetchFn(t.endpoint, {
    method: "POST",
    redirect: "error",
    headers: {
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: "3600",
      urgency: "high",
      authorization: vapidAuthorization(t.endpoint, keys, subject),
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(10_000),
  });
  await r.body?.cancel().catch(() => {});
  return { status: r.status, gone: r.status === 404 || r.status === 410 };
}
