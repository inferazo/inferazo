import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";

/**
 * Short-lived view tokens for agent computers' noVNC screens. The web app signs one per "Open the screen"
 * (bound to tenant, computer and container, view-only or take-over, 10 minutes); the desk proxy checks it and
 * needs no database. Key: DESK_VIEW_SECRET if set, else HKDF(APP_SECRET) under its own label.
 * The web app imports this file too, so signer and checker cannot drift.
 */
export interface ViewClaims {
  /** tenant id */
  t: string;
  /** computer id */
  c: string;
  /** container id or name */
  k: string;
  /** view only */
  v: boolean;
  /** may open the terminal (an admin who has taken over, with the bot's Terminal switch on) */
  s?: boolean;
  /** expiry, ms since epoch */
  e: number;
}

export function viewKey(env: Record<string, string | undefined> = process.env): Buffer {
  const own = env.DESK_VIEW_SECRET;
  const secret = own || env.APP_SECRET;
  if (!secret) throw new Error("Set DESK_VIEW_SECRET or APP_SECRET");
  return Buffer.from(hkdfSync("sha256", secret, "inferazo-install", "inferazo-desk-view-v1", 32));
}

const mac = (key: Buffer, body: string) => createHmac("sha256", key).update(body).digest("base64url");

export function signView(c: ViewClaims, key: Buffer): string {
  const body = Buffer.from(JSON.stringify(c)).toString("base64url");
  return `${body}.${mac(key, body)}`;
}

export function verifyView(token: string, key: Buffer, now = Date.now()): ViewClaims | null {
  const [body, sig] = token.split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(mac(key, body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const c = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as ViewClaims;
    if (typeof c.e !== "number" || c.e < now) return null;
    if (typeof c.k !== "string" || !/^[A-Za-z0-9_.-]{1,128}$/.test(c.k)) return null;
    return c;
  } catch {
    return null;
  }
}
