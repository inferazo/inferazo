import type { SsoSettings } from "@inferazo/auth";
import { member, passkey, user, withTenant } from "@inferazo/db";
import { and, eq, inArray } from "drizzle-orm";
import { audit } from "@/lib/server/admin";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { getFeature, setFeature } from "@/lib/server/features";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import {
  cleanDomains,
  cleanSettings,
  discover,
  domainsTakenElsewhere,
  getProvider,
  removeProvider,
  saveProvider,
  ssoRedirectUri,
} from "@/lib/server/sso";

export const dynamic = "force-dynamic";

async function owners(tenantId: string) {
  return db()
    .select({ userId: user.id, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), eq(member.role, "owner")));
}

/** Owners and admins, and whether each has a passkey (for "Require a passkey or SSO for admins"). */
async function admins(tenantId: string) {
  const rows = await db()
    .select({ userId: user.id, email: user.email, role: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), inArray(member.role, ["owner", "admin"])));
  const keys = rows.length
    ? await db()
        .select({ userId: passkey.userId })
        .from(passkey)
        .where(
          inArray(
            passkey.userId,
            rows.map((r) => r.userId),
          ),
        )
    : [];
  const has = new Set(keys.map((k) => k.userId));
  return rows.map((r) => ({ ...r, hasPasskey: has.has(r.userId) }));
}

async function view(tenantId: string) {
  const p = await getProvider(tenantId);
  const settings = await withTenant(db(), tenantId, (tx) =>
    getFeature<SsoSettings & Record<string, unknown>>(tx, tenantId, "sso"),
  );
  return {
    redirectUri: ssoRedirectUri(),
    provider: p && {
      issuer: p.row.issuer,
      clientId: p.config.clientId,
      hasClientSecret: !!p.config.clientSecret,
      domains: p.row.domain.split(","),
      emailClaim: p.config.mapping?.email ?? "email",
      extraScopes: (p.config.scopes ?? []).filter((s) => !["openid", "email", "profile"].includes(s)),
    },
    settings: cleanSettings(settings.config),
    owners: await owners(tenantId),
    admins: await admins(tenantId),
  };
}

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  return json(await view(ctx.tenantId));
});

interface Body extends Partial<SsoSettings> {
  issuer?: string;
  clientId?: string;
  clientSecret?: string;
  domains?: string[] | string;
  emailClaim?: string;
  extraScopes?: string[] | string;
}

/** Save the provider (issuer, client id, secret, domains) and/or the workspace's SSO settings. */
export const PUT = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  const b = await readJson<Body>(req);
  const current = await getProvider(ctx.tenantId);
  let providerChanged = false;
  if (b.issuer !== undefined || b.clientId !== undefined || b.clientSecret || b.domains !== undefined) {
    const issuer = b.issuer ?? current?.row.issuer;
    const clientId = (b.clientId ?? current?.config.clientId ?? "").trim();
    const clientSecret = b.clientSecret || current?.config.clientSecret || "";
    if (!issuer) throw new HttpError(400, "Enter the issuer URL");
    if (!clientId || clientId.length > 300) throw new HttpError(400, "Enter the client (application) id");
    if (!clientSecret || clientSecret.length > 2000) throw new HttpError(400, "Enter the client secret");
    const domains = cleanDomains(b.domains ?? current?.row.domain);
    const taken = await domainsTakenElsewhere(ctx.tenantId, domains);
    if (taken.length) throw new HttpError(409, `${taken.join(", ")} already signs in to another workspace`);
    const emailClaim = String(b.emailClaim ?? current?.config.mapping?.email ?? "email").trim() || "email";
    if (!/^[A-Za-z0-9_:./-]{1,100}$/.test(emailClaim))
      throw new HttpError(400, "The email claim name has odd characters");
    const scopesIn =
      b.extraScopes ?? (current?.config.scopes ?? []).filter((s) => !["openid", "email", "profile"].includes(s));
    const extraScopes = (Array.isArray(scopesIn) ? scopesIn : String(scopesIn).split(/[\s,]+/))
      .map((s) => String(s).trim())
      .filter((s) => /^[\x21-\x7e]{1,100}$/.test(s));
    const settingsNow = await withTenant(db(), ctx.tenantId, (tx) =>
      getFeature<SsoSettings & Record<string, unknown>>(tx, ctx.tenantId, "sso"),
    );
    const groupsClaim = cleanSettings({ ...settingsNow.config, ...b }).groupsClaim ?? "groups";
    const doc = await discover(issuer);
    await saveProvider(
      ctx.tenantId,
      ctx.userId,
      { issuer, clientId, clientSecret, domains, emailClaim, groupsClaim, extraScopes },
      doc,
    );
    providerChanged = true;
  }
  const settingKeys = [
    "defaultRole",
    "groupsClaim",
    "groupRoles",
    "requireSso",
    "breakGlassUserId",
    "strongAuthForAdmins",
  ];
  const settingsChanged = settingKeys.some((k) => k in b);
  if (settingsChanged) {
    const cur = await withTenant(db(), ctx.tenantId, (tx) =>
      getFeature<SsoSettings & Record<string, unknown>>(tx, ctx.tenantId, "sso"),
    );
    const next = cleanSettings({ ...cur.config, ...b });
    if (next.requireSso || next.strongAuthForAdmins) {
      if (next.requireSso && !(await getProvider(ctx.tenantId)))
        throw new HttpError(400, "Set up the SSO provider first");
      const os = await owners(ctx.tenantId);
      if (!next.breakGlassUserId)
        next.breakGlassUserId = os.find((o) => o.userId === ctx.userId)?.userId ?? os[0]?.userId ?? null;
      if (!os.some((o) => o.userId === next.breakGlassUserId))
        throw new HttpError(400, "The break-glass account must be an owner of this workspace");
      // Turning on "passkey or SSO for admins" must not lock out the admin doing it.
      if (next.strongAuthForAdmins && !cur.config.strongAuthForAdmins && !(await getProvider(ctx.tenantId))) {
        const me = (await admins(ctx.tenantId)).find((a) => a.userId === ctx.userId);
        if (me && !me.hasPasskey && next.breakGlassUserId !== ctx.userId)
          throw new HttpError(400, "Add a passkey to your profile first, or set up single sign-on");
      }
    }
    await withTenant(db(), ctx.tenantId, (tx) => setFeature(tx, ctx.tenantId, "sso", { ...next }, ctx.userId));
    // The groups claim is also part of the provider's mapping.
    if (b.groupsClaim !== undefined && !providerChanged) {
      const p = await getProvider(ctx.tenantId);
      if (p?.config.clientSecret) {
        const doc = await discover(p.row.issuer);
        await saveProvider(
          ctx.tenantId,
          ctx.userId,
          {
            issuer: p.row.issuer,
            clientId: p.config.clientId ?? "",
            clientSecret: p.config.clientSecret,
            domains: p.row.domain.split(","),
            emailClaim: p.config.mapping?.email ?? "email",
            groupsClaim: next.groupsClaim ?? "groups",
            extraScopes: (p.config.scopes ?? []).filter((s) => !["openid", "email", "profile"].includes(s)),
          },
          doc,
        );
      }
    }
  }
  if (!providerChanged && !settingsChanged) throw new HttpError(400, "Nothing to change");
  const out = await view(ctx.tenantId);
  await audit(ctx, "admin.sso_change", "tenant", ctx.tenantId, {
    issuer: out.provider?.issuer,
    domains: out.provider?.domains,
    requireSso: out.settings.requireSso,
    strongAuthForAdmins: out.settings.strongAuthForAdmins,
    defaultRole: out.settings.defaultRole,
    groupMappings: out.settings.groupRoles?.length ?? 0,
    ...(b.clientSecret ? { secret: "client secret replaced" } : {}),
  });
  return json(out);
});

export const DELETE = handle(async (req) => {
  const ctx = await requireTenant(req, ADMIN_ROLES);
  await removeProvider(ctx.tenantId);
  await withTenant(db(), ctx.tenantId, (tx) => setFeature(tx, ctx.tenantId, "sso", { requireSso: false }, ctx.userId));
  await audit(ctx, "admin.sso_remove", "tenant", ctx.tenantId, {});
  return json(await view(ctx.tenantId));
});
