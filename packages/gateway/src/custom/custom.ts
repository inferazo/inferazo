import { createHash } from "node:crypto";
import { auth, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { OAuthClientInformationMixed, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ConnectorInstance, ToolDef, ToolResult } from "../types";
import { assertPublicUrl, checkServerUrl, type EgressRule, guardedFetch } from "./egress";
import { type SandboxOptions, sandboxTransport } from "./sandbox";

/**
 * MCP servers an admin adds by hand (Settings → Connectors → Add MCP server), connector kind "custom_mcp":
 *
 *   remote: a Streamable HTTP or SSE URL, with no auth, a fixed header (e.g. Authorization: Bearer …) or OAuth
 *           (the MCP authorization spec: discovery, dynamic client registration, PKCE). Every connection goes
 *           through the egress rule (custom/egress.ts): https and public hosts only on Inferazo Cloud.
 *   stdio:  on-prem only. A command run inside a sandbox container started through the Docker socket proxy:
 *           no host mounts, read-only root, uid 65534, no capabilities, network "none" unless the admin picks an
 *           allow-listed one (custom/sandbox.ts).
 *
 * Calls go through the same Gateway as every other connector, so scopes, approvals, caps and the activity log
 * apply unchanged. Tools the server does not mark read-only count as write tools; granting one to someone
 * turns its approval on by default.
 */
export interface CustomConfig {
  transport: "http" | "sse" | "stdio";
  url?: string;
  auth?: "none" | "header" | "oauth";
  headerName?: string;
  /** stdio */
  image?: string;
  command?: string[];
  network?: string;
}

export interface OAuthState {
  client?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  verifier?: string;
}

export interface CustomSecrets {
  headerValue?: string;
  env?: Record<string, string>;
  oauth?: OAuthState;
}

const HEADER_OK = /^[A-Za-z0-9-]{1,64}$/;
const BANNED_HEADERS = new Set(["host", "content-length", "connection", "transfer-encoding", "cookie", "upgrade"]);
const READ_NAME = /^(get|list|search|read|find|fetch|query|describe|lookup|show|count|view|check)(_|-|[A-Z]|$)/;

/** Read or write for a tool of a hand-added server: its own hints first, then its name; unknown means write. */
export function customAccess(t: {
  name: string;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
}): "read" | "write" {
  const a = t.annotations;
  if (a?.readOnlyHint === true) return "read";
  if (a?.readOnlyHint === false || a?.destructiveHint === true) return "write";
  return READ_NAME.test(t.name) ? "read" : "write";
}

/** Validates what an admin typed. Throws with a sentence fit to show. */
export function checkCustomConfig(c: Record<string, unknown>, r: EgressRule): CustomConfig {
  const transport = c.transport === "stdio" ? "stdio" : c.transport === "sse" ? "sse" : "http";
  if (transport === "stdio") {
    if (r.mode === "saas" && (r.env ?? process.env).GATEWAY_CUSTOM_STDIO_IN_SAAS !== "1")
      throw new Error(
        "Runs on your own server: a command-line MCP server runs as a program, so it starts only on the office's own server. On app.inferazo.com, add a server by its https address.",
      );
    const command = Array.isArray(c.command)
      ? c.command.map(String)
      : String(c.command ?? "")
          .trim()
          .split(/\s+/);
    const cmd = command.filter(Boolean).slice(0, 40);
    if (cmd.length === 0) throw new Error("Give the command that starts the server, e.g. npx -y @scope/server");
    if (cmd.some((x) => x.length > 500)) throw new Error("A command argument is too long");
    const image = typeof c.image === "string" && c.image.trim() ? c.image.trim() : undefined;
    if (image && !/^[\w./:@-]{1,200}$/.test(image)) throw new Error("That is not a container image name");
    const network = typeof c.network === "string" && c.network ? c.network : "none";
    if (!/^[\w.-]{1,64}$/.test(network)) throw new Error("Bad network name");
    return { transport, command: cmd, ...(image ? { image } : {}), network };
  }
  const url = checkServerUrl(c.url, r).toString();
  const authKind = c.auth === "header" ? "header" : c.auth === "oauth" ? "oauth" : "none";
  const out: CustomConfig = { transport, url, auth: authKind };
  if (authKind === "header") {
    const h = String(c.headerName ?? "Authorization").trim();
    if (!HEADER_OK.test(h) || BANNED_HEADERS.has(h.toLowerCase())) throw new Error("That header name is not allowed");
    out.headerName = h;
  }
  return out;
}

/** The OAuth client the gateway is for one connector; state lives sealed in the connector's secrets. */
export class ConnectorOAuth implements OAuthClientProvider {
  authorizationUrl?: URL;
  constructor(
    private st: OAuthState,
    private readonly redirect: string,
    private readonly save: (s: OAuthState) => Promise<void>,
    private readonly stateValue?: string,
  ) {}
  get redirectUrl() {
    return this.redirect;
  }
  get clientMetadata() {
    return {
      client_name: "Inferazo gateway",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }
  state() {
    return this.stateValue ?? "";
  }
  clientInformation() {
    return this.st.client;
  }
  async saveClientInformation(ci: OAuthClientInformationMixed) {
    this.st = { ...this.st, client: ci };
    await this.save(this.st);
  }
  tokens() {
    return this.st.tokens;
  }
  async saveTokens(t: OAuthTokens) {
    this.st = { ...this.st, tokens: t };
    await this.save(this.st);
  }
  redirectToAuthorization(u: URL) {
    this.authorizationUrl = u;
  }
  async saveCodeVerifier(v: string) {
    this.st = { ...this.st, verifier: v };
    await this.save(this.st);
  }
  codeVerifier() {
    if (!this.st.verifier) throw new Error("No sign-in in progress");
    return this.st.verifier;
  }
  current() {
    return this.st;
  }
}

/** Starts the OAuth sign-in: returns the address to send the admin to (or null when already signed in). */
export async function startCustomOAuth(
  cfg: CustomConfig,
  provider: ConnectorOAuth,
  rule: EgressRule,
  fetchFn: typeof fetch = guardedFetch(rule),
): Promise<string | null> {
  const u = new URL(String(cfg.url));
  await assertPublicUrl(u, rule);
  const r = await auth(provider, { serverUrl: u, fetchFn });
  return r === "REDIRECT" ? (provider.authorizationUrl?.toString() ?? null) : null;
}

export async function finishCustomOAuth(
  cfg: CustomConfig,
  provider: ConnectorOAuth,
  code: string,
  rule: EgressRule,
  fetchFn: typeof fetch = guardedFetch(rule),
): Promise<void> {
  const r = await auth(provider, { serverUrl: new URL(String(cfg.url)), authorizationCode: code, fetchFn });
  if (r !== "AUTHORIZED") throw new Error("The server did not accept the sign-in");
}

export interface CustomLaunch {
  tenantId: string;
  connectorId: string;
  config: CustomConfig;
  secrets: CustomSecrets;
  rule: EgressRule;
  /** OAuth: where refreshed tokens are written back. */
  saveOAuth?: (s: OAuthState) => Promise<void>;
  oauthRedirect?: string;
  sandbox?: Omit<SandboxOptions, "tenantId" | "connectorId" | "image" | "command" | "network" | "env">;
  /** Tests: a fetch to use instead of the guarded one (the rule still applies to the URL as saved). */
  fetchFn?: typeof fetch;
}

async function transportFor(l: CustomLaunch): Promise<Transport> {
  const c = l.config;
  if (c.transport === "stdio") {
    return sandboxTransport({
      ...(l.sandbox ?? {}),
      tenantId: l.tenantId,
      connectorId: l.connectorId,
      image: c.image,
      command: c.command ?? [],
      network: c.network ?? "none",
      env: l.secrets.env ?? {},
    });
  }
  const url = checkServerUrl(c.url, l.rule);
  await assertPublicUrl(url, l.rule);
  const headers: Record<string, string> = {};
  if (c.auth === "header" && c.headerName && l.secrets.headerValue) headers[c.headerName] = l.secrets.headerValue;
  const authProvider =
    c.auth === "oauth"
      ? new ConnectorOAuth(l.secrets.oauth ?? {}, l.oauthRedirect ?? "", l.saveOAuth ?? (async () => {}))
      : undefined;
  if (c.auth === "oauth" && !l.secrets.oauth?.tokens) throw new Error("Not signed in yet: press Sign in");
  const fetchFn = l.fetchFn ?? guardedFetch(l.rule);
  const opts = { requestInit: { headers }, fetch: fetchFn, ...(authProvider ? { authProvider } : {}) };
  return c.transport === "sse" ? new SSEClientTransport(url, opts) : new StreamableHTTPClientTransport(url, opts);
}

interface Running {
  client: Client;
  tools?: ToolDef[];
  lastUsed: number;
  fingerprint: string;
}

function toText(res: { content?: unknown; isError?: unknown }): ToolResult {
  const content = ((res.content as { type: string; text?: string }[]) ?? []).map((c) => ({
    type: "text" as const,
    text: c.type === "text" ? (c.text ?? "") : `[${c.type} content]`,
  }));
  return { content, ...(res.isError ? { isError: true } : {}) };
}

/** One client per tenant and connector, never shared between tenants; idle ones are closed. */
export class CustomPool {
  private running = new Map<string, Running>();
  private starting = new Map<string, Promise<Running>>();
  private reaper?: NodeJS.Timeout;
  constructor(private readonly idleMs = Number(process.env.GATEWAY_IDLE_MS ?? 600_000)) {}

  private fp(l: CustomLaunch) {
    return createHash("sha256")
      .update(JSON.stringify([l.config, l.secrets.headerValue, l.secrets.env, l.secrets.oauth?.tokens?.access_token]))
      .digest("hex");
  }

  private async get(l: CustomLaunch): Promise<Running> {
    const key = `${l.tenantId}:${l.connectorId}`;
    const fp = this.fp(l);
    const cur = this.running.get(key);
    if (cur && cur.fingerprint === fp) {
      cur.lastUsed = Date.now();
      return cur;
    }
    if (cur) await this.stop(key);
    let p = this.starting.get(key);
    if (!p) {
      p = (async () => {
        const client = new Client({ name: "inferazo-gateway", version: "0.3.0" }, { capabilities: {} });
        await client.connect(await transportFor(l), { timeout: 60_000 });
        return { client, lastUsed: Date.now(), fingerprint: fp };
      })().finally(() => this.starting.delete(key));
      this.starting.set(key, p);
    }
    const r = await p;
    this.running.set(key, r);
    if (!this.reaper) {
      this.reaper = setInterval(() => {
        const now = Date.now();
        for (const [k, v] of this.running) if (now - v.lastUsed > this.idleMs) void this.stop(k);
      }, 60_000);
      this.reaper.unref();
    }
    return r;
  }

  async stop(key: string): Promise<void> {
    const r = this.running.get(key);
    this.running.delete(key);
    if (r) await r.client.close().catch(() => {});
  }

  async closeAll(): Promise<void> {
    if (this.reaper) clearInterval(this.reaper);
    this.reaper = undefined;
    await Promise.all([...this.running.keys()].map((k) => this.stop(k)));
  }

  instance(l: CustomLaunch): ConnectorInstance {
    return {
      listTools: async () => {
        const r = await this.get(l);
        if (!r.tools) {
          const { tools } = await r.client.listTools();
          r.tools = tools.slice(0, 200).map((t) => ({
            name: t.name,
            description: (t.description ?? "").slice(0, 1000),
            inputSchema: t.inputSchema as Record<string, unknown>,
            access: customAccess(t as never),
          }));
        }
        return r.tools;
      },
      callTool: async (name, args) => {
        const r = await this.get(l);
        return toText((await r.client.callTool({ name, arguments: args }, undefined, { timeout: 60_000 })) as never);
      },
    };
  }
}
