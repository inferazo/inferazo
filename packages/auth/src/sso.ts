/**
 * Single sign-on (OIDC: Microsoft Entra ID, Okta, any OIDC provider) per workspace, on @better-auth/sso.
 *
 * Each workspace has at most one provider (sso_provider, written by its admins through /api/settings/sso) and its
 * settings in feature_settings("sso"): the default role for people signing in the first time, how the ID token's
 * groups claim maps to roles, and "Require SSO" (then magic links work only for one break-glass owner).
 */
import { log } from "@inferazo/core";
import { type Db, featureSettings, logActivity, member, scimUsers, ssoProvider, user, withTenant } from "@inferazo/db";
import { APIError } from "better-auth/api";
import { and, eq } from "drizzle-orm";

export type SsoRole = "member" | "admin";

export interface SsoSettings {
  requireSso?: boolean;
  /** The one owner who may still sign in with a magic link when SSO is required. */
  breakGlassUserId?: string | null;
  defaultRole?: SsoRole;
  /** Claim holding the groups (Entra: "groups" = group object ids; Okta: "groups" = group names). */
  groupsClaim?: string;
  groupRoles?: { group: string; role: SsoRole }[];
  /** Owners and admins must sign in with a passkey or SSO (not a magic link), break-glass owner excepted. */
  strongAuthForAdmins?: boolean;
}

/** One provider per workspace; its id is fixed by the workspace id. */
export function ssoProviderIdFor(tenantId: string): string {
  return `sso-${tenantId}`;
}

export function tenantOfProviderId(providerId: string): string | null {
  return providerId.startsWith("sso-") ? providerId.slice(4) : null;
}

/** Groups from a claim value: an array of strings, or one string (comma- or space-separated). */
export function groupsOf(v: unknown): string[] {
  if (Array.isArray(v)) return v.filter((x): x is string => typeof x === "string");
  if (typeof v === "string") return v.split(/[,\s]+/).filter(Boolean);
  return [];
}

/** Highest role any of the person's groups maps to; the default role when none matches. */
export function roleFromGroups(groups: string[], s: SsoSettings): SsoRole {
  const have = new Set(groups.map((g) => g.toLowerCase()));
  const mapped = (s.groupRoles ?? []).filter((m) => have.has(m.group.toLowerCase())).map((m) => m.role);
  if (mapped.includes("admin")) return "admin";
  if (mapped.includes("member")) return "member";
  return s.defaultRole === "admin" ? "admin" : "member";
}

export async function ssoSettings(db: Db, tenantId: string): Promise<SsoSettings> {
  const [r] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ config: featureSettings.config })
      .from(featureSettings)
      .where(and(eq(featureSettings.tenantId, tenantId), eq(featureSettings.feature, "sso"))),
  );
  return (r?.config ?? {}) as SsoSettings;
}

/**
 * Why this person may not sign in with a magic link (null = they may): a workspace of theirs requires SSO and they
 * are not its break-glass owner, or it requires a passkey or SSO for admins and they are one.
 */
export async function magicLinkRefusal(db: Db, userId: string): Promise<string | null> {
  return weakSignInRefusal(db, userId, "an email link");
}

/**
 * Email links, passwords and Google sign-in follow the same workspace rules: refused where the workspace requires
 * SSO, and for its admins where it asks admins for strong sign-in (passkey or SSO). `what` names the method.
 */
export async function weakSignInRefusal(
  db: Db,
  userId: string,
  what: "an email link" | "a password" | "Google",
): Promise<string | null> {
  const ms = await db
    .select({ orgId: member.organizationId, role: member.role })
    .from(member)
    .where(eq(member.userId, userId));
  for (const m of ms) {
    const s = await ssoSettings(db, m.orgId);
    if (s.breakGlassUserId === userId) continue;
    if (s.requireSso) return "Your workspace signs in with single sign-on. Use Sign in with SSO.";
    if (s.strongAuthForAdmins && (m.role === "owner" || m.role === "admin"))
      return `Admins of your workspace sign in with a passkey or single sign-on, not ${what}.`;
  }
  return null;
}

/** Why this person may not sign in with a passkey (null = they may): a workspace of theirs requires SSO. */
export async function passkeyRefusal(db: Db, userId: string): Promise<string | null> {
  const ms = await db.select({ orgId: member.organizationId }).from(member).where(eq(member.userId, userId));
  for (const m of ms) {
    const s = await ssoSettings(db, m.orgId);
    if (s.breakGlassUserId === userId) continue;
    if (s.requireSso) return "Your workspace signs in with single sign-on. Use Sign in with SSO.";
  }
  return null;
}

export async function magicLinkRefusalForEmail(db: Db, email: string): Promise<string | null> {
  const [u] = await db.select({ id: user.id }).from(user).where(eq(user.email, email.toLowerCase()));
  return u ? magicLinkRefusal(db, u.id) : null;
}

/**
 * After every SSO sign-in: just-in-time membership of the provider's workspace with the role its groups give
 * (default role otherwise), the role kept in step with the groups on later sign-ins (owners are never changed), and
 * the sign-in logged.
 */
export async function provisionSsoMember(
  db: Db,
  o: { userId: string; email: string; providerId: string; claims: Record<string, unknown> },
): Promise<{ tenantId: string; role: string; joined: boolean } | null> {
  const tenantId = tenantOfProviderId(o.providerId);
  if (!tenantId) return null;
  const s = await ssoSettings(db, tenantId);
  // Deactivated through SCIM in this workspace: SSO must not bring them back in.
  const [su] = await withTenant(db, tenantId, (tx) =>
    tx
      .select({ active: scimUsers.active })
      .from(scimUsers)
      .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.userId, o.userId))),
  );
  if (su && !su.active)
    throw new APIError("FORBIDDEN", { message: "Your account was deactivated by your organisation." });
  // The provider's mapping copies the configured groups claim into userInfo.groups (see /api/settings/sso).
  const groups = groupsOf(o.claims.groups);
  const role = roleFromGroups(groups, s);
  const [m] = await db
    .select({ id: member.id, role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, tenantId), eq(member.userId, o.userId)));
  let joined = false;
  let finalRole = role as string;
  if (!m) {
    await db
      .insert(member)
      .values({ id: crypto.randomUUID(), organizationId: tenantId, userId: o.userId, role, createdAt: new Date() });
    joined = true;
  } else if (m.role !== "owner" && m.role !== role && (s.groupRoles?.length ?? 0) > 0) {
    await db.update(member).set({ role }).where(eq(member.id, m.id));
    await withTenant(db, tenantId, (tx) =>
      logActivity(tx, {
        tenantId,
        actorId: o.userId,
        actorEmail: o.email,
        action: "auth.sso_role_change",
        targetType: "user",
        targetId: o.userId,
        detail: { from: m.role, to: role },
      }),
    );
  } else finalRole = m.role;
  await withTenant(db, tenantId, async (tx) => {
    if (joined)
      await logActivity(tx, {
        tenantId,
        actorId: o.userId,
        actorEmail: o.email,
        action: "member.join",
        targetType: "user",
        targetId: o.userId,
        detail: { role, via: "sso" },
      });
    await logActivity(tx, {
      tenantId,
      actorId: o.userId,
      actorEmail: o.email,
      action: "auth.sign_in",
      detail: { method: "sso" },
    });
  });
  log.info("sso sign-in", { tenant_id: tenantId, user_id: o.userId, joined });
  return { tenantId, role: finalRole, joined };
}

// ---- trusted origins and providers (cached briefly; a save in this process clears the cache) ----

let cache: { at: number; origins: string[]; providers: string[] } | null = null;

export function clearSsoCache() {
  cache = null;
}

export async function ssoTrust(db: Db): Promise<{ origins: string[]; providers: string[] }> {
  if (cache && Date.now() - cache.at < 30_000) return cache;
  const rows = await db.select({ providerId: ssoProvider.providerId, oidc: ssoProvider.oidcConfig }).from(ssoProvider);
  const origins = new Set<string>();
  for (const r of rows) {
    try {
      const c = JSON.parse(r.oidc ?? "{}") as Record<string, string | undefined>;
      for (const k of [
        "issuer",
        "authorizationEndpoint",
        "tokenEndpoint",
        "jwksEndpoint",
        "userInfoEndpoint",
        "discoveryEndpoint",
      ]) {
        const v = c[k];
        if (v) origins.add(new URL(v).origin);
      }
    } catch {}
  }
  cache = { at: Date.now(), origins: [...origins], providers: rows.map((r) => r.providerId) };
  return cache;
}
