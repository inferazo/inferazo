import { createHash, randomBytes } from "node:crypto";

/**
 * Own-key OAuth: the office registers its own app at Google, Microsoft, HubSpot or Salesforce and pastes the client
 * id and secret into the wizard. Sign-in goes from the provider straight to this server's callback; tokens stay
 * here, encrypted. Endpoints can be pointed elsewhere for tests (GOOGLE_ACCOUNTS_BASE, GOOGLE_OAUTH_TOKEN_URL,
 * GOOGLE_API_BASE, MS_LOGIN_BASE, MS_GRAPH_BASE, HUBSPOT_APP_BASE, HUBSPOT_API_BASE, SALESFORCE_LOGIN_BASE);
 * production uses the providers' real addresses.
 */
export type OAuthProvider = "google" | "microsoft" | "hubspot" | "salesforce";
export const OAUTH_PROVIDERS: OAuthProvider[] = ["google", "microsoft", "hubspot", "salesforce"];
export const OAUTH_PROVIDER_LABEL: Record<OAuthProvider, string> = {
  google: "Google",
  microsoft: "Microsoft",
  hubspot: "HubSpot",
  salesforce: "Salesforce",
};
export const isOAuthProvider = (p: unknown): p is OAuthProvider =>
  typeof p === "string" && (OAUTH_PROVIDERS as string[]).includes(p);

export interface Endpoints {
  googleAuth: string;
  googleToken: string;
  googleApi: string;
  msLogin: string;
  msGraph: string;
  /** HubSpot's sign-in page (app.hubspot.com) and its API (api.hubapi.com, also the token endpoint). */
  hubspotApp: string;
  hubspotApi: string;
  /** Tests only: replaces https://<the app's Salesforce login host> for sign-in and tokens. */
  salesforceLogin?: string;
  /** Tests only: an instance URL Salesforce may hand back that is not on salesforce.com. */
  salesforceTestHost?: string;
}

export function endpoints(env: Record<string, string | undefined> = process.env): Endpoints {
  const strip = (s: string) => s.replace(/\/+$/, "");
  return {
    googleAuth: `${strip(env.GOOGLE_ACCOUNTS_BASE ?? "https://accounts.google.com")}/o/oauth2/v2/auth`,
    googleToken: env.GOOGLE_OAUTH_TOKEN_URL ?? "https://oauth2.googleapis.com/token",
    googleApi: strip(env.GOOGLE_API_BASE ?? "https://www.googleapis.com"),
    msLogin: strip(env.MS_LOGIN_BASE ?? "https://login.microsoftonline.com"),
    msGraph: strip(env.MS_GRAPH_BASE ?? "https://graph.microsoft.com/v1.0"),
    hubspotApp: strip(env.HUBSPOT_APP_BASE ?? "https://app.hubspot.com"),
    hubspotApi: strip(env.HUBSPOT_API_BASE ?? "https://api.hubapi.com"),
    ...(env.SALESFORCE_LOGIN_BASE ? { salesforceLogin: strip(env.SALESFORCE_LOGIN_BASE) } : {}),
    ...(env.SALESFORCE_LOGIN_BASE ? { salesforceTestHost: new URL(env.SALESFORCE_LOGIN_BASE).host } : {}),
  };
}

export interface OAuthApp {
  provider: OAuthProvider;
  clientId: string;
  clientSecret: string;
  /**
   * Microsoft: the Entra directory (tenant) id; single-tenant apps sign in only that directory's accounts.
   * Salesforce: the login host (login.salesforce.com, test.salesforce.com or the org's My Domain).
   */
  directoryId?: string | null;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken?: string;
  /** epoch ms */
  expiresAt: number;
  scope?: string;
  /** Salesforce: the org's API address (instance_url), returned with every token. */
  instanceUrl?: string;
}

/** What a connector asks for its bearer token: a refreshed OAuth sign-in, or a token an admin pasted. */
export interface AccessTokens {
  get(): Promise<string>;
  /** Salesforce: where the org's API is (from the token response). */
  instanceUrl?(): string | undefined;
}

/** A token pasted by an admin (a HubSpot private app's token): never refreshed. */
export function staticToken(token: string): AccessTokens {
  return { get: async () => token };
}

/** Salesforce login host: login.salesforce.com, test.salesforce.com or a My Domain (…my.salesforce.com). */
export function salesforceHost(site: string | null | undefined): string {
  const h = (site ?? "").trim().toLowerCase() || "login.salesforce.com";
  if (!/^[a-z0-9-]+(\.[a-z0-9-]+)*\.(salesforce|force)\.com$/.test(h))
    throw new Error("Salesforce login host must be login.salesforce.com, test.salesforce.com or your My Domain");
  return h;
}

function salesforceBase(e: Endpoints, app: OAuthApp): string {
  return e.salesforceLogin ?? `https://${salesforceHost(app.directoryId)}`;
}

/** An instance URL from Salesforce must be https on salesforce.com / force.com (or the test stand-in). */
export function checkInstanceUrl(raw: unknown, e: Endpoints): string {
  const u = new URL(String(raw ?? ""));
  if (e.salesforceTestHost && u.host === e.salesforceTestHost) return u.origin;
  if (u.protocol !== "https:" || !/\.(salesforce|force)\.com$/.test(u.hostname))
    throw new Error("Salesforce gave an unexpected instance address");
  return u.origin;
}

export function pkce(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

function msBase(e: Endpoints, app: OAuthApp): string {
  const dir = app.directoryId?.trim() || "organizations";
  if (!/^[A-Za-z0-9.-]{1,100}$/.test(dir)) throw new Error("Directory (tenant) ID looks wrong");
  return `${e.msLogin}/${dir}/oauth2/v2.0`;
}

export function authorizeUrl(
  app: OAuthApp,
  o: { redirectUri: string; scopes: string[]; state: string; challenge: string; loginHint?: string },
  e: Endpoints = endpoints(),
): string {
  const p = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: o.redirectUri,
    response_type: "code",
    scope: o.scopes.join(" "),
    state: o.state,
    code_challenge: o.challenge,
    code_challenge_method: "S256",
  });
  if (o.loginHint) p.set("login_hint", o.loginHint);
  if (app.provider === "hubspot") {
    // HubSpot's own app keys; scopes are space separated in one "scope" value (it ignores the PKCE fields).
    return `${e.hubspotApp}/oauth/authorize?${p}`;
  }
  if (app.provider === "salesforce") return `${salesforceBase(e, app)}/services/oauth2/authorize?${p}`;
  if (app.provider === "google") {
    p.set("access_type", "offline");
    p.set("prompt", "consent");
    p.set("include_granted_scopes", "true");
    return `${e.googleAuth}?${p}`;
  }
  p.set("response_mode", "query");
  return `${msBase(e, app)}/authorize?${p}`;
}

function tokenUrl(app: OAuthApp, e: Endpoints): string {
  if (app.provider === "google") return e.googleToken;
  if (app.provider === "hubspot") return `${e.hubspotApi}/oauth/v1/token`;
  if (app.provider === "salesforce") return `${salesforceBase(e, app)}/services/oauth2/token`;
  return `${msBase(e, app)}/token`;
}

async function tokenRequest(app: OAuthApp, body: Record<string, string>, e: Endpoints, fetchFn: typeof fetch) {
  const url = tokenUrl(app, e);
  const res = await fetchFn(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams({ client_id: app.clientId, client_secret: app.clientSecret, ...body }),
    signal: AbortSignal.timeout(15_000),
  });
  const json = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof json.access_token !== "string") {
    const why = String(json.error_description ?? json.error ?? `HTTP ${res.status}`).slice(0, 300);
    throw new Error(`${OAUTH_PROVIDER_LABEL[app.provider]} refused the sign-in: ${why}`);
  }
  return {
    accessToken: json.access_token,
    refreshToken: typeof json.refresh_token === "string" ? json.refresh_token : undefined,
    // Salesforce gives no expiry: its session lasts as the org's policy says, so ask again after an hour.
    expiresAt: Date.now() + Number(json.expires_in ?? 3600) * 1000,
    scope: typeof json.scope === "string" ? json.scope : undefined,
    ...(app.provider === "salesforce" ? { instanceUrl: checkInstanceUrl(json.instance_url, e) } : {}),
  } satisfies OAuthTokens;
}

export function exchangeCode(
  app: OAuthApp,
  o: { code: string; verifier: string; redirectUri: string },
  e: Endpoints = endpoints(),
  fetchFn: typeof fetch = fetch,
): Promise<OAuthTokens> {
  return tokenRequest(
    app,
    { grant_type: "authorization_code", code: o.code, code_verifier: o.verifier, redirect_uri: o.redirectUri },
    e,
    fetchFn,
  );
}

export async function refreshTokens(
  app: OAuthApp,
  refreshToken: string,
  e: Endpoints = endpoints(),
  fetchFn: typeof fetch = fetch,
): Promise<OAuthTokens> {
  const t = await tokenRequest(app, { grant_type: "refresh_token", refresh_token: refreshToken }, e, fetchFn);
  // Google and Salesforce return no new refresh token on refresh; Microsoft and HubSpot rotate it. Keep the newest.
  return { ...t, refreshToken: t.refreshToken ?? refreshToken };
}

/**
 * Hands out a valid access token, refreshing it with the office's own app keys when it is within a minute of
 * expiring, and persisting the new tokens (encrypted) through `persist`.
 */
export class TokenSource implements AccessTokens {
  constructor(
    private tokens: OAuthTokens,
    private readonly app: OAuthApp,
    private readonly persist: (t: OAuthTokens) => Promise<void>,
    private readonly e: Endpoints = endpoints(),
    private readonly fetchFn: typeof fetch = fetch,
  ) {}

  async get(): Promise<string> {
    if (this.tokens.expiresAt - 60_000 > Date.now()) return this.tokens.accessToken;
    if (!this.tokens.refreshToken) throw new Error("The sign-in expired and has no refresh token: connect again");
    this.tokens = await refreshTokens(this.app, this.tokens.refreshToken, this.e, this.fetchFn);
    await this.persist(this.tokens);
    return this.tokens.accessToken;
  }

  instanceUrl(): string | undefined {
    return this.tokens.instanceUrl;
  }
}

/** JSON call to a provider API with the bearer token; errors carry the provider's message. */
export async function apiCall<T = any>(
  tokens: AccessTokens,
  method: string,
  url: string,
  body?: unknown,
  o: { fetchFn?: typeof fetch; headers?: Record<string, string>; raw?: boolean; bytes?: boolean } = {},
): Promise<T> {
  return httpCall<T>(method, url, body, { ...o, authorization: `Bearer ${await tokens.get()}` });
}

/** The message in a provider's error body: Google/Graph, HubSpot, Salesforce (a list), Jira, Zendesk, Notion… */
export function providerMessage(text: string): string {
  let msg: unknown = text.slice(0, 300);
  try {
    const j = JSON.parse(text);
    const first = Array.isArray(j) ? j[0] : j;
    msg =
      first?.error?.message ??
      first?.message ??
      first?.errorMessages?.[0] ??
      first?.errors?.[0]?.message ??
      first?.error_description ??
      first?.description ??
      first?.error ??
      msg;
  } catch {}
  return (typeof msg === "string" ? msg : JSON.stringify(msg)).slice(0, 300);
}

/**
 * One HTTP call to an app's API (30 s), JSON in and out unless raw/bytes. Errors read "HTTP 404 from host: message".
 * Used by every built-in connector, with a bearer token, a Basic login or the app's own header.
 */
export async function httpCall<T = any>(
  method: string,
  url: string,
  body?: unknown,
  o: {
    fetchFn?: typeof fetch;
    authorization?: string;
    headers?: Record<string, string>;
    raw?: boolean;
    bytes?: boolean;
    /** Send this text as the body as it is (XML, iCalendar, vCard), with headers["content-type"]. */
    rawBody?: string | Uint8Array;
    /** Statuses that are not errors besides 2xx. */
    okStatus?: number[];
    /** Don't follow redirects (an address the office typed, so a redirect can't lead somewhere else). */
    noRedirects?: boolean;
  } = {},
): Promise<T> {
  const res = await (o.fetchFn ?? fetch)(url, {
    method,
    headers: {
      ...(o.authorization ? { authorization: o.authorization } : {}),
      accept: "application/json",
      ...(body !== undefined && o.rawBody === undefined ? { "content-type": "application/json" } : {}),
      ...(o.headers ?? {}),
    },
    body: o.rawBody !== undefined ? (o.rawBody as BodyInit) : body !== undefined ? JSON.stringify(body) : undefined,
    redirect: o.noRedirects ? "manual" : "follow",
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && !(o.okStatus ?? []).includes(res.status)) {
    const text = await res.text().catch(() => "");
    const where = new URL(url).host;
    if (res.status >= 300 && res.status < 400)
      throw new Error(`HTTP ${res.status} from ${where}: it redirects elsewhere; give the final address`);
    throw new Error(`HTTP ${res.status} from ${where}: ${providerMessage(text)}`);
  }
  if (o.bytes) return Buffer.from(await res.arrayBuffer()) as T;
  if (o.raw) return (await res.text()) as T;
  if (res.status === 202 || res.status === 204) return {} as T;
  const text = await res.text();
  return (text ? JSON.parse(text) : {}) as T;
}
