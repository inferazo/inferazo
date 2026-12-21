import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

/**
 * GitHub and GitLab for the code workspace: listing the repositories a token can push to, and the OAuth sign-in.
 *
 * Two ways to connect, both per person and per project (the token is sealed on the project row and deleted with it):
 *   - a fine-grained personal access token the person pastes (GitHub: one repository, Contents and Pull requests
 *     read/write; GitLab: a project access token, Developer, api + write_repository);
 *   - OAuth with the operator's app: on GitHub a GitHub App (CODE_GITHUB_CLIENT_ID/SECRET) whose permissions are
 *     exactly Contents + Pull requests (read/write) + Metadata (read), installed only on the repositories the person
 *     chooses, so its user tokens reach nothing else; on GitLab an OAuth application (CODE_GITLAB_CLIENT_ID/SECRET,
 *     CODE_GITLAB_URL) with the api scope (GitLab has no narrower scope that can open a merge request).
 * Tokens are only ever sent to the provider's API host and to git (http.extraHeader); never logged, never returned.
 */
export type Forge = "github" | "gitlab";

export interface RepoChoice {
  fullName: string;
  defaultBranch: string;
  private: boolean;
  canPush: boolean;
}

export interface ForgeToken {
  kind: "oauth" | "pat";
  token: string;
  refresh?: string;
  expiresAt?: number;
}

export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export class ForgeError extends Error {}

export function apiBase(f: Forge, env: Record<string, string | undefined> = process.env): string {
  if (f === "github") return (env.CODE_GITHUB_API ?? "https://api.github.com").replace(/\/+$/, "");
  return `${(env.CODE_GITLAB_URL ?? "https://gitlab.com").replace(/\/+$/, "")}/api/v4`;
}

export function webBase(f: Forge, env: Record<string, string | undefined> = process.env): string {
  if (f === "github") return (env.CODE_GITHUB_WEB ?? "https://github.com").replace(/\/+$/, "");
  return (env.CODE_GITLAB_URL ?? "https://gitlab.com").replace(/\/+$/, "");
}

export function cloneUrl(f: Forge, fullName: string, env: Record<string, string | undefined> = process.env): string {
  if (env.CODE_GIT_CLONE_BASE) return `${env.CODE_GIT_CLONE_BASE.replace(/\/+$/, "")}/${fullName}.git`;
  return `${webBase(f, env)}/${fullName}.git`;
}

function authHeaders(f: Forge, token: string | null): Record<string, string> {
  if (!token) return f === "github" ? { accept: "application/vnd.github+json" } : {};
  return f === "github"
    ? { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "x-github-api-version": "2022-11-28" }
    : { authorization: `Bearer ${token}` };
}

async function getJson(f: Fetch, url: string, headers: Record<string, string>): Promise<any> {
  const r = await f(url, {
    headers: { ...headers, "user-agent": "inferazo-workspace" },
    signal: AbortSignal.timeout(20_000),
  });
  if (r.status === 401) throw new ForgeError("The token was refused (expired, revoked or mistyped)");
  if (r.status === 403) throw new ForgeError("The token is not allowed to do this");
  if (r.status === 404) throw new ForgeError("Not found (or the token cannot see it)");
  if (!r.ok) throw new ForgeError(`The provider answered ${r.status}`);
  return r.json();
}

/** Repositories this token can push to, most recently active first. */
export async function listRepos(forge: Forge, token: string, f: Fetch = fetch): Promise<RepoChoice[]> {
  const api = apiBase(forge);
  if (forge === "github") {
    const rows = await getJson(f, `${api}/user/repos?per_page=100&sort=pushed`, authHeaders(forge, token));
    return (Array.isArray(rows) ? rows : []).map((r: any) => ({
      fullName: String(r.full_name),
      defaultBranch: String(r.default_branch ?? "main"),
      private: !!r.private,
      canPush: r.permissions ? !!r.permissions.push : true,
    }));
  }
  const rows = await getJson(
    f,
    `${api}/projects?membership=true&min_access_level=30&per_page=100&order_by=last_activity_at&simple=true`,
    authHeaders(forge, token),
  );
  return (Array.isArray(rows) ? rows : []).map((r: any) => ({
    fullName: String(r.path_with_namespace),
    defaultBranch: String(r.default_branch ?? "main"),
    private: r.visibility !== "public",
    canPush: true,
  }));
}

/** One repository, without a token (public repositories, read-only) or with one. */
export async function getRepo(
  forge: Forge,
  fullName: string,
  token: string | null,
  f: Fetch = fetch,
): Promise<RepoChoice> {
  if (!/^[A-Za-z0-9_.-]+(\/[A-Za-z0-9_.-]+)+$/.test(fullName) || fullName.length > 200)
    throw new ForgeError("A repository looks like owner/name");
  const api = apiBase(forge);
  const r =
    forge === "github"
      ? await getJson(f, `${api}/repos/${fullName}`, authHeaders(forge, token))
      : await getJson(f, `${api}/projects/${encodeURIComponent(fullName)}`, authHeaders(forge, token));
  return {
    fullName: String(r.full_name ?? r.path_with_namespace ?? fullName),
    defaultBranch: String(r.default_branch ?? "main"),
    private: forge === "github" ? !!r.private : r.visibility !== "public",
    canPush: forge === "github" ? !!r.permissions?.push : !!token,
  };
}

export async function whoAmI(forge: Forge, token: string, f: Fetch = fetch): Promise<string> {
  const j = await getJson(f, `${apiBase(forge)}/user`, authHeaders(forge, token));
  return String(j.login ?? j.username ?? "");
}

// ------------------------------------------------------------------------------------------------------ OAuth

export function oauthClient(forge: Forge, env: Record<string, string | undefined> = process.env) {
  const id = forge === "github" ? env.CODE_GITHUB_CLIENT_ID : env.CODE_GITLAB_CLIENT_ID;
  const secret = forge === "github" ? env.CODE_GITHUB_CLIENT_SECRET : env.CODE_GITLAB_CLIENT_SECRET;
  return id && secret ? { id, secret } : null;
}

export interface OAuthState {
  t: string;
  u: string;
  f: Forge;
  n: string;
  e: number;
  name: string;
}

export function signState(s: OAuthState, key: string): string {
  const body = Buffer.from(JSON.stringify(s)).toString("base64url");
  const mac = createHmac("sha256", key).update(`code-oauth:${body}`).digest("base64url");
  return `${body}.${mac}`;
}

export function verifyState(v: string, key: string, now = Date.now()): OAuthState | null {
  const [body, mac] = v.split(".");
  if (!body || !mac) return null;
  const want = createHmac("sha256", key).update(`code-oauth:${body}`).digest();
  const got = Buffer.from(mac, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  try {
    const s = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as OAuthState;
    return s.e > now ? s : null;
  } catch {
    return null;
  }
}

export function newNonce(): string {
  return randomBytes(16).toString("base64url");
}

export function authorizeUrl(forge: Forge, clientId: string, redirect: string, state: string): string {
  if (forge === "github") {
    // A GitHub App: its permissions decide what the token can do; no scope parameter.
    const u = new URL(`${webBase("github")}/login/oauth/authorize`);
    u.searchParams.set("client_id", clientId);
    u.searchParams.set("redirect_uri", redirect);
    u.searchParams.set("state", state);
    u.searchParams.set("allow_signup", "false");
    return u.toString();
  }
  const u = new URL(`${webBase("gitlab")}/oauth/authorize`);
  u.searchParams.set("client_id", clientId);
  u.searchParams.set("redirect_uri", redirect);
  u.searchParams.set("response_type", "code");
  u.searchParams.set("state", state);
  u.searchParams.set("scope", "api");
  return u.toString();
}

async function tokenCall(forge: Forge, body: Record<string, string>, f: Fetch): Promise<ForgeToken> {
  const url = forge === "github" ? `${webBase("github")}/login/oauth/access_token` : `${webBase("gitlab")}/oauth/token`;
  const r = await f(url, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
      "user-agent": "inferazo-workspace",
    },
    body: new URLSearchParams(body).toString(),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await r.json().catch(() => ({}))) as Record<string, unknown>;
  // Never echo the provider's body: it may hold a token.
  if (!r.ok || typeof j.access_token !== "string") throw new ForgeError(`${forge} did not give a token (${r.status})`);
  const expiresIn = Number(j.expires_in ?? 0);
  return {
    kind: "oauth",
    token: j.access_token,
    refresh: typeof j.refresh_token === "string" ? j.refresh_token : undefined,
    expiresAt: expiresIn > 0 ? Date.now() + expiresIn * 1000 : undefined,
  };
}

export function exchangeCode(forge: Forge, code: string, redirect: string, f: Fetch = fetch): Promise<ForgeToken> {
  const c = oauthClient(forge);
  if (!c) throw new ForgeError(`${forge} sign-in is not set up on this server`);
  return tokenCall(
    forge,
    { client_id: c.id, client_secret: c.secret, code, redirect_uri: redirect, grant_type: "authorization_code" },
    f,
  );
}

/** A usable token: refreshed first when it expires within a minute (GitHub App and GitLab tokens expire). */
export async function freshToken(
  forge: Forge,
  t: ForgeToken,
  save: (t: ForgeToken) => Promise<void>,
  f: Fetch = fetch,
): Promise<string> {
  if (t.kind !== "oauth" || !t.expiresAt || t.expiresAt > Date.now() + 60_000 || !t.refresh) return t.token;
  const c = oauthClient(forge);
  if (!c) return t.token;
  const n = await tokenCall(
    forge,
    { client_id: c.id, client_secret: c.secret, refresh_token: t.refresh, grant_type: "refresh_token" },
    f,
  );
  await save(n);
  return n.token;
}

/**
 * Open the pull request (GitHub) or merge request (GitLab) from the pushed working branch into the default branch.
 * Only the "create" endpoint is called: nothing here can merge, approve or change settings.
 */
export async function openPullRequest(
  forge: Forge,
  r: { fullName: string; defaultBranch: string; token: string },
  pr: { branch: string; title: string; body: string },
  f: Fetch = fetch,
): Promise<{ url: string | null; number: number | null }> {
  const api = apiBase(forge);
  const [url, body] =
    forge === "github"
      ? [
          `${api}/repos/${r.fullName}/pulls`,
          {
            title: pr.title,
            head: pr.branch,
            base: r.defaultBranch,
            body: pr.body,
            draft: false,
            maintainer_can_modify: true,
          },
        ]
      : [
          `${api}/projects/${encodeURIComponent(r.fullName)}/merge_requests`,
          {
            source_branch: pr.branch,
            target_branch: r.defaultBranch,
            title: pr.title,
            description: pr.body,
            remove_source_branch: false,
          },
        ];
  const res = await f(url, {
    method: "POST",
    headers: { "content-type": "application/json", "user-agent": "inferazo-workspace", ...authHeaders(forge, r.token) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  });
  const j = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg = String(j.message ?? (Array.isArray(j.errors) ? JSON.stringify(j.errors) : ""))
      .split(r.token)
      .join("***")
      .slice(0, 200);
    throw new ForgeError(`${forge} refused the pull request (${res.status})${msg ? `: ${msg}` : ""}`);
  }
  return {
    url: (j.html_url ?? j.web_url ?? null) as string | null,
    number: (j.number ?? j.iid ?? null) as number | null,
  };
}
