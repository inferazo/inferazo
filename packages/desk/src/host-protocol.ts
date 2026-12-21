import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * The web app ↔ desk host channel (docs/security/desk-isolation.md). The desk host (apps/desk-host) runs as its own
 * system user outside Docker and starts one Firecracker microVM per desktop. The web app reaches it only through a
 * unix socket (DESK_HOST_SOCKET) bind-mounted into the web container, and every request carries a token signed with
 * DESK_HOST_SECRET over the method, the path (with its query), a hash of the body, the time and a one-time nonce.
 *
 *   x-iz-desk-auth: v1.<unix ms>.<nonce hex>.<body sha256 hex | "stream">.<hmac base64url>
 *
 * A token is good for 60 seconds and once (the desk host keeps the nonces it saw). Big uploads (a file for the
 * desktop, a home snapshot) are streamed: their token says "stream" instead of the body's hash, and only the routes
 * that take a stream accept such a token (STREAM_ROUTES), so a stream token cannot carry a start or an egress change.
 * Both sides import this file, so signer and checker cannot drift.
 */
export const AUTH_HEADER = "x-iz-desk-auth";
export const MAX_SKEW_MS = 60_000;

/** Routes whose request body is streamed (PUT a file in, PUT a home snapshot back). */
export const STREAM_ROUTES = [
  /^PUT \/v1\/desks\/[A-Za-z0-9_.-]+\/uploads(\?|$)/,
  /^PUT \/v1\/desks\/[A-Za-z0-9_.-]+\/home$/,
];

export function bodyHash(body: Uint8Array | string | undefined): string {
  return createHash("sha256")
    .update(body ?? "")
    .digest("hex");
}

/** The derived MAC key (HKDF would be nicer; a labelled hash is enough for one secret with one use). */
function macKey(secret: string): Buffer {
  return createHash("sha256").update(`inferazo-desk-host-v1:${secret}`).digest();
}

const payload = (method: string, path: string, at: number, nonce: string, hash: string) =>
  `${method.toUpperCase()}\n${path}\n${at}\n${nonce}\n${hash}`;

export function signRequest(
  secret: string,
  method: string,
  path: string,
  body: Uint8Array | string | undefined | "stream",
  now = Date.now(),
): string {
  if (!secret || secret.length < 32) throw new Error("DESK_HOST_SECRET must be at least 32 characters");
  const nonce = randomBytes(16).toString("hex");
  const hash = body === "stream" ? "stream" : bodyHash(body);
  const mac = createHmac("sha256", macKey(secret))
    .update(payload(method, path, now, nonce, hash))
    .digest("base64url");
  return `v1.${now}.${nonce}.${hash}.${mac}`;
}

export type AuthResult = { ok: true; stream: boolean } | { ok: false; why: string };

/** Nonces seen in the last window (one per process; the desk host is one process). */
export class NonceCache {
  private seen = new Map<string, number>();
  constructor(private readonly windowMs = 2 * MAX_SKEW_MS) {}
  /** true the first time a nonce is seen in the window, false after. */
  take(nonce: string, now = Date.now()): boolean {
    if (this.seen.size > 50_000) for (const [k, t] of this.seen) if (now - t > this.windowMs) this.seen.delete(k);
    if (this.seen.has(nonce)) return false;
    this.seen.set(nonce, now);
    return true;
  }
}

/**
 * Check a request's token. `body` is the whole body for ordinary routes; for a stream route pass "stream" (the
 * route must be in STREAM_ROUTES and the token must say "stream").
 */
export function verifyRequest(
  secret: string,
  header: string | undefined,
  method: string,
  path: string,
  body: Uint8Array | string | undefined | "stream",
  nonces: NonceCache,
  now = Date.now(),
): AuthResult {
  if (!secret || secret.length < 32) return { ok: false, why: "the desk host has no secret" };
  const m = /^v1\.(\d{13})\.([a-f0-9]{32})\.([a-f0-9]{64}|stream)\.([A-Za-z0-9_-]{43})$/.exec(header ?? "");
  if (!m) return { ok: false, why: "no token" };
  const [, atS, nonce, hash, mac] = m as unknown as [string, string, string, string, string];
  const at = Number(atS);
  if (Math.abs(now - at) > MAX_SKEW_MS) return { ok: false, why: "token expired" };
  const want = createHmac("sha256", macKey(secret))
    .update(payload(method, path, at, nonce, hash))
    .digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return { ok: false, why: "bad signature" };
  const isStream = hash === "stream";
  const route = `${method.toUpperCase()} ${path}`;
  if (isStream || body === "stream") {
    if (!isStream || body !== "stream" || !STREAM_ROUTES.some((r) => r.test(route)))
      return { ok: false, why: "a stream token is only for an upload" };
  } else if (bodyHash(body) !== hash) return { ok: false, why: "the body does not match the token" };
  if (!nonces.take(nonce, now)) return { ok: false, why: "token used twice" };
  return { ok: true, stream: isStream };
}

/** Desk ids the desk host makes: izvm-<32 hex>. Anything else is refused before it reaches a VM. */
export const DESK_ID = /^izvm-[a-f0-9]{32}$/;

/** Each desktop's fixed address on the desk bridge, by slot (10.213.0.10 + slot). */
export function slotAddress(slot: number, prefix = "10.213.0"): string {
  return `${prefix}.${10 + slot}`;
}
