/**
 * GitHub as a place bots are started from (Bots › Chat apps › GitHub), with the office's own GitHub App.
 *
 * In: the App's webhook (X-Hub-Signature-256 = HMAC-SHA256 of the body with the App's webhook secret). A comment on an
 * issue or pull request that mentions @<app slug>, a new issue, or a label being added starts the bot mapped to that
 * repository, when the repository's settings ask for that event. The person must be linked to a workspace member
 * (chat_identities, by their numeric GitHub user id); anyone else is refused and nothing is posted on GitHub.
 *
 * Out: only through the bot's tools, github_app.* (GitHubGateway below): read the issue or pull request and its diff,
 * reply, comment on a line of a pull request, add labels. Replies and review comments follow the repository's
 * setting: "ask" (default) = a person approves each in Inferazo first; "post" = the bot posts without asking. Labels
 * follow the bot's own approval settings. Nothing is ever posted for a repository that is not mapped.
 *
 * Auth: a short app token (RS256 JWT, 9 minutes, signed with the App's private key) is exchanged for an installation
 * token (1 hour) per installation; both stay in memory. GitHub Enterprise Server works with its API address.
 */
import { createHmac, createSign, timingSafeEqual } from "node:crypto";
import { bots, chatConnections, chatLinks, type Db, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { type ChatConfig, chatConfig, chatSecrets, type GitHubSecrets } from "./chat";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import type { ToolDef } from "./types";

export const GITHUB_API = "https://api.github.com";
/** The tools' connector name: a scope key on the bot (connectors can't take this handle, see the web app). */
export const GITHUB_CONNECTOR = "github_app";

export type GitHubEventKind = "mention" | "issue_opened" | "labeled";
export const GITHUB_EVENTS: GitHubEventKind[] = ["mention", "issue_opened", "labeled"];

/** A repository's settings (chat_links.settings). */
export interface RepoSettings {
  /** Which events start the bot; mention by default. */
  events: GitHubEventKind[];
  /** For "labeled": the labels that start it (lower case). */
  labels: string[];
  /** Replies and review comments: ask (a person approves each) or post (no approval). */
  replies: "ask" | "post";
}

export function repoSettings(raw: Record<string, unknown> | null | undefined): RepoSettings {
  const r = raw ?? {};
  const events = Array.isArray(r.events)
    ? GITHUB_EVENTS.filter((e) => (r.events as unknown[]).includes(e))
    : (["mention"] as GitHubEventKind[]);
  const labels = Array.isArray(r.labels)
    ? [...new Set(r.labels.map((l) => String(l).trim().toLowerCase()).filter((l) => l && l.length <= 50))].slice(0, 20)
    : [];
  return { events, labels, replies: r.replies === "post" ? "post" : "ask" };
}

/** owner/name, lower case: the key of a repository mapping. */
export const REPO = /^[a-z0-9_.-]{1,100}\/[a-z0-9_.-]{1,100}$/;
export function repoKey(full: unknown): string {
  const k = String(full ?? "")
    .trim()
    .toLowerCase();
  if (!REPO.test(k) || k.includes("..")) throw new Error("A repository is written owner/name");
  return k;
}

export function githubSignature(secret: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(body).digest("hex")}`;
}

export function verifyGitHub(secret: string, sig: string | null, body: string): boolean {
  if (!secret || !sig) return false;
  const want = Buffer.from(githubSignature(secret, body));
  const got = Buffer.from(sig);
  return want.length === got.length && timingSafeEqual(want, got);
}

/** The App's own token: a JWT signed with its private key, valid 9 minutes (GitHub allows 10). */
export function appJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const iat = Math.floor(now / 1000) - 60;
  const head = `${b64({ alg: "RS256", typ: "JWT" })}.${b64({ iat, exp: iat + 600 - 60, iss: appId })}`;
  const sig = createSign("RSA-SHA256").update(head).sign(privateKeyPem).toString("base64url");
  return `${head}.${sig}`;
}

// ---------------------------------------------------------------------------------------------------------------
// Webhook events → a question for a bot

export interface GitHubPayload {
  action?: string;
  installation?: { id?: number };
  repository?: { full_name?: string };
  sender?: { id?: number; login?: string; type?: string };
  issue?: { number?: number; title?: string; body?: string | null; html_url?: string; pull_request?: unknown };
  pull_request?: { number?: number; title?: string; body?: string | null; html_url?: string };
  comment?: { id?: number; body?: string; html_url?: string; path?: string; line?: number };
  label?: { name?: string };
}

export interface GitHubAsk {
  kind: GitHubEventKind;
  repo: string;
  number: number;
  isPull: boolean;
  user: string;
  login: string;
  text: string;
  extra: string;
  thread: Record<string, string>;
  where: string;
}

const clipText = (s: string | null | undefined, n: number) => {
  const t = (s ?? "").trim();
  return t.length > n ? `${t.slice(0, n)}…` : t;
};

/** What a delivery asks for, or why it is ignored. Settings decide which events count for this repository. */
export function githubAsk(
  event: string,
  p: GitHubPayload,
  conf: ChatConfig,
  settings: RepoSettings | null,
): GitHubAsk | { ignored: string } {
  const slug = (conf.githubSlug ?? "").toLowerCase();
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(slug)) return { ignored: "the GitHub App's slug is not set" };
  const login = String(p.sender?.login ?? "");
  if (!p.sender?.id || p.sender.type === "Bot" || login.toLowerCase() === `${slug}[bot]`)
    return { ignored: "not a person" };
  let repo: string;
  try {
    repo = repoKey(p.repository?.full_name);
  } catch {
    return { ignored: "no repository" };
  }
  if (!settings) return { ignored: "repository not mapped" };
  const item = p.issue ?? p.pull_request;
  const number = Number(item?.number ?? 0);
  if (!number) return { ignored: "no issue or pull request" };
  const isPull = Boolean(p.pull_request || p.issue?.pull_request);
  const what = `${isPull ? "pull request" : "issue"} ${repo}#${number}`;
  const thread = {
    repo,
    number: String(number),
    installation: String(p.installation?.id ?? ""),
    pull: isPull ? "1" : "",
  };
  const extra = `${isPull ? "Pull request" : "Issue"} ${repo}#${number}: ${clipText(item?.title, 300)}\n${clipText(item?.body, 4000)}\n\nRead it with ${GITHUB_CONNECTOR}.read_thread${isPull ? ` and ${GITHUB_CONNECTOR}.read_diff` : ""}; answer on GitHub with ${GITHUB_CONNECTOR}.reply (repo "${repo}", number ${number})${isPull ? `, or ${GITHUB_CONNECTOR}.review_comment for a line` : ""}. Only what you post with those tools reaches GitHub.`;
  const base = { repo, number, isPull, user: String(p.sender.id), login, extra, thread };

  if ((event === "issue_comment" || event === "pull_request_review_comment") && p.action === "created") {
    if (!settings.events.includes("mention")) return { ignored: "mentions are off for this repository" };
    const body = String(p.comment?.body ?? "");
    if (!slug || !new RegExp(`(^|[^\\w-])@${slug}(?![\\w-])`, "i").test(body)) return { ignored: "not a mention" };
    const on = p.comment?.path ? ` on ${p.comment.path}${p.comment.line ? ` line ${p.comment.line}` : ""}` : "";
    return {
      ...base,
      kind: "mention",
      text: clipText(body.replace(new RegExp(`@${slug}(?![\\w-])`, "ig"), "").trim(), 8000) || "(no words)",
      where: `in a comment${on} on GitHub ${what}`,
    };
  }
  if (event === "issues" && p.action === "opened") {
    if (!settings.events.includes("issue_opened")) return { ignored: "new issues are off for this repository" };
    return {
      ...base,
      kind: "issue_opened",
      text: `New issue: ${clipText(item?.title, 300)}`,
      where: `by opening ${what}`,
    };
  }
  if ((event === "issues" || event === "pull_request") && p.action === "labeled") {
    const label = String(p.label?.name ?? "").toLowerCase();
    if (!settings.events.includes("labeled") || !settings.labels.includes(label))
      return { ignored: "not a label that starts the bot" };
    return {
      ...base,
      kind: "labeled",
      text: `Label "${label}" added to ${what}: ${clipText(item?.title, 300)}`,
      where: `by adding the label "${label}" to ${what}`,
    };
  }
  return { ignored: `${event}.${p.action ?? ""} does not start a bot` };
}

// ---------------------------------------------------------------------------------------------------------------
// API client

export class GitHubClient {
  private tokens = new Map<string, { token: string; until: number }>();
  private installs = new Map<string, string>();
  constructor(
    private readonly appId: string,
    private readonly privateKey: string,
    private readonly api = GITHUB_API,
    private readonly f: typeof fetch = fetch,
  ) {}

  private async raw(
    method: string,
    path: string,
    auth: string,
    body?: unknown,
    accept = "application/vnd.github+json",
  ) {
    const r = await this.f(`${this.api.replace(/\/+$/, "")}${path}`, {
      method,
      headers: {
        authorization: auth,
        accept,
        "x-github-api-version": "2022-11-28",
        "user-agent": "inferazo-github-app",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(20_000),
    });
    const text = await r.text();
    if (!r.ok) {
      let msg = text.slice(0, 200);
      try {
        msg = (JSON.parse(text) as { message?: string }).message ?? msg;
      } catch {}
      throw new Error(`GitHub said ${r.status}: ${msg}`);
    }
    return text;
  }

  /** The installation that covers this repository (asked once with the app token, then remembered). */
  async installationFor(repo: string): Promise<string> {
    const hit = this.installs.get(repo);
    if (hit) return hit;
    const j = JSON.parse(
      await this.raw("GET", `/repos/${repo}/installation`, `Bearer ${appJwt(this.appId, this.privateKey)}`),
    ) as {
      id?: number;
    };
    if (!j.id) throw new Error(`The GitHub App is not installed on ${repo}`);
    this.installs.set(repo, String(j.id));
    return String(j.id);
  }

  private async token(installation: string): Promise<string> {
    const hit = this.tokens.get(installation);
    if (hit && hit.until > Date.now()) return hit.token;
    const j = JSON.parse(
      await this.raw(
        "POST",
        `/app/installations/${encodeURIComponent(installation)}/access_tokens`,
        `Bearer ${appJwt(this.appId, this.privateKey)}`,
      ),
    ) as { token?: string; expires_at?: string };
    if (!j.token) throw new Error("GitHub gave no installation token");
    const until = (j.expires_at ? Date.parse(j.expires_at) : Date.now() + 3600_000) - 5 * 60_000;
    this.tokens.set(installation, { token: j.token, until });
    return j.token;
  }

  async call<T = unknown>(repo: string, method: string, path: string, body?: unknown, accept?: string): Promise<T> {
    const t = await this.token(await this.installationFor(repo));
    const text = await this.raw(method, path, `token ${t}`, body, accept);
    if (accept === "text") return text as T;
    return (text ? JSON.parse(text) : {}) as T;
  }
}

// ---------------------------------------------------------------------------------------------------------------
// The bot's GitHub tools

const obj = (props: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties: props,
  required,
  additionalProperties: false,
});
const s = (description: string) => ({ type: "string", description });
const repoArg = s("owner/name, as in the question");
const numArg = { type: "integer", minimum: 1, description: "Issue or pull request number" };

export const GITHUB_TOOLS: ToolDef[] = [
  {
    name: `${GITHUB_CONNECTOR}.read_thread`,
    connector: GITHUB_CONNECTOR,
    effect: "read",
    description: "Read a GitHub issue or pull request and its newest comments.",
    inputSchema: obj({ repo: repoArg, number: numArg }, ["repo", "number"]),
  },
  {
    name: `${GITHUB_CONNECTOR}.read_diff`,
    connector: GITHUB_CONNECTOR,
    effect: "read",
    description: "Read the changed files of a pull request with their patches (long patches are cut).",
    inputSchema: obj({ repo: repoArg, number: numArg }, ["repo", "number"]),
  },
  {
    name: `${GITHUB_CONNECTOR}.reply`,
    connector: GITHUB_CONNECTOR,
    effect: "send",
    description:
      "Post a comment on the issue or pull request (Markdown). The repository's settings may ask a person first.",
    inputSchema: obj({ repo: repoArg, number: numArg, body: s("The comment, Markdown") }, ["repo", "number", "body"]),
  },
  {
    name: `${GITHUB_CONNECTOR}.review_comment`,
    connector: GITHUB_CONNECTOR,
    effect: "send",
    description: "Comment on one line of a pull request's changes (a review comment on the newest commit).",
    inputSchema: obj(
      {
        repo: repoArg,
        number: numArg,
        path: s("File path as read_diff lists it"),
        line: { type: "integer", minimum: 1, description: "Line number in the new version of the file" },
        body: s("The comment, Markdown"),
      },
      ["repo", "number", "path", "line", "body"],
    ),
  },
  {
    name: `${GITHUB_CONNECTOR}.add_labels`,
    connector: GITHUB_CONNECTOR,
    effect: "write",
    description: "Add labels to the issue or pull request (labels that don't exist are made by GitHub).",
    inputSchema: obj(
      {
        repo: repoArg,
        number: numArg,
        labels: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 10 },
      },
      ["repo", "number", "labels"],
    ),
  },
];

interface Mapped {
  connectionId: string;
  conf: ChatConfig;
  secrets: GitHubSecrets;
  settings: RepoSettings;
}

export interface GitHubGatewayDeps {
  db: Db;
  key: Buffer;
  /** Tests: the API address for every connection (else the connection's own, else api.github.com). */
  apiUrl?: string;
  fetch?: typeof fetch;
}

class GitHubInputError extends Error {}

/** The github_app tools in front of the bot's other tools. Only repositories mapped on an enabled connection. */
export class GitHubGateway implements McpGateway {
  private clients = new Map<string, GitHubClient>();
  constructor(
    private readonly inner: McpGateway,
    private readonly d: GitHubGatewayDeps,
  ) {}

  private async connected(tenantId: string): Promise<boolean> {
    const rows = await withTenant(this.d.db, tenantId, (tx) =>
      tx
        .select({ id: chatConnections.id })
        .from(chatConnections)
        .where(
          and(
            eq(chatConnections.tenantId, tenantId),
            eq(chatConnections.provider, "github"),
            eq(chatConnections.enabled, true),
          ),
        ),
    );
    return rows.length > 0;
  }

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== GITHUB_CONNECTOR);
    return (await this.connected(tenantId)) ? [...GITHUB_TOOLS, ...rest] : rest;
  }

  /** The repository's mapping on one of the tenant's enabled GitHub connections, or a refusal. */
  private async mapped(
    ctx: GatewayCallContext,
    args: Record<string, unknown>,
  ): Promise<Mapped & { repo: string; number: number }> {
    let repo: string;
    try {
      repo = repoKey(args.repo);
    } catch (e) {
      throw new GitHubInputError((e as Error).message);
    }
    const number = Number(args.number);
    if (!Number.isInteger(number) || number < 1)
      throw new GitHubInputError("number must be the issue or pull request number");
    const rows = await withTenant(this.d.db, ctx.tenantId, (tx) =>
      tx
        .select({ link: chatLinks, conn: chatConnections })
        .from(chatLinks)
        .innerJoin(
          chatConnections,
          and(eq(chatConnections.tenantId, chatLinks.tenantId), eq(chatConnections.id, chatLinks.connectionId)),
        )
        .where(
          and(
            eq(chatLinks.tenantId, ctx.tenantId),
            eq(chatLinks.externalChannel, repo),
            eq(chatConnections.provider, "github"),
            eq(chatConnections.enabled, true),
          ),
        ),
    );
    const row = rows[0];
    if (!row) throw new GitHubInputError(`${repo} is not a repository this workspace's GitHub App works on`);
    // A repository mapped to one bot answers only as that bot (or the connection's default bot when none is set).
    const conf = chatConfig(row.conn.config);
    const owner = row.link.botId || conf.defaultBotId;
    if (owner && owner !== ctx.botId) throw new GitHubInputError(`Another bot answers on ${repo}`);
    const secrets = chatSecrets<GitHubSecrets>(this.d.key, ctx.tenantId, row.conn.id, row.conn.secretEnc);
    if (!secrets?.privateKey) throw new GitHubInputError("The GitHub App is not set up (no private key)");
    return { connectionId: row.conn.id, conf, secrets, settings: repoSettings(row.link.settings), repo, number };
  }

  private client(m: Mapped): GitHubClient {
    const k = m.connectionId;
    let c = this.clients.get(k);
    if (!c) {
      c = new GitHubClient(
        m.conf.githubAppId ?? "",
        m.secrets.privateKey,
        this.d.apiUrl || m.conf.githubApiUrl || GITHUB_API,
        this.d.fetch,
      );
      this.clients.set(k, c);
    }
    return c;
  }

  async precheck(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (!name.startsWith(`${GITHUB_CONNECTOR}.`)) return this.inner.precheck?.(ctx, name, args) ?? null;
    try {
      const m = await this.mapped(ctx, args);
      if (name === `${GITHUB_CONNECTOR}.reply` || name === `${GITHUB_CONNECTOR}.review_comment`) {
        return m.settings.replies === "post"
          ? { allow: `${m.repo}'s settings let the bot post on GitHub without asking` }
          : { ask: `${m.repo}'s settings: a person approves what the bot posts on GitHub` };
      }
      return null;
    } catch (e) {
      if (e instanceof GitHubInputError) return { refuse: e.message };
      throw e;
    }
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (name === `${GITHUB_CONNECTOR}.reply`)
      return `Comment on GitHub ${String(args.repo)}#${String(args.number)}: ${String(args.body ?? "").slice(0, 300)}`;
    if (name === `${GITHUB_CONNECTOR}.review_comment`)
      return `Review comment on GitHub ${String(args.repo)}#${String(args.number)}, ${String(args.path)} line ${String(args.line)}: ${String(args.body ?? "").slice(0, 300)}`;
    if (name === `${GITHUB_CONNECTOR}.add_labels`)
      return `Add labels ${(Array.isArray(args.labels) ? args.labels : []).join(", ")} on GitHub ${String(args.repo)}#${String(args.number)}`;
    return this.inner.describeCall?.(ctx, name, args) ?? null;
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${GITHUB_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    try {
      const m = await this.mapped(ctx, args);
      const gh = this.client(m);
      const at = `/repos/${m.repo}`;
      switch (name) {
        case `${GITHUB_CONNECTOR}.read_thread`: {
          const it = await gh.call<{
            title?: string;
            body?: string | null;
            state?: string;
            user?: { login?: string };
            labels?: { name?: string }[];
            pull_request?: unknown;
          }>(m.repo, "GET", `${at}/issues/${m.number}`);
          const comments = await gh.call<{ user?: { login?: string }; body?: string; created_at?: string }[]>(
            m.repo,
            "GET",
            `${at}/issues/${m.number}/comments?per_page=30`,
          );
          return {
            content: JSON.stringify({
              title: it.title ?? "",
              state: it.state ?? "",
              author: it.user?.login ?? "",
              pullRequest: Boolean(it.pull_request),
              labels: (it.labels ?? []).map((l) => l.name),
              body: clipText(it.body, 8000),
              comments: comments.slice(-30).map((c) => ({
                by: c.user?.login ?? "",
                at: c.created_at ?? "",
                body: clipText(c.body, 2000),
              })),
            }),
          };
        }
        case `${GITHUB_CONNECTOR}.read_diff`: {
          const files = await gh.call<
            { filename?: string; status?: string; additions?: number; deletions?: number; patch?: string }[]
          >(m.repo, "GET", `${at}/pulls/${m.number}/files?per_page=100`);
          let budget = 30_000;
          return {
            content: JSON.stringify(
              files.map((f) => {
                const patch = clipText(f.patch, Math.max(0, Math.min(6000, budget)));
                budget -= patch.length;
                return { file: f.filename, status: f.status, added: f.additions, removed: f.deletions, patch };
              }),
            ),
          };
        }
        case `${GITHUB_CONNECTOR}.reply`: {
          const body = String(args.body ?? "").trim();
          if (!body) throw new GitHubInputError("body is empty");
          const r = await gh.call<{ html_url?: string }>(m.repo, "POST", `${at}/issues/${m.number}/comments`, {
            body: body.slice(0, 60_000),
          });
          return { content: `Posted on GitHub: ${r.html_url ?? `${m.repo}#${m.number}`}` };
        }
        case `${GITHUB_CONNECTOR}.review_comment`: {
          const body = String(args.body ?? "").trim();
          const path = String(args.path ?? "");
          const line = Number(args.line);
          if (!body || !path || !Number.isInteger(line) || line < 1)
            throw new GitHubInputError("Give path, line and body");
          const pr = await gh.call<{ head?: { sha?: string } }>(m.repo, "GET", `${at}/pulls/${m.number}`);
          if (!pr.head?.sha) throw new GitHubInputError(`${m.repo}#${m.number} is not a pull request`);
          const r = await gh.call<{ html_url?: string }>(m.repo, "POST", `${at}/pulls/${m.number}/comments`, {
            body: body.slice(0, 60_000),
            commit_id: pr.head.sha,
            path,
            line,
            side: "RIGHT",
          });
          return { content: `Review comment posted: ${r.html_url ?? ""}` };
        }
        case `${GITHUB_CONNECTOR}.add_labels`: {
          const labels = (Array.isArray(args.labels) ? args.labels : [])
            .map((l) => String(l).trim())
            .filter((l) => l && l.length <= 50)
            .slice(0, 10);
          if (!labels.length) throw new GitHubInputError("Give at least one label");
          await gh.call(m.repo, "POST", `${at}/issues/${m.number}/labels`, { labels });
          return { content: `Labels added: ${labels.join(", ")}` };
        }
      }
      return { content: `Unknown tool ${name}`, isError: true };
    } catch (e) {
      if (e instanceof GitHubInputError) return { content: e.message, isError: true };
      return { content: `Could not do that on GitHub: ${(e as Error).message}`, isError: true };
    }
  }
}

/** The bots a GitHub mapping uses get the github_app tools (a scope on the bot, shown on its page). */
export async function grantGitHubTools(db: Db, tenantId: string, botId: string): Promise<boolean> {
  return withTenant(db, tenantId, async (tx) => {
    const [b] = await tx
      .select({ scopes: bots.scopes })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    if (!b) return false;
    const scopes = (b.scopes ?? {}) as Record<string, string>;
    if (scopes[GITHUB_CONNECTOR] === "read_write") return false;
    await tx
      .update(bots)
      .set({ scopes: { ...scopes, [GITHUB_CONNECTOR]: "read_write" } })
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    return true;
  });
}
