/**
 * Inferazo Connect, the web side (Settings → Permissions → Network): "Route Bot's traffic through this computer",
 * the person's connected computers (Devices), their "Allowed local addresses", pairing, device tokens and tunnel
 * tickets. The tunnels themselves end in the desk egress proxy (packages/desk/src/relay.ts); this process tells it,
 * per computer session, whose devices that desktop may go out through (applyRoute), and reads what was routed.
 *
 * Security (docs/guides/own-connection.md has the threat model):
 *   - pairing codes (15 minutes, one use) and device tokens are random; only their sha256 is stored;
 *   - a token is good for one device of one person in one workspace; removing the device revokes it and drops its
 *     tunnel at once; tickets for the tunnel live 60 s and are re-issued on every reconnect (and at least every 12 h),
 *     so a removed device, or a person who left the workspace, cannot reconnect;
 *   - a desktop goes out through a person's computer only when that person started the task (or the bot acts for
 *     them), switched routing on, and the device is theirs; the egress proxy checks user and workspace again;
 *   - the egress rules (allow-list, private addresses, budget) apply before the relay; the client refuses private
 *     destinations on its side too, except the person's own "Allowed local addresses", which go only through their
 *     computer and always ask the person first (open_local_address, a tool no review mode can wave through).
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { loadConfig } from "@inferazo/core";
import { computerSessions, connectDevices, logActivity, member, type Tx, userPrefs, withTenant } from "@inferazo/db";
import { cleanLocalList, matchLocal, parseLocalEntry, signLocalList } from "@inferazo/desk/local-addresses";
import { signTicket, ticketKey } from "@inferazo/desk/relay-protocol";
import { and, desc, eq, inArray, ne } from "drizzle-orm";
import type { TenantContext } from "./context";
import { deskEgress } from "./desk-egress";
import { runsHere } from "./features";
import { HttpError } from "./http";
import { db } from "./services";

const PAIR_MINUTES = 15;
const sha256 = (s: string) => createHash("sha256").update(s).digest("hex");
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
const unb64 = (s: string): Record<string, unknown> | null => {
  try {
    const j = JSON.parse(Buffer.from(s, "base64url").toString("utf8"));
    return j && typeof j === "object" ? j : null;
  } catch {
    return null;
  }
};
const sameHash = (a: string | null | undefined, b: string) =>
  !!a && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** Is it set up here: agent computers run and the desk egress proxy's token (which keys the tickets) is set. */
export function connectAvailable(): boolean {
  return runsHere("computers") && !!process.env.DESK_EGRESS_TOKEN;
}

async function egressCall(method: string, path: string, body?: unknown): Promise<any> {
  return deskEgress(method, path, body);
}

export interface TunnelInfo {
  deviceId: string;
  userId: string;
  tenantId: string;
  connectedAt: number;
  lastSeen: number;
  routed: number;
  active: number;
}

/** Tunnels up right now for this person (empty when the proxy cannot be asked). */
export async function onlineTunnels(tenantId: string, userId: string): Promise<TunnelInfo[]> {
  const r = await egressCall(
    "GET",
    `/__relay?tenant=${encodeURIComponent(tenantId)}&user=${encodeURIComponent(userId)}`,
  ).catch(() => null);
  return ((r?.tunnels ?? []) as TunnelInfo[]).filter((t) => t.tenantId === tenantId && t.userId === userId);
}

// ---------------------------------------------------------------------------------------------------------------
// Preferences (user_prefs.prefs.connect)

async function readConnect(tx: Tx, tenantId: string, userId: string): Promise<{ route: boolean; local: string[] }> {
  const [r] = await tx
    .select({ prefs: userPrefs.prefs })
    .from(userPrefs)
    .where(and(eq(userPrefs.tenantId, tenantId), eq(userPrefs.userId, userId)));
  const c = r?.prefs?.connect ?? {};
  return { route: c.route === true, local: cleanLocalList(c.local ?? []).entries };
}

async function writeConnect(tx: Tx, tenantId: string, userId: string, change: { route?: boolean; local?: string[] }) {
  const [r] = await tx
    .select({ prefs: userPrefs.prefs })
    .from(userPrefs)
    .where(and(eq(userPrefs.tenantId, tenantId), eq(userPrefs.userId, userId)));
  const prefs = { ...(r?.prefs ?? {}) };
  prefs.connect = { ...(prefs.connect ?? {}), ...change };
  await tx
    .insert(userPrefs)
    .values({ tenantId, userId, prefs })
    .onConflictDoUpdate({ target: [userPrefs.tenantId, userPrefs.userId], set: { prefs, updatedAt: new Date() } });
}

// ---------------------------------------------------------------------------------------------------------------
// Settings → Permissions → Network

export async function networkView(ctx: TenantContext) {
  const { rows, prefs } = await withTenant(db(), ctx.tenantId, async (tx) => ({
    rows: await tx
      .select()
      .from(connectDevices)
      .where(
        and(
          eq(connectDevices.tenantId, ctx.tenantId),
          eq(connectDevices.userId, ctx.userId),
          ne(connectDevices.status, "revoked"),
        ),
      )
      .orderBy(desc(connectDevices.createdAt)),
    prefs: await readConnect(tx, ctx.tenantId, ctx.userId),
  }));
  const live = await onlineTunnels(ctx.tenantId, ctx.userId);
  const now = Date.now();
  return {
    available: connectAvailable(),
    mode: loadConfig().mode,
    route: prefs.route,
    local: prefs.local,
    routed: live.reduce((n, t) => n + t.routed, 0),
    devices: rows
      .filter((d) => d.status === "active" || (d.codeExpiresAt?.getTime() ?? 0) > now)
      .map((d) => {
        const t = live.find((x) => x.deviceId === d.id);
        return {
          id: d.id,
          name: d.name,
          status: d.status as "pending" | "active",
          platform: d.platform,
          version: d.version,
          online: !!t,
          routed: t?.routed ?? 0,
          connectedAt: t ? new Date(t.connectedAt).toISOString() : null,
          lastSeenAt: t ? new Date().toISOString() : (d.lastSeenAt?.toISOString() ?? null),
          createdAt: d.createdAt.toISOString(),
        };
      }),
  };
}

export async function saveNetwork(ctx: TenantContext, body: { route?: unknown; local?: unknown }) {
  const change: { route?: boolean; local?: string[] } = {};
  if (body.route !== undefined) change.route = body.route === true;
  if (body.local !== undefined) {
    const { entries, problems } = cleanLocalList(body.local);
    if (problems.length) throw new HttpError(400, `Local addresses: ${problems.join("; ")}`, "invalid");
    change.local = entries;
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await writeConnect(tx, ctx.tenantId, ctx.userId, change);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "connect.settings",
      targetType: "user",
      targetId: ctx.userId,
      detail: {
        ...(change.route !== undefined ? { route: change.route } : {}),
        ...(change.local ? { local: change.local } : {}),
      },
    });
  });
  // Desktops running for this person right now follow the change at once.
  await reapplyRunning(ctx.tenantId, ctx.userId);
  return networkView(ctx);
}

async function reapplyRunning(tenantId: string, userId: string) {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ deskIp: computerSessions.deskIp })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, tenantId),
          eq(computerSessions.startedBy, userId),
          inArray(computerSessions.status, ["starting", "running", "paused", "waiting_approval", "waiting_person"]),
        ),
      ),
  );
  for (const r of rows) if (r.deskIp) await applyRoute(tenantId, userId, r.deskIp).catch(() => null);
}

/** "Connect this computer": a one-time code and the command to run on that computer. */
export async function startPairing(ctx: TenantContext, body: { name?: unknown }) {
  if (!connectAvailable()) throw new HttpError(409, "Bots' computers are not set up on this server", "unavailable");
  const id = crypto.randomUUID();
  const secret = randomBytes(24).toString("base64url");
  const code = `${b64({ t: ctx.tenantId, d: id })}.${secret}`;
  const expires = new Date(Date.now() + PAIR_MINUTES * 60_000);
  const name =
    String(body.name ?? "")
      .trim()
      .slice(0, 60) || "My computer";
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(connectDevices).values({
      id,
      tenantId: ctx.tenantId,
      userId: ctx.userId,
      name,
      status: "pending",
      codeHash: sha256(code),
      codeExpiresAt: expires,
    }),
  );
  const pair = `izp1.${b64({ a: loadConfig().appUrl, c: code })}`;
  return {
    id,
    code: pair,
    command: `inferazo-connect pair ${pair}`,
    expiresAt: expires.toISOString(),
  };
}

/** The client swaps its pairing code for a device token (shown to it once). */
export async function pairDevice(body: Record<string, unknown>, ip: string | null) {
  const code = String(body.code ?? "");
  const [head = "", secret = ""] = code.split(".");
  const ids = unb64(head);
  const tenantId = typeof ids?.t === "string" ? ids.t : "";
  const id = typeof ids?.d === "string" ? ids.d : "";
  if (!tenantId || !id || !secret) throw new HttpError(400, "That pairing code is not valid", "invalid");
  const token = `izd1.${b64({ t: tenantId, d: id })}.${randomBytes(32).toString("base64url")}`;
  const out = await withTenant(db(), tenantId, async (tx) => {
    const [d] = await tx
      .select()
      .from(connectDevices)
      .where(and(eq(connectDevices.tenantId, tenantId), eq(connectDevices.id, id)));
    if (
      !d ||
      d.status !== "pending" ||
      !sameHash(d.codeHash, sha256(code)) ||
      (d.codeExpiresAt?.getTime() ?? 0) < Date.now()
    )
      throw new HttpError(400, "That pairing code is not valid or has expired: make a new one in Settings", "invalid");
    const name = String(body.name ?? "")
      .trim()
      .slice(0, 60);
    const nameNow = d.name === "My computer" && name ? name : d.name;
    await tx
      .update(connectDevices)
      .set({
        status: "active",
        codeHash: null,
        codeExpiresAt: null,
        tokenHash: sha256(token),
        name: nameNow,
        platform: String(body.platform ?? "").slice(0, 40) || null,
        version: String(body.version ?? "").slice(0, 40) || null,
        pairedAt: new Date(),
        lastSeenAt: new Date(),
        lastIp: ip,
      })
      .where(and(eq(connectDevices.tenantId, tenantId), eq(connectDevices.id, id)));
    // Connecting a computer is the person's opt-in: routing goes on (they can switch it off).
    await writeConnect(tx, tenantId, d.userId, { route: true });
    await logActivity(tx, {
      tenantId,
      actorId: d.userId,
      action: "connect.device_added",
      targetType: "connect_device",
      targetId: id,
      detail: { name: nameNow, platform: String(body.platform ?? "").slice(0, 40) },
    });
    return { device: id, name: nameNow };
  });
  return { ...out, token };
}

/** The device behind a Bearer token, or a 401. The person must still be in the workspace. */
export async function deviceFromToken(header: string | null) {
  const token = /^Bearer (izd1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/.exec(header ?? "")?.[1];
  const ids = token ? unb64(token.split(".")[1] ?? "") : null;
  const tenantId = typeof ids?.t === "string" ? ids.t : "";
  const id = typeof ids?.d === "string" ? ids.d : "";
  if (!token || !tenantId || !id) throw new HttpError(401, "Not a device token", "unauthorised");
  const found = await withTenant(db(), tenantId, async (tx) => {
    const [d] = await tx
      .select()
      .from(connectDevices)
      .where(and(eq(connectDevices.tenantId, tenantId), eq(connectDevices.id, id)));
    if (!d || d.status !== "active" || !sameHash(d.tokenHash, sha256(token))) return null;
    const [m] = await tx
      .select({ id: member.id })
      .from(member)
      .where(and(eq(member.organizationId, tenantId), eq(member.userId, d.userId)));
    return m ? d : null;
  });
  if (!found) throw new HttpError(401, "This computer was removed or its token is no longer valid", "unauthorised");
  return found;
}

/** A 60-second tunnel ticket for the egress proxy, and the person's signed list of allowed local addresses. */
export async function issueTicket(header: string | null, body: { version?: unknown }, ip: string | null) {
  if (!connectAvailable()) throw new HttpError(409, "Bots' computers are not set up on this server", "unavailable");
  const d = await deviceFromToken(header);
  const prefs = await withTenant(db(), d.tenantId, async (tx) => {
    await tx
      .update(connectDevices)
      .set({ lastSeenAt: new Date(), lastIp: ip, version: String(body.version ?? d.version ?? "").slice(0, 40) })
      .where(and(eq(connectDevices.tenantId, d.tenantId), eq(connectDevices.id, d.id)));
    return readConnect(tx, d.tenantId, d.userId);
  });
  const key = ticketKey(process.env.DESK_EGRESS_TOKEN ?? "");
  return {
    ticket: signTicket(key, { d: d.id, u: d.userId, t: d.tenantId, n: d.name }),
    local: signLocalList(d.tokenHash ?? "", d.id, prefs.local),
    name: d.name,
  };
}

async function ownDevice(ctx: TenantContext, id: string) {
  const [d] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(connectDevices)
      .where(and(eq(connectDevices.tenantId, ctx.tenantId), eq(connectDevices.id, id))),
  );
  const admin = ctx.role === "owner" || ctx.role === "admin";
  if (!d || d.status === "revoked" || (d.userId !== ctx.userId && !admin)) throw new HttpError(404, "Not found");
  return d;
}

export async function renameDevice(ctx: TenantContext, id: string, body: { name?: unknown }) {
  const d = await ownDevice(ctx, id);
  const name = String(body.name ?? "")
    .trim()
    .slice(0, 60);
  if (!name) throw new HttpError(400, "Give the computer a name", "invalid");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(connectDevices)
      .set({ name })
      .where(and(eq(connectDevices.tenantId, ctx.tenantId), eq(connectDevices.id, d.id))),
  );
  return { ok: true, name };
}

/** Remove a device: its token stops working now and its tunnel is dropped. */
export async function removeDevice(ctx: TenantContext, id: string) {
  const d = await ownDevice(ctx, id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(connectDevices)
      .set({ status: "revoked", tokenHash: null, codeHash: null, revokedAt: new Date() })
      .where(and(eq(connectDevices.tenantId, ctx.tenantId), eq(connectDevices.id, d.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "connect.device_removed",
      targetType: "connect_device",
      targetId: d.id,
      detail: { name: d.name, owner: d.userId },
    });
  });
  const r = await egressCall(
    "DELETE",
    `/__relay?device=${encodeURIComponent(d.id)}&tenant=${encodeURIComponent(ctx.tenantId)}`,
  ).catch(() => null);
  await reapplyRunning(ctx.tenantId, d.userId);
  return { ok: true, disconnected: !!r?.dropped };
}

// ---------------------------------------------------------------------------------------------------------------
// Computer sessions

/** What a session's desktop gets: the person's route (when on and they have a device) and their local list. */
export async function routeFor(tenantId: string, userId: string) {
  return withTenant(db(), tenantId, async (tx) => {
    const prefs = await readConnect(tx, tenantId, userId);
    if (!prefs.route) return { route: null, local: [] as string[] };
    const devs = await tx
      .select({ id: connectDevices.id })
      .from(connectDevices)
      .where(
        and(
          eq(connectDevices.tenantId, tenantId),
          eq(connectDevices.userId, userId),
          eq(connectDevices.status, "active"),
        ),
      );
    if (!devs.length) return { route: null, local: [] as string[] };
    return { route: { tenantId, userId, devices: devs.map((d) => d.id) }, local: prefs.local };
  });
}

/**
 * Give a session's desktop its route (called after the desktop is registered with the egress proxy). Returns whether
 * a tunnel of this person is up right now. Never throws: without it the desktop simply uses the server's network.
 */
export async function applyRoute(tenantId: string, userId: string, deskIp: string): Promise<boolean> {
  if (!connectAvailable()) return false;
  try {
    const r = await routeFor(tenantId, userId);
    const out = await egressCall("PATCH", "/__desk", { ip: deskIp, route: r.route, local: r.local });
    return out?.routed === true;
  } catch {
    return false;
  }
}

const g = globalThis as unknown as { __izConnectNotice?: Map<string, number> };
const NOTICE_HOURS = 12;

/** Pure: whether to tell this chat that the bot browses from the server (once per chat per 12 hours). */
export function noticeDue(
  seen: Map<string, number>,
  roomId: string,
  wantsRoute: boolean,
  online: boolean,
  now = Date.now(),
): boolean {
  if (!wantsRoute || online) return false;
  const last = seen.get(roomId) ?? 0;
  if (now - last < NOTICE_HOURS * 3600_000) return false;
  seen.set(roomId, now);
  return true;
}

export const fallbackText = (onprem: boolean) =>
  `Your computer isn't connected, so I'm browsing from ${onprem ? "the server" : "our server"} — some sites may block or ask for checks.`;

/** The chat line for a computer task when the person wants routing but no computer of theirs is online, else null. */
export async function fallbackNotice(tenantId: string, userId: string, roomId: string): Promise<string | null> {
  if (!connectAvailable()) return null;
  const prefs = await withTenant(db(), tenantId, (tx) => readConnect(tx, tenantId, userId)).catch(() => null);
  if (!prefs?.route) return null;
  const online = (await onlineTunnels(tenantId, userId)).length > 0;
  g.__izConnectNotice ??= new Map();
  return noticeDue(g.__izConnectNotice, roomId, true, online) ? fallbackText(loadConfig().mode === "onprem") : null;
}

/** Pure: the routed hosts of a session from the egress events, host → connections (never paths or content). */
export function routedHosts(events: { device?: string; host?: string; kind?: string }[]): {
  devices: string[];
  hosts: Record<string, number>;
  connections: number;
} {
  const hosts: Record<string, number> = {};
  const devices = new Set<string>();
  let n = 0;
  for (const e of events) {
    if (e.kind !== "request" || !e.device || !e.host) continue;
    devices.add(e.device);
    hosts[e.host] = (hosts[e.host] ?? 0) + 1;
    n++;
  }
  return { devices: [...devices], hosts, connections: n };
}

/** At the end of a session: one activity entry with the hosts that went out through the person's computer. */
export async function logRouted(tenantId: string, sessionId: string, deskIp: string, since: number) {
  const r = await egressCall("GET", `/__events?ip=${encodeURIComponent(deskIp)}&since=${since}`).catch(() => null);
  const sum = routedHosts(r?.events ?? []);
  if (!sum.connections) return;
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: null,
      action: "computer.routed",
      targetType: "computer_session",
      targetId: sessionId,
      detail: { devices: sum.devices, connections: sum.connections, hosts: sum.hosts },
    }),
  ).catch(() => null);
}

// ---------------------------------------------------------------------------------------------------------------
// open_local_address (the desktop connector's tool; a person approved this call before it runs)

/**
 * Let this session's desktop open one listed local address, after the person said yes. Checked again here: the
 * address is on the list of the person who started the session, and their computer carries the session.
 */
export async function approveLocal(
  tenantId: string,
  sessionId: string,
  address: string,
): Promise<{ url: string; key: string }> {
  const raw = address
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "");
  const m = /^([a-z0-9.-]+)(?::(\d{1,5}))?(\/.*)?$/.exec(raw);
  if (!m?.[1]) throw new HttpError(400, "Give a local address like nas.local:5000");
  const host = m[1];
  const port = Number(m[2] ?? 80);
  const [s] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ startedBy: computerSessions.startedBy, deskIp: computerSessions.deskIp })
      .from(computerSessions)
      .where(and(eq(computerSessions.tenantId, tenantId), eq(computerSessions.id, sessionId))),
  );
  if (!s?.deskIp) throw new HttpError(409, "The computer is not running");
  const r = await routeFor(tenantId, s.startedBy);
  if (!r.route)
    throw new HttpError(
      409,
      "Local addresses open only through your connected computer (Settings → Permissions → Network)",
    );
  const entry = matchLocal(r.local, host, port);
  if (!entry) throw new HttpError(403, `${host}:${port} is not on your Allowed local addresses`);
  await egressCall("PATCH", "/__desk", { ip: s.deskIp, route: r.route, local: r.local }).catch(() => null);
  await egressCall("PATCH", "/__desk", { ip: s.deskIp, localApprove: `${host}:${port}` });
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, {
      tenantId,
      actorId: s.startedBy,
      action: "connect.local_opened",
      targetType: "computer_session",
      targetId: sessionId,
      detail: { address: `${host}:${port}`, entry: entry.text },
    }),
  );
  const scheme = port === 443 || port === 8443 || port === 5001 ? "https" : "http";
  return { url: `${scheme}://${host}${m[2] ? `:${port}` : ""}${m[3] ?? "/"}`, key: `${host}:${port}` };
}

/** Is this a well-formed entry (for the settings form's inline check). */
export const localProblem = (raw: string) => {
  const e = parseLocalEntry(raw);
  return typeof e === "string" ? e : null;
};
