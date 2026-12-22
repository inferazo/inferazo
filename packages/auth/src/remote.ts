/**
 * Remote access for an office's own server (on-prem): the policy for requests and sign-ins that come from outside.
 *
 * How a request is known to be from outside: everything from outside enters through one container, the remote
 * entry (Caddy, compose profile "remote"), which ends TLS on the office server and adds the header
 * X-Inferazo-Remote with a secret only it and the web app know (REMOTE_INGRESS_SECRET). A request without that
 * header reached the web port directly, which only the office network can do. The header cannot be removed by
 * someone outside (the entry always sets it) and adding it from inside only makes the rules stricter.
 *
 * Modes (feature_settings "remote" of the install's one workspace):
 *   off   nothing from outside: a request through the remote entry is refused.
 *   lan   same: phones are added with a QR code for the office address and only work on the office network.
 *   away  the remote entry is open. Sign-ins through it need a passkey or SSO (setting), an added device (setting),
 *         are rate-limited, last a shorter time, and are written to the activity log.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import {
  type Db,
  featureSettings,
  logActivity,
  organization,
  remoteDevices,
  remoteSessions,
  session,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, eq, inArray } from "drizzle-orm";

export const REMOTE_HEADER = "x-inferazo-remote";
export const DEVICE_COOKIE = "iz_device";

export type RemoteMode = "off" | "lan" | "away";
/** frp: a relay on the office's own VPS. vpn: a VPN the office already runs. cloudflare: Cloudflare Tunnel (opt-in). */
export type RemoteProvider = "frp" | "vpn" | "cloudflare";

export interface RemoteSettings {
  mode: RemoteMode;
  provider: RemoteProvider;
  /** frp: the address and port of the relay (frps) on the office's VPS. */
  relayHost: string;
  relayPort: number;
  /** acme: a public certificate (Let's Encrypt) obtained by the office server. internal: the office's own CA. */
  tls: "acme" | "internal";
  /** Sign-ins from outside need a passkey or SSO (an email link is refused). */
  requireStrongAuth: boolean;
  /** Sign-ins from outside only work on a device an admin added. */
  requireDevice: boolean;
  /** A session signed in from outside ends after this many hours (office sessions last 7 days). */
  sessionHours: number;
}

export const REMOTE_DEFAULTS: RemoteSettings = {
  mode: "off",
  provider: "frp",
  relayHost: "",
  relayPort: 7000,
  tls: "acme",
  requireStrongAuth: true,
  requireDevice: true,
  sessionHours: 12,
};

const HOST = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)*$/i;

/** Settings as stored, made safe: unknown values fall back to the defaults (everything strict, mode off). */
export function cleanRemoteSettings(raw: unknown): RemoteSettings {
  const r = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const d = REMOTE_DEFAULTS;
  const hours = Math.round(Number(r.sessionHours));
  const port = Math.round(Number(r.relayPort));
  const host = typeof r.relayHost === "string" ? r.relayHost.trim().toLowerCase() : "";
  return {
    mode: r.mode === "lan" || r.mode === "away" ? r.mode : "off",
    provider: r.provider === "vpn" || r.provider === "cloudflare" ? r.provider : "frp",
    relayHost: HOST.test(host) ? host : "",
    relayPort: port >= 1 && port <= 65535 ? port : d.relayPort,
    tls: r.tls === "internal" ? "internal" : "acme",
    requireStrongAuth: r.requireStrongAuth !== false,
    requireDevice: r.requireDevice !== false,
    sessionHours: hours >= 1 && hours <= 168 ? hours : d.sessionHours,
  };
}

/** The secret the remote entry adds to every request; null when remote access is not deployed on this server. */
export function ingressSecret(env: Record<string, string | undefined> = process.env): string | null {
  if (env.INFERAZO_MODE === "saas") return null;
  const s = env.REMOTE_INGRESS_SECRET ?? "";
  return s.length >= 24 ? s : null;
}

/** True when the request came through the remote entry (from outside the office). */
export function isRemoteRequest(
  headers: Headers | null | undefined,
  env: Record<string, string | undefined> = process.env,
): boolean {
  const secret = ingressSecret(env);
  const got = headers?.get(REMOTE_HEADER);
  if (!secret || !got) return false;
  const a = createHash("sha256").update(got).digest();
  const b = createHash("sha256").update(secret).digest();
  return timingSafeEqual(a, b);
}

/** The outside address of a request that came through the remote entry (the entry writes X-Forwarded-For). */
export function remoteClientIp(headers: Headers | null | undefined): string {
  const xff = headers?.get("x-forwarded-for") ?? "";
  const first = xff.split(",")[0]?.trim() ?? "";
  return /^[0-9a-f.:]{2,45}$/i.test(first) ? first : "unknown";
}

export type SignInMethod = "magic_link" | "passkey" | "sso" | "other";

export function signInMethodOf(path: string | undefined): SignInMethod {
  if (path?.startsWith("/magic-link")) return "magic_link";
  if (path?.startsWith("/passkey/")) return "passkey";
  if (path?.startsWith("/sso/")) return "sso";
  return "other";
}

export interface DeviceState {
  id: string;
  name: string;
  status: string;
  userId: string | null;
  email: string | null;
}

export type RemoteRefusal = "off" | "strong_auth" | "device" | "device_owner";

export type RemoteDecision =
  { ok: true; expiresAt: Date; bindDevice: boolean } | { ok: false; reason: RemoteRefusal; message: string };

/** May this person start a session from outside, and until when? Pure: every input is passed in. */
export function remoteSignInDecision(o: {
  settings: RemoteSettings;
  method: SignInMethod;
  device: DeviceState | null;
  userId: string;
  email: string;
  now?: Date;
}): RemoteDecision {
  const s = o.settings;
  if (s.mode !== "away")
    return { ok: false, reason: "off", message: "This server can only be used from the office network." };
  if (s.requireStrongAuth && o.method !== "passkey" && o.method !== "sso")
    return {
      ok: false,
      reason: "strong_auth",
      message: "Away from the office, sign in with a passkey or single sign-on (not an email link).",
    };
  let bindDevice = false;
  if (s.requireDevice) {
    const d = o.device;
    if (!d || d.status !== "active")
      return {
        ok: false,
        reason: "device",
        message: "This device has not been added for use away from the office. Ask your administrator for a link.",
      };
    const emailOk = !d.email || d.email.toLowerCase() === o.email.toLowerCase();
    if ((d.userId && d.userId !== o.userId) || (!d.userId && !emailOk))
      return { ok: false, reason: "device_owner", message: "This device was added for someone else." };
    bindDevice = !d.userId;
  } else if (o.device && o.device.status === "active" && !o.device.userId) {
    bindDevice = !o.device.email || o.device.email.toLowerCase() === o.email.toLowerCase();
  }
  const now = o.now ?? new Date();
  return { ok: true, expiresAt: new Date(now.getTime() + s.sessionHours * 3_600_000), bindDevice };
}

// ---- rate limit for sign-ins from outside (per address and overall; one web process, kept in memory) ----

export class SlidingLimit {
  private hits = new Map<string, number[]>();
  constructor(
    readonly max: number,
    readonly windowMs: number,
  ) {}

  /** Counts one attempt; false when the key is over its limit (the attempt is then not counted). */
  take(key: string, now = Date.now()): boolean {
    const from = now - this.windowMs;
    const list = (this.hits.get(key) ?? []).filter((t) => t > from);
    if (list.length >= this.max) {
      this.hits.set(key, list);
      return false;
    }
    list.push(now);
    this.hits.set(key, list);
    if (this.hits.size > 5000) for (const [k, v] of this.hits) if (!v.some((t) => t > from)) this.hits.delete(k);
    return true;
  }

  reset() {
    this.hits.clear();
  }
}

export const REMOTE_SIGN_IN_LIMIT = { perAddress: 20, overall: 300, windowMs: 10 * 60_000 };
const perAddress = new SlidingLimit(REMOTE_SIGN_IN_LIMIT.perAddress, REMOTE_SIGN_IN_LIMIT.windowMs);
const overall = new SlidingLimit(REMOTE_SIGN_IN_LIMIT.overall, REMOTE_SIGN_IN_LIMIT.windowMs);

/** The better-auth paths that are part of signing in. */
export function isSignInPath(path: string | undefined): boolean {
  return (
    !!path &&
    (path.startsWith("/sign-in") ||
      path.startsWith("/sign-up") ||
      path.startsWith("/callback/") ||
      path.startsWith("/magic-link") ||
      path === "/passkey/verify-authentication" ||
      path.startsWith("/sso/callback"))
  );
}

/** Counts a sign-in step from outside; false = too many from this address (or overall) in the last 10 minutes. */
export function takeRemoteSignIn(ip: string): boolean {
  return perAddress.take(ip) && overall.take("all");
}

// ---- settings, devices and sessions in the database ----

let tenantCache: string | null = null;

/** The install's one workspace (on-prem has exactly one); null until the first admin created it. */
export async function installTenant(db: Db): Promise<string | null> {
  if (tenantCache) return tenantCache;
  const [o] = await db.select({ id: organization.id }).from(organization).orderBy(asc(organization.createdAt)).limit(1);
  tenantCache = o?.id ?? null;
  return tenantCache;
}

let settingsCache: { at: number; tenantId: string; s: RemoteSettings } | null = null;

export function clearRemoteCache() {
  settingsCache = null;
}

export async function remoteSettings(db: Db, tenantId: string): Promise<RemoteSettings> {
  if (settingsCache && settingsCache.tenantId === tenantId && Date.now() - settingsCache.at < 5_000)
    return settingsCache.s;
  const [r] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ config: featureSettings.config })
      .from(featureSettings)
      .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, "remote"))),
  );
  const s = cleanRemoteSettings(r?.config);
  settingsCache = { at: Date.now(), tenantId, s };
  return s;
}

export function sha256(v: string): string {
  return createHash("sha256").update(v).digest("hex");
}

export function newRemoteSecret(): string {
  return randomBytes(32).toString("base64url");
}

export function cookieOf(headers: Headers | null | undefined, name: string): string | null {
  for (const part of (headers?.get("cookie") ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return decodeURIComponent(part.slice(i + 1).trim());
  }
  return null;
}

/** The added device this browser is (by its device cookie), whatever its status. */
export async function deviceOfRequest(
  db: Db,
  tenantId: string,
  headers: Headers | null | undefined,
): Promise<DeviceState | null> {
  const token = cookieOf(headers, DEVICE_COOKIE);
  if (!token || token.length < 20 || token.length > 200) return null;
  const [d] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({
        id: remoteDevices.id,
        name: remoteDevices.name,
        status: remoteDevices.status,
        userId: remoteDevices.userId,
        email: remoteDevices.email,
      })
      .from(remoteDevices)
      .where(and(eq(remoteDevices.tenantId, tenantId), eq(remoteDevices.tokenHash, sha256(token)))),
  );
  return d ?? null;
}

/**
 * Before a session is made: when the sign-in came from outside, decide whether it may happen. Returns null for a
 * sign-in on the office network, the refusal message, or the time the session must end.
 */
export async function beforeRemoteSession(
  db: Db,
  o: { userId: string; path: string | undefined; headers: Headers | null | undefined },
): Promise<null | { refusal: string } | { expiresAt: Date }> {
  if (!isRemoteRequest(o.headers)) return null;
  const tenantId = await installTenant(db);
  if (!tenantId) return { refusal: "Set this server up from the office network first." };
  const settings = await remoteSettings(db, tenantId);
  const [u] = await db.select({ email: user.email }).from(user).where(eq(user.id, o.userId));
  const device = await deviceOfRequest(db, tenantId, o.headers);
  const method = signInMethodOf(o.path);
  const d = remoteSignInDecision({ settings, method, device, userId: o.userId, email: u?.email ?? "" });
  if (d.ok) return { expiresAt: d.expiresAt };
  await withTenant(db, tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: o.userId,
      actorEmail: u?.email,
      action: "auth.remote_refused",
      targetType: "user",
      targetId: o.userId,
      detail: {
        reason: d.reason,
        method,
        address: remoteClientIp(o.headers),
        ...(device ? { device: device.name } : {}),
      },
    }),
  );
  return { refusal: d.message };
}

/** After a session was made from outside: remember it as a remote session, tie the device to its person, log it. */
export async function afterRemoteSession(
  db: Db,
  o: { sessionId: string; userId: string; path: string | undefined; headers: Headers | null | undefined },
): Promise<void> {
  if (!isRemoteRequest(o.headers)) return;
  const tenantId = await installTenant(db);
  if (!tenantId) return;
  const settings = await remoteSettings(db, tenantId);
  const [u] = await db.select({ email: user.email }).from(user).where(eq(user.id, o.userId));
  const device = await deviceOfRequest(db, tenantId, o.headers);
  const method = signInMethodOf(o.path);
  const d = remoteSignInDecision({ settings, method, device, userId: o.userId, email: u?.email ?? "" });
  const ip = remoteClientIp(o.headers);
  const now = new Date();
  const expiresAt = d.ok ? d.expiresAt : new Date(now.getTime() + settings.sessionHours * 3_600_000);
  const usesDevice = !!device && device.status === "active" && (!device.userId || device.userId === o.userId);
  await withTenant(db, tenantId, async (tx) => {
    await tx
      .insert(remoteSessions)
      .values({
        sessionId: o.sessionId,
        tenantId,
        userId: o.userId,
        deviceId: usesDevice ? device.id : null,
        ip,
        expiresAt,
      })
      .onConflictDoNothing();
    if (usesDevice) {
      await tx
        .update(remoteDevices)
        .set({ lastSeenAt: now, lastIp: ip, ...(d.ok && d.bindDevice ? { userId: o.userId } : {}) })
        .where(and(eq(remoteDevices.tenantId, tenantId), eq(remoteDevices.id, device.id)));
      if (d.ok && d.bindDevice)
        await logActivity(tx, {
          tenantId,
          actorId: o.userId,
          actorEmail: u?.email,
          action: "remote.device_first_use",
          targetType: "remote_device",
          targetId: device.id,
          detail: { device: device.name, address: ip },
        });
    }
    await logActivity(tx, {
      tenantId,
      actorId: o.userId,
      actorEmail: u?.email,
      action: "auth.remote_sign_in",
      targetType: "user",
      targetId: o.userId,
      detail: { method, address: ip, hours: settings.sessionHours, ...(usesDevice ? { device: device.name } : {}) },
    });
  });
}

/**
 * For every signed-in request: "ok", "ended" (the session is over: a remote session past its end, or an office
 * session presented from outside; it is deleted), or "off" (from outside while remote access is not on).
 */
export async function checkRemoteSession(
  db: Db,
  headers: Headers | null | undefined,
  s: { id: string },
): Promise<"ok" | "ended" | "off"> {
  if (!ingressSecret()) return "ok";
  const tenantId = await installTenant(db);
  if (!tenantId) return "ok";
  const remote = isRemoteRequest(headers);
  const [row] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ expiresAt: remoteSessions.expiresAt })
      .from(remoteSessions)
      .where(and(eq(remoteSessions.tenantId, tenantId), eq(remoteSessions.sessionId, s.id))),
  );
  if (row && row.expiresAt.getTime() <= Date.now()) {
    await endSessions(db, tenantId, [s.id]);
    return "ended";
  }
  if (!remote) return "ok";
  if ((await remoteSettings(db, tenantId)).mode !== "away") return "off";
  if (!row) {
    // A session that was signed in on the office network does not travel: outside, people sign in again.
    await db.delete(session).where(eq(session.id, s.id));
    return "ended";
  }
  return "ok";
}

/** Sign these sessions out everywhere, now. */
export async function endSessions(db: Db, tenantId: string, ids: string[]): Promise<number> {
  if (!ids.length) return 0;
  const gone = await db.delete(session).where(inArray(session.id, ids)).returning({ id: session.id });
  await withTenant(db, tenantId, (tx) =>
    tx.delete(remoteSessions).where(and(eq(remoteSessions.tenantId, tenantId), inArray(remoteSessions.sessionId, ids))),
  );
  return gone.length;
}
