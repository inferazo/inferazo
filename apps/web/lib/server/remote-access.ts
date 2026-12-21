/**
 * Remote access (Settings → Remote access, on-prem only): settings, the tunnel's config files, added devices, remote
 * sessions and the health check. The rules for sign-ins from outside are in packages/auth/src/remote.ts.
 *
 * The web app never touches Docker for this. It writes two files into REMOTE_CONFIG_DIR (a volume shared with the
 * optional `remote` compose profile): the remote entry's Caddyfile, which Caddy reloads when it changes, and the
 * tunnel's frpc.toml, which the tunnel container restarts on. With the mode not "Away from home" the tunnel file is
 * removed (the tunnel stops) and the entry answers 403.
 */
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  cleanRemoteSettings,
  clearRemoteCache,
  DEVICE_COOKIE,
  endSessions,
  ingressSecret,
  isRemoteRequest,
  newRemoteSecret,
  type RemoteSettings,
  remoteClientIp,
  SlidingLimit,
  sha256,
} from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import {
  logActivity,
  member,
  passkey,
  remoteDevices,
  remoteSessions,
  session,
  ssoProvider,
  user,
  withTenant,
} from "@inferazo/db";
import { and, desc, eq, gt, inArray, isNotNull } from "drizzle-orm";
import qrcode from "qrcode-generator";
import {
  caddyfile,
  frpcToml,
  frpsToml,
  MODES,
  PROVIDERS,
  publicAddressProblem,
  relayCommands,
  type TunnelInputs,
} from "../remote-access";
import type { TenantContext } from "./context";
import { getFeature, getFeatureSecrets, setFeature } from "./features";
import { HttpError } from "./http";
import { db } from "./services";

const INVITE_HOURS = 48;

export function assertOnprem() {
  if (loadConfig().mode !== "onprem") throw new HttpError(404, "Not found");
}

function configDir(): string {
  return process.env.REMOTE_CONFIG_DIR || "/remote-config";
}

async function settingsOf(tenantId: string): Promise<RemoteSettings> {
  const f = await withTenant(db(), tenantId, (tx) => getFeature<Record<string, unknown>>(tx, tenantId, "remote"));
  return cleanRemoteSettings(f.config);
}

/** The relay token and the tunnel's status password, made the first time they are needed. */
async function tunnelSecrets(ctx: TenantContext): Promise<{ relayToken: string; statusPassword: string }> {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const cur = await getFeatureSecrets(tx, ctx.tenantId, "remote");
    if (cur?.relayToken && cur.statusPassword)
      return { relayToken: cur.relayToken, statusPassword: cur.statusPassword };
    const made = { relayToken: newRemoteSecret(), statusPassword: newRemoteSecret() };
    await setFeature(tx, ctx.tenantId, "remote", {}, ctx.userId, made);
    return made;
  });
}

function inputs(s: RemoteSettings, secrets: { relayToken: string; statusPassword: string }): TunnelInputs {
  return {
    host: new URL(loadConfig().appUrl).hostname,
    provider: s.provider,
    tls: s.tls,
    relayHost: s.relayHost,
    relayPort: s.relayPort,
    ...secrets,
  };
}

/** Write (or remove) the config files of the `remote` profile. Returns why it could not, or null. */
export function writeTunnelConfig(
  s: RemoteSettings,
  secrets: { relayToken: string; statusPassword: string },
): string | null {
  const dir = configDir();
  try {
    mkdirSync(dir, { recursive: true });
    const i = inputs(s, secrets);
    const off = `# Written by Inferazo: remote access is not set to "Away from home".\n:80 {\n\trespond "Remote access is off" 403\n}\n`;
    writeFileSync(path.join(dir, "Caddyfile"), s.mode === "away" ? caddyfile(i) : off, { mode: 0o644 });
    const frpc = path.join(dir, "frpc.toml");
    if (s.mode === "away" && s.provider === "frp" && s.relayHost) writeFileSync(frpc, frpcToml(i), { mode: 0o600 });
    else rmSync(frpc, { force: true });
    return null;
  } catch (e) {
    return `Could not write the tunnel's settings to ${dir}: ${(e as Error).message}`;
  }
}

async function devices(tenantId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx.select().from(remoteDevices).where(eq(remoteDevices.tenantId, tenantId)).orderBy(desc(remoteDevices.createdAt)),
  );
  const ids = [...new Set(rows.map((r) => r.userId).filter((x): x is string => !!x))];
  const people = ids.length
    ? await db().select({ id: user.id, email: user.email }).from(user).where(inArray(user.id, ids))
    : [];
  const emailOf = new Map(people.map((p) => [p.id, p.email]));
  const now = Date.now();
  return rows
    .filter((r) => !(r.status === "invited" && (r.inviteExpiresAt?.getTime() ?? 0) < now - 7 * 86_400_000))
    .map((r) => ({
      id: r.id,
      name: r.name,
      status:
        r.status === "invited" && (r.inviteExpiresAt?.getTime() ?? 0) < now
          ? ("expired" as const)
          : (r.status as string),
      person: (r.userId && emailOf.get(r.userId)) || r.email || null,
      createdAt: r.createdAt,
      joinedAt: r.joinedAt,
      lastSeenAt: r.lastSeenAt,
      lastIp: r.lastIp,
      userAgent: r.userAgent,
      revokedAt: r.revokedAt,
    }));
}

/** Remote sessions that are still signed in (rows whose session is gone are cleared on the way). */
async function sessions(tenantId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(remoteSessions)
      .where(eq(remoteSessions.tenantId, tenantId))
      .orderBy(desc(remoteSessions.createdAt)),
  );
  if (!rows.length) return [];
  const live = await db()
    .select({ id: session.id, email: user.email })
    .from(session)
    .innerJoin(user, eq(user.id, session.userId))
    .where(
      and(
        inArray(
          session.id,
          rows.map((r) => r.sessionId),
        ),
        gt(session.expiresAt, new Date()),
      ),
    );
  const emailOf = new Map(live.map((l) => [l.id, l.email]));
  const now = Date.now();
  const gone = rows.filter((r) => !emailOf.has(r.sessionId) || r.expiresAt.getTime() <= now).map((r) => r.sessionId);
  if (gone.length) await endSessions(db(), tenantId, gone);
  const names = new Map((await devices(tenantId)).map((d) => [d.id, d.name]));
  return rows
    .filter((r) => !gone.includes(r.sessionId))
    .map((r) => ({
      email: emailOf.get(r.sessionId) ?? "",
      device: (r.deviceId && names.get(r.deviceId)) || null,
      address: r.ip,
      signedInAt: r.createdAt,
      endsAt: r.expiresAt,
    }));
}

/** How many people could sign in from outside today when a passkey or SSO is required. */
async function strongAuthReadiness(tenantId: string) {
  const people = await db().select({ userId: member.userId }).from(member).where(eq(member.organizationId, tenantId));
  const ids = people.map((p) => p.userId);
  const keys = ids.length
    ? await db().selectDistinct({ userId: passkey.userId }).from(passkey).where(inArray(passkey.userId, ids))
    : [];
  const sso = await db()
    .select({ id: ssoProvider.id })
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, tenantId));
  return { people: ids.length, withPasskey: keys.length, sso: sso.length > 0 };
}

export async function remoteView(ctx: TenantContext) {
  const s = await settingsOf(ctx.tenantId);
  const appUrl = loadConfig().appUrl;
  const needsPublicName = s.provider === "cloudflare" || (s.provider === "frp" && s.tls === "acme");
  let relay: { frpsToml: string; commands: string } | null = null;
  if (s.provider === "frp" && s.relayHost) {
    const secrets = await tunnelSecrets(ctx);
    relay = {
      frpsToml: frpsToml({ relayPort: s.relayPort, relayToken: secrets.relayToken }),
      commands: relayCommands(s),
    };
  }
  return {
    settings: s,
    appUrl,
    addressProblem: needsPublicName ? publicAddressProblem(appUrl) : null,
    entryReady: !!ingressSecret(),
    modes: MODES,
    providers: PROVIDERS,
    relay,
    devices: await devices(ctx.tenantId),
    sessions: await sessions(ctx.tenantId),
    readiness: await strongAuthReadiness(ctx.tenantId),
  };
}

export async function saveRemoteSettings(ctx: TenantContext, body: Record<string, unknown>) {
  const before = await settingsOf(ctx.tenantId);
  const allowed = [
    "mode",
    "provider",
    "relayHost",
    "relayPort",
    "tls",
    "requireStrongAuth",
    "requireDevice",
    "sessionHours",
  ];
  const asked = Object.fromEntries(Object.entries(body).filter(([k]) => allowed.includes(k)));
  if (typeof asked.mode === "string" && !["off", "lan", "away"].includes(asked.mode))
    throw new HttpError(400, "Choose Off, Same network only or Away from home");
  if (typeof asked.provider === "string" && !["frp", "vpn", "cloudflare"].includes(asked.provider))
    throw new HttpError(400, "Unknown way to connect");
  if (asked.sessionHours !== undefined) {
    const h = Number(asked.sessionHours);
    if (!Number.isInteger(h) || h < 1 || h > 168) throw new HttpError(400, "Remote sessions last 1 to 168 hours");
  }
  const next = cleanRemoteSettings({ ...before, ...asked });
  if (typeof asked.relayHost === "string" && asked.relayHost.trim() && !next.relayHost)
    throw new HttpError(400, "Enter the relay's host name or IP address, without https:// or a port");
  if (next.mode === "away") {
    if (!ingressSecret())
      throw new HttpError(
        400,
        "The remote entry is not installed on this server yet: set REMOTE_INGRESS_SECRET and start the remote profile (docs/remote-access.md).",
        "remote_not_installed",
      );
    if (next.provider === "frp" && !next.relayHost)
      throw new HttpError(400, "Enter the address of your relay (VPS) first");
  }
  const changed = (Object.keys(next) as (keyof RemoteSettings)[]).filter((k) => next[k] !== before[k]);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await setFeature(tx, ctx.tenantId, "remote", { ...next }, ctx.userId);
    if (changed.length)
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "remote.settings_change",
        detail: Object.fromEntries(changed.map((k) => [`remote_${k}`, next[k]])),
      });
  });
  clearRemoteCache();
  const configProblem = writeTunnelConfig(next, await tunnelSecrets(ctx));
  if (configProblem) ctx.log.warn("remote access: config not written", { error: configProblem });
  return { configProblem };
}

function qrSvg(text: string): string {
  const qr = qrcode(0, "M");
  qr.addData(text);
  qr.make();
  return qr.createSvgTag({ cellSize: 5, margin: 10, scalable: true });
}

/** Add a device: a one-time link (and QR code) that is shown once and works for 48 hours. */
export async function inviteDevice(ctx: TenantContext, body: { name?: unknown; email?: unknown }) {
  const s = await settingsOf(ctx.tenantId);
  if (s.mode === "off") throw new HttpError(400, "Turn remote access on (Same network only or Away from home) first");
  const name = String(body.name ?? "").trim();
  if (!name || name.length > 60) throw new HttpError(400, "Give the device a name (up to 60 characters)");
  const email = String(body.email ?? "")
    .trim()
    .toLowerCase();
  if (email) {
    const [m] = await db()
      .select({ id: member.id })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(and(eq(member.organizationId, ctx.tenantId), eq(user.email, email)));
    if (!m) throw new HttpError(400, `${email} is not a member here. Invite them in Users first.`);
  }
  const id = crypto.randomUUID();
  const code = newRemoteSecret();
  const inviteExpiresAt = new Date(Date.now() + INVITE_HOURS * 3_600_000);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.insert(remoteDevices).values({
      id,
      tenantId: ctx.tenantId,
      name,
      email: email || null,
      inviteHash: sha256(code),
      inviteExpiresAt,
      createdBy: ctx.userId,
    });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "remote.device_invite",
      targetType: "remote_device",
      targetId: id,
      detail: { device: name, ...(email ? { for: email } : {}) },
    });
  });
  const link = `${loadConfig().appUrl.replace(/\/$/, "")}/remote/join?code=${id}.${code}`;
  return { id, name, link, qrSvg: qrSvg(link), expiresAt: inviteExpiresAt };
}

const joinLimit = new SlidingLimit(10, 10 * 60_000);

/**
 * A device opens its link: the one-time code is swapped for the device cookie. No sign-in is needed (the person
 * signs in next); a wrong, used or expired code says the same thing.
 */
export async function joinDevice(
  tenantId: string,
  headers: Headers,
  codeIn: unknown,
): Promise<{ name: string; cookie: string }> {
  const remote = isRemoteRequest(headers);
  if (!joinLimit.take(remote ? remoteClientIp(headers) : "office"))
    throw new HttpError(429, "Too many tries. Wait 10 minutes and try again.");
  const s = await settingsOf(tenantId);
  if (s.mode === "off" || (remote && s.mode !== "away"))
    throw new HttpError(403, "This server can only be used from the office network.", "remote_off");
  const bad = new HttpError(
    400,
    "This link has been used already or has expired. Ask your administrator for a new one.",
  );
  const [id, code] = String(codeIn ?? "").split(".");
  if (!id || !code || id.length > 60 || code.length > 100) throw bad;
  const token = newRemoteSecret();
  const name = await withTenant(db(), tenantId, async (tx) => {
    const [d] = await tx
      .update(remoteDevices)
      .set({
        status: "active",
        tokenHash: sha256(token),
        inviteHash: null,
        joinedAt: new Date(),
        userAgent: (headers.get("user-agent") ?? "").slice(0, 300) || null,
        lastIp: remote ? remoteClientIp(headers) : null,
      })
      .where(
        and(
          eq(remoteDevices.tenantId, tenantId),
          eq(remoteDevices.id, id),
          eq(remoteDevices.status, "invited"),
          eq(remoteDevices.inviteHash, sha256(code)),
          gt(remoteDevices.inviteExpiresAt, new Date()),
        ),
      )
      .returning({ name: remoteDevices.name });
    if (!d) return null;
    await logActivity(tx, {
      tenantId,
      action: "remote.device_join",
      targetType: "remote_device",
      targetId: id,
      detail: {
        device: d.name,
        from: remote ? "outside" : "office",
        ...(remote ? { address: remoteClientIp(headers) } : {}),
      },
    });
    return d.name;
  });
  if (!name) throw bad;
  const secure = loadConfig().appUrl.startsWith("https://") ? "; Secure" : "";
  return {
    name,
    cookie: `${DEVICE_COOKIE}=${token}; Path=/; Max-Age=${400 * 86_400}; HttpOnly; SameSite=Lax${secure}`,
  };
}

/** Revoke a device (or cancel its unused link): its sessions end now and its cookie stops working. */
export async function revokeDevice(ctx: TenantContext, id: string) {
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [d] = await tx
      .update(remoteDevices)
      .set({ status: "revoked", revokedAt: new Date(), tokenHash: null, inviteHash: null })
      .where(and(eq(remoteDevices.tenantId, ctx.tenantId), eq(remoteDevices.id, id)))
      .returning({ name: remoteDevices.name });
    if (!d) return null;
    const rows = await tx
      .select({ sessionId: remoteSessions.sessionId })
      .from(remoteSessions)
      .where(and(eq(remoteSessions.tenantId, ctx.tenantId), eq(remoteSessions.deviceId, id)));
    return { name: d.name, sessionIds: rows.map((r) => r.sessionId) };
  });
  if (!out) throw new HttpError(404, "Not found");
  const ended = await endSessions(db(), ctx.tenantId, out.sessionIds);
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "remote.device_revoke",
      targetType: "remote_device",
      targetId: id,
      detail: { device: out.name, sessions_ended: ended },
    }),
  );
  return { ended };
}

/** Sign out every session that was signed in from outside. Office sessions are not touched. */
export async function revokeAllRemoteSessions(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ sessionId: remoteSessions.sessionId })
      .from(remoteSessions)
      .where(and(eq(remoteSessions.tenantId, ctx.tenantId), isNotNull(remoteSessions.sessionId))),
  );
  const ended = await endSessions(
    db(),
    ctx.tenantId,
    rows.map((r) => r.sessionId),
  );
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "remote.sessions_revoke_all",
      detail: { sessions_ended: ended },
    }),
  );
  return { ended };
}

export interface HealthStep {
  step: string;
  ok: boolean;
  detail: string;
}

async function getJson(url: string, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(8000), redirect: "manual" });
  return { status: res.status, body: await res.json().catch(() => null) };
}

/** Check each part of the path from outside to this server, in order; later steps still run when one fails. */
export async function remoteHealth(ctx: TenantContext): Promise<{ ok: boolean; steps: HealthStep[] }> {
  const s = await settingsOf(ctx.tenantId);
  const steps: HealthStep[] = [];
  const add = (step: string, ok: boolean, detail: string) => steps.push({ step, ok, detail });
  const appUrl = loadConfig().appUrl.replace(/\/$/, "");

  add(
    "Mode",
    s.mode === "away",
    s.mode === "away" ? "Away from home is on." : "Remote access is not set to Away from home.",
  );

  const needsPublicName = s.provider === "cloudflare" || (s.provider === "frp" && s.tls === "acme");
  const problem = needsPublicName ? publicAddressProblem(appUrl) : null;
  add("Address", !problem, problem ?? `People use ${appUrl} in the office and outside.`);

  add(
    "Remote entry",
    !!ingressSecret(),
    ingressSecret()
      ? "This server knows the remote entry's secret."
      : "REMOTE_INGRESS_SECRET is not set (at least 24 characters): requests from outside cannot be recognised.",
  );

  const secrets = await tunnelSecrets(ctx);
  const configProblem = writeTunnelConfig(s, secrets);
  add("Tunnel settings", !configProblem, configProblem ?? "Written for the remote profile.");

  if (s.provider === "frp") {
    const statusUrl = process.env.REMOTE_TUNNEL_STATUS_URL || "http://remote-tunnel:7400/api/status";
    try {
      const auth = `Basic ${Buffer.from(`inferazo:${secrets.statusPassword}`).toString("base64")}`;
      const r = await getJson(statusUrl, { authorization: auth });
      const proxies = ((r.body?.tcp ?? []) as { name?: string; status?: string; err?: string }[]).filter((p) =>
        p.name?.startsWith("inferazo-"),
      );
      const down = proxies.filter((p) => p.status !== "running");
      if (r.status !== 200) add("Tunnel", false, `The tunnel's status page answered ${r.status}.`);
      else if (!proxies.length) add("Tunnel", false, "The tunnel is running but has not connected to the relay yet.");
      else if (down.length)
        add("Tunnel", false, `Not connected to ${s.relayHost}: ${down.map((p) => p.err || p.status).join("; ")}`);
      else add("Tunnel", true, `Connected to the relay at ${s.relayHost}.`);
    } catch {
      add("Tunnel", false, "The tunnel is not running. Start it: docker compose --profile remote up -d");
    }
  } else if (s.provider === "cloudflare") {
    add("Tunnel", true, "Cloudflare Tunnel: its state is shown in your Cloudflare dashboard, not here.");
  } else {
    add("Tunnel", true, "Your own VPN: its state is shown in your VPN's admin, not here.");
  }

  const target = (process.env.REMOTE_HEALTH_URL || appUrl).replace(/\/$/, "");
  try {
    const r = await getJson(`${target}/api/remote/ping`);
    if (r.status === 200 && r.body?.remote === true)
      add("From outside", true, `${target} reaches this server through the remote entry.`);
    else if (r.status === 200 && r.body?.ok)
      add(
        "From outside",
        true,
        `From this server ${target} leads straight to the app (office DNS). Open it on a phone using mobile data to check the outside path.`,
      );
    else add("From outside", false, `${target} answered ${r.status}.`);
  } catch (e) {
    const cause = ((e as Error).cause as Error | undefined)?.message ?? (e as Error).message;
    add("From outside", false, `${target} did not answer from this server (${cause}).`);
  }
  return { ok: steps.every((x) => x.ok), steps };
}
