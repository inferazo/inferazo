import { clearSsoCache, type SsoRole, type SsoSettings, ssoProviderIdFor } from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import { ssoProvider } from "@inferazo/db";
import { assertAllowedHost } from "@inferazo/gateway";
import { eq } from "drizzle-orm";
import { HttpError } from "./http";
import { db } from "./services";

/** The one redirect URI every workspace registers at its identity provider. */
export function ssoRedirectUri(): string {
  return `${loadConfig().appUrl}/api/auth/sso/callback`;
}

/** Free-mail domains a hosted-trial workspace may not claim for SSO (they are nobody's company). */
const PUBLIC_MAIL = new Set([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "icloud.com",
  "me.com",
  "aol.com",
  "proton.me",
  "protonmail.com",
  "gmx.com",
  "mail.com",
  "yandex.com",
  "zoho.com",
]);

export interface OidcConfig {
  issuer: string;
  clientId: string;
  clientSecret: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  tokenEndpointAuthentication: "client_secret_basic" | "client_secret_post";
  jwksEndpoint: string;
  discoveryEndpoint: string;
  pkce: boolean;
  scopes: string[];
  mapping: { email: string; name: string; extraFields: { groups: string } };
  overrideUserInfo: boolean;
}

export interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  token_endpoint_auth_methods_supported?: string[];
}

function normIssuer(v: string): string {
  return v.replace(/\/+$/, "");
}

async function checkHost(url: string) {
  const u = new URL(url);
  if (u.protocol !== "https:" && !(loadConfig().mode === "onprem" || process.env.SSO_ALLOW_HTTP === "1"))
    throw new HttpError(400, `${u.origin} must use https`);
  await assertAllowedHost(u.hostname.replace(/^\[|\]$/g, ""), loadConfig().mode).catch((e) => {
    throw new HttpError(400, (e as Error).message);
  });
}

/** Reads the provider's OpenID configuration and checks it names the same issuer. */
export async function discover(issuerIn: string): Promise<Discovery> {
  let issuer: string;
  try {
    issuer = normIssuer(new URL(issuerIn.trim()).toString());
  } catch {
    throw new HttpError(400, "The issuer must be a full URL, like https://login.microsoftonline.com/<tenant>/v2.0");
  }
  await checkHost(issuer);
  const url = `${issuer}/.well-known/openid-configuration`;
  let doc: Discovery;
  try {
    const r = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    if (!r.ok) throw new Error(`answered ${r.status}`);
    doc = (await r.json()) as Discovery;
  } catch (e) {
    throw new HttpError(400, `Could not read ${url}: ${(e as Error).message}`);
  }
  if (normIssuer(doc.issuer ?? "") !== issuer)
    throw new HttpError(400, `The provider calls itself ${doc.issuer}, not ${issuer}. Use its issuer exactly.`);
  for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
    if (!doc[k]) throw new HttpError(400, `The provider's configuration has no ${k}`);
    await checkHost(doc[k]);
  }
  return doc;
}

export function cleanDomains(v: unknown): string[] {
  const list = (Array.isArray(v) ? v : String(v ?? "").split(/[,\s]+/))
    .map((d) => String(d).trim().toLowerCase().replace(/^@/, ""))
    .filter(Boolean);
  if (list.length === 0) throw new HttpError(400, "Add at least one email domain, like example.com");
  for (const d of list)
    if (!/^(?=.{1,253}$)([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z][a-z0-9-]{0,62}$/.test(d))
      throw new HttpError(400, `${d} is not a domain`);
  if (loadConfig().mode === "saas") {
    const pub = list.find((d) => PUBLIC_MAIL.has(d));
    if (pub) throw new HttpError(400, `${pub} is a public email service; use your company's own domain`);
  }
  return [...new Set(list)];
}

export function cleanSettings(b: Partial<SsoSettings>): SsoSettings {
  const role = (r: unknown): SsoRole => (r === "admin" ? "admin" : "member");
  const groupRoles = (Array.isArray(b.groupRoles) ? b.groupRoles : [])
    .map((m) => ({ group: String(m?.group ?? "").trim(), role: role(m?.role) }))
    .filter((m) => m.group);
  if (groupRoles.length > 100) throw new HttpError(400, "At most 100 group mappings");
  const claim = String(b.groupsClaim ?? "groups").trim() || "groups";
  if (!/^[A-Za-z0-9_:./-]{1,100}$/.test(claim)) throw new HttpError(400, "The groups claim name has odd characters");
  return {
    defaultRole: role(b.defaultRole),
    groupsClaim: claim,
    groupRoles,
    requireSso: !!b.requireSso,
    breakGlassUserId: b.breakGlassUserId ?? null,
    strongAuthForAdmins: !!b.strongAuthForAdmins,
  };
}

/** Domains already used by another workspace's provider (each domain signs in to one workspace). */
export async function domainsTakenElsewhere(tenantId: string, domains: string[]): Promise<string[]> {
  const rows = await db().select({ org: ssoProvider.organizationId, domain: ssoProvider.domain }).from(ssoProvider);
  const taken = new Set(
    rows.filter((r) => r.org !== tenantId).flatMap((r) => r.domain.split(",").map((d) => d.trim().toLowerCase())),
  );
  return domains.filter((d) => taken.has(d));
}

export async function getProvider(tenantId: string) {
  const [r] = await db().select().from(ssoProvider).where(eq(ssoProvider.organizationId, tenantId));
  if (!r) return null;
  const c = JSON.parse(r.oidcConfig ?? "{}") as Partial<OidcConfig>;
  return { row: r, config: c };
}

export async function saveProvider(
  tenantId: string,
  userId: string,
  o: {
    issuer: string;
    clientId: string;
    clientSecret: string;
    domains: string[];
    emailClaim: string;
    groupsClaim: string;
    extraScopes: string[];
  },
  doc: Discovery,
) {
  const methods = doc.token_endpoint_auth_methods_supported ?? ["client_secret_basic"];
  const config: OidcConfig = {
    issuer: normIssuer(doc.issuer),
    clientId: o.clientId,
    clientSecret: o.clientSecret,
    authorizationEndpoint: doc.authorization_endpoint,
    tokenEndpoint: doc.token_endpoint,
    tokenEndpointAuthentication: methods.includes("client_secret_basic") ? "client_secret_basic" : "client_secret_post",
    jwksEndpoint: doc.jwks_uri,
    discoveryEndpoint: `${normIssuer(doc.issuer)}/.well-known/openid-configuration`,
    pkce: true,
    // No userinfo endpoint on purpose: the person's email and groups come from the signed ID token.
    scopes: [...new Set(["openid", "email", "profile", ...o.extraScopes])],
    mapping: { email: o.emailClaim, name: "name", extraFields: { groups: o.groupsClaim } },
    overrideUserInfo: false,
  };
  const providerId = ssoProviderIdFor(tenantId);
  const values = {
    issuer: config.issuer,
    oidcConfig: JSON.stringify(config),
    domain: o.domains.join(","),
    userId,
  };
  await db()
    .insert(ssoProvider)
    .values({ id: crypto.randomUUID(), providerId, organizationId: tenantId, ...values })
    .onConflictDoUpdate({ target: ssoProvider.organizationId, set: values });
  clearSsoCache();
}

export async function removeProvider(tenantId: string) {
  await db().delete(ssoProvider).where(eq(ssoProvider.organizationId, tenantId));
  clearSsoCache();
}

export interface TestStep {
  step: string;
  ok: boolean;
  detail: string;
}

/**
 * "Test sign-in" without signing anyone in: the configuration is readable and names the same issuer, the signing
 * keys are there, and the client id and secret are accepted (a token request with a made-up code must fail with
 * invalid_grant, not invalid_client). The full round trip is then one click on "Sign in with SSO" in a private window.
 */
export async function testProvider(tenantId: string): Promise<TestStep[]> {
  const p = await getProvider(tenantId);
  if (!p) throw new HttpError(400, "Save the provider first");
  const steps: TestStep[] = [];
  let doc: Discovery;
  try {
    doc = await discover(p.row.issuer);
    steps.push({ step: "Configuration", ok: true, detail: `Read ${p.row.issuer}/.well-known/openid-configuration` });
  } catch (e) {
    steps.push({ step: "Configuration", ok: false, detail: (e as Error).message });
    return steps;
  }
  try {
    const r = await fetch(doc.jwks_uri, { redirect: "manual", signal: AbortSignal.timeout(10_000) });
    const keys = ((await r.json()) as { keys?: unknown[] }).keys ?? [];
    steps.push({ step: "Signing keys", ok: keys.length > 0, detail: `${keys.length} key(s) at ${doc.jwks_uri}` });
  } catch (e) {
    steps.push({ step: "Signing keys", ok: false, detail: (e as Error).message });
  }
  const c = p.config;
  try {
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code: "inferazo-connection-test",
      redirect_uri: ssoRedirectUri(),
      code_verifier: "inferazo-connection-test-inferazo-connection-test-0123456789",
    });
    const headers: Record<string, string> = {
      "content-type": "application/x-www-form-urlencoded",
      accept: "application/json",
    };
    if (c.tokenEndpointAuthentication === "client_secret_post") {
      body.set("client_id", c.clientId ?? "");
      body.set("client_secret", c.clientSecret ?? "");
    } else {
      headers.authorization = `Basic ${Buffer.from(
        `${encodeURIComponent(c.clientId ?? "")}:${encodeURIComponent(c.clientSecret ?? "")}`,
      ).toString("base64")}`;
    }
    const r = await fetch(doc.token_endpoint, {
      method: "POST",
      headers,
      body,
      redirect: "manual",
      signal: AbortSignal.timeout(10_000),
    });
    const j = (await r.json().catch(() => ({}))) as { error?: string; error_description?: string };
    const clientOk = j.error !== "invalid_client" && j.error !== "unauthorized_client" && r.status !== 401;
    steps.push({
      step: "Client id and secret",
      ok: clientOk,
      detail: clientOk
        ? "Accepted by the provider"
        : `Refused: ${j.error ?? r.status}${j.error_description ? ` (${j.error_description.slice(0, 160)})` : ""}`,
    });
  } catch (e) {
    steps.push({ step: "Client id and secret", ok: false, detail: (e as Error).message });
  }
  return steps;
}
