import {
  checkRemoteSession,
  getAuth,
  installTenant,
  isRemoteRequest,
  ROLES,
  type Role,
  remoteSettings,
} from "@inferazo/auth";
import { loadConfig, tenantLogger } from "@inferazo/core";
import { getDb, member, organization, type SpaceRow, setRequestSpace, spacesOfUser, withTenant } from "@inferazo/db";
import { asc, eq } from "drizzle-orm";
import { HttpError } from "./http";

export interface TenantContext {
  tenantId: string;
  tenantName: string;
  userId: string;
  email: string;
  name: string;
  role: Role;
  log: ReturnType<typeof tenantLogger>;
  /** The space this request works in (spaces-schema.ts); null when the person is in no space of this workspace. */
  spaceId?: string | null;
}

/**
 * The name a person's chat messages carry: the name they set on their Profile, else the part of their email before
 * the @ (and before any +tag). Until 21 Dec 2026 messages carried the whole email address, so every room, approval and
 * screenshot showed it.
 */
export function personName(p: { name?: string | null; email: string }): string {
  const n = (p.name ?? "").trim();
  if (n) return n;
  return p.email.split("@")[0]!.split("+")[0]! || p.email;
}

/** The cookie holding the space a person last switched to (per browser). Ignored unless they are a member of it. */
export const SPACE_COOKIE = "iz_space";

function cookieValue(headers: Headers, name: string): string | null {
  for (const part of (headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return decodeURIComponent(v.join("="));
  }
  return null;
}

/** The person's spaces and the one this request works in: the cookie's if they are a member, else General/first. */
export async function resolveSpace(
  headers: Headers,
  tenantId: string,
  userId: string,
): Promise<{ spaces: SpaceRow[]; current: SpaceRow | null }> {
  const mine = await withTenant(getDb(loadConfig().databaseUrl), tenantId, (tx) => spacesOfUser(tx, tenantId, userId));
  const want = headers.get("x-inferazo-space") ?? cookieValue(headers, SPACE_COOKIE);
  return { spaces: mine, current: mine.find((s) => s.id === want) ?? mine[0] ?? null };
}

/**
 * The signed-in session of a request, or null. A request that came through the remote entry (from outside the
 * office) is refused unless remote access is set to "Away from home"; a remote session past its (shorter) end, or an
 * office session presented from outside, is ended and counts as signed out (packages/auth/src/remote.ts).
 */
export async function getSession(headers: Headers) {
  const remote = isRemoteRequest(headers);
  const db = remote ? getDb(loadConfig().databaseUrl) : null;
  if (db) {
    const t = await installTenant(db);
    if (!t || (await remoteSettings(db, t)).mode !== "away")
      throw new HttpError(403, "This server can only be used from the office network.", "remote_off");
  }
  const s = await getAuth().api.getSession({ headers });
  if (!s) return s;
  const state = await checkRemoteSession(db ?? getDb(loadConfig().databaseUrl), headers, s.session);
  if (state === "off") throw new HttpError(403, "This server can only be used from the office network.", "remote_off");
  return state === "ended" ? null : s;
}

/**
 * The only way a route learns its tenant: from the signed-in session's active organization, confirmed
 * against the member table. Request bodies and URLs never choose the tenant.
 */
export async function requireTenant(req: Request | Headers, roles?: readonly Role[]): Promise<TenantContext> {
  const headers = req instanceof Headers ? req : req.headers;
  const s = await getSession(headers);
  if (!s) throw new HttpError(401, "Sign in first", "unauthenticated");
  const db = getDb(loadConfig().databaseUrl);
  const memberships = await db
    .select({ orgId: member.organizationId, role: member.role, name: organization.name })
    .from(member)
    .innerJoin(organization, eq(organization.id, member.organizationId))
    .where(eq(member.userId, s.user.id))
    .orderBy(asc(member.createdAt));
  // The session's active workspace if the user is (still) a member of it, else their first workspace.
  const active = s.session.activeOrganizationId;
  const m = memberships.find((x) => x.orgId === active) ?? memberships[0];
  if (!m) throw new HttpError(403, "Create or join a workspace first", "no_tenant");
  const tenantId = m.orgId;
  const role = (ROLES as readonly string[]).includes(m.role) ? (m.role as Role) : "member";
  if (roles && !roles.includes(role)) throw new HttpError(403, "Only workspace admins can do this", "forbidden");
  // Every database transaction of this request from here on sees only the current space (RLS on app.space_ids).
  const { current } = await resolveSpace(headers, tenantId, s.user.id);
  setRequestSpace(current?.id ?? null);
  return {
    spaceId: current?.id ?? null,
    tenantId,
    tenantName: m.name,
    userId: s.user.id,
    email: s.user.email,
    name: s.user.name,
    role,
    log: tenantLogger(tenantId),
  };
}

export const ADMIN_ROLES = ["owner", "admin"] as const satisfies readonly Role[];
