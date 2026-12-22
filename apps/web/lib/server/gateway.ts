import { createHash, randomBytes } from "node:crypto";
import { loadConfig } from "@inferazo/core";
import {
  computerSessionSteps,
  computerSessions,
  connectors,
  gatewayApprovals,
  gatewayPrincipals,
  gatewayScopes,
  logActivity,
  oauthApps,
  oauthStates,
  spaces,
  systemScope,
  withTenant,
} from "@inferazo/db";
import {
  assertPublicUrl,
  authorizeUrl,
  BUILTIN_KINDS,
  binding,
  builtinKind,
  ConnectorOAuth,
  type ConnectorRecord,
  CustomPool,
  type CustomSecrets,
  catalogEntry,
  checkCustomConfig,
  checkRoot,
  createOpener,
  DESKTOP_TOOLS,
  defaultScope,
  ExternalPool,
  endpoints,
  exchangeCode,
  finishCustomOAuth,
  Gateway,
  GatewayError,
  type GatewayJudge,
  imapConfig,
  installKey,
  isOAuthProvider,
  isReadOnly,
  kindAllowed,
  loadCatalog,
  type OAuthProvider,
  offeredTools,
  openSecrets,
  PgGatewayStore,
  PgVault,
  type Principal,
  pkce,
  salesforceHost,
  seal,
  sealSecrets,
  splitFields,
  startCustomOAuth,
  type ToolDef,
  vaultRefs,
} from "@inferazo/gateway";
import { and, desc, eq, inArray, isNull, ne } from "drizzle-orm";
import { approvalWords } from "../approval-words";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/** Process-wide gateway pieces (survive Next.js dev reloads). */
const g = globalThis as unknown as {
  __izGw?: { gateway: Gateway; store: PgGatewayStore; pool: ExternalPool; custom: CustomPool; key: Buffer };
};

export function gw() {
  if (!g.__izGw) {
    const cfg = loadConfig();
    const key = installKey({ CONNECTOR_SECRET_KEY: process.env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
    const store = new PgGatewayStore(db());
    const pool = new ExternalPool();
    const custom = new CustomPool();
    const open = createOpener({
      customPool: custom,
      mcpRedirect: redirectUri("mcp"),
      key,
      mode: cfg.mode,
      getOAuthApp: (t, p) => store.getOAuthApp(t, p, key),
      saveSecrets: (t, c, s) => store.saveSecrets(t, c, s),
      pool,
      // Agent computers (M5): the deskctl MCP session of the record's running desktop, in its own tenant.
      desk: async (r) => (await import("./computers")).deskForRecord(r),
      // Saved passwords for sign_in (on-prem only; createOpener leaves them out in saas).
      deskLogins: {
        credentials: async (c, site) => (await import("./computer-logins")).deskLogins.credentials(c, site),
        used: async (c, site, outcome) => (await import("./computer-logins")).deskLogins.used(c, site, outcome),
      },
      // Files in and out of a computer: upload_file and save_download (both always approved by a person first).
      deskFiles: (r) => {
        const files = import("./computer-files").then((m) => m.deskFilesFor(r));
        return {
          upload: async (c, doc) => (await files).upload(c, doc),
          save: async (c, name) => (await files).save(c, name),
        };
      },
      // Inferazo Connect: open_local_address (a person approves every call; connect.ts checks the list again).
      deskLocal: (r) => ({
        open: async (c, address) => {
          if (c.tenantId !== r.tenantId) throw new Error("wrong workspace");
          const computerId = String((r.config as { computerId?: unknown }).computerId ?? "");
          const { sessionId } = await (await import("./computer-files")).containerForComputer(r.tenantId, computerId);
          if (!sessionId) throw new Error("Local addresses open from a computer task");
          return (await import("./connect")).approveLocal(r.tenantId, sessionId, address);
        },
      }),
      // The bot terminal (run_command, read_output): only bots whose Terminal switch is on, checked per call.
      deskTerminal: (r) => {
        const t = import("./computer-terminal").then((m) => m.deskTerminalFor(r));
        return {
          allowed: async (c) => (await t).allowed(c),
          approval: async (c, cmd) => (await t).approval(c, cmd),
          run: async (c, a) => (await t).run(c, a),
          read: async (c, a) => (await t).read(c, a),
        };
      },
    });
    // Vault items: {{vault:Name}} in a call's arguments is filled in right before the connector runs (vault-items.ts).
    const vault = new PgVault(db(), () => key, cfg.mode);
    // Held steps on a bot's computer follow Settings → Permissions (computer-approvals.ts).
    const judge: GatewayJudge = {
      judge: async (c) => (await import("./computer-approvals")).computerJudge.judge(c),
    };
    g.__izGw = { gateway: new Gateway(store, open, undefined, vault, judge), store, pool, custom, key };
  }
  return g.__izGw;
}

export function userPrincipal(ctx: TenantContext): Principal {
  return {
    key: `user:${ctx.userId}`,
    kind: "user",
    id: ctx.userId,
    label: ctx.email,
    userId: ctx.userId,
    email: ctx.email,
  };
}

export function gatewayHttpError(e: unknown): never {
  if (e instanceof GatewayError) {
    const status = {
      not_found: 404,
      denied: 403,
      cap_reached: 429,
      approval_required: 202,
      bad_request: 400,
      unavailable: 503,
    }[e.code];
    throw new HttpError(status, e.message, e.code);
  }
  throw e;
}

// ---------------------------------------------------------------------------------------------------------------
// Connectors

export function redirectUri(provider: OAuthProvider | "mcp"): string {
  return `${loadConfig().appUrl.replace(/\/+$/, "")}/connectors/callback/${provider}`;
}

function handleFrom(name: string): string {
  const h = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .slice(0, 24)
    .replace(/^_+|_+$/g, "");
  return h || "connector";
}

async function uniqueHandle(tenantId: string, name: string): Promise<string> {
  const base = handleFrom(name);
  // Every space's connectors (a handle is unique in the workspace); github_app is the GitHub tools' scope key.
  const taken = new Set([
    "github_app",
    ...(await systemScope(() => gw().store.listConnectors(tenantId))).map((c) => c.handle),
  ]);
  if (!taken.has(base)) return base;
  for (let i = 2; i < 100; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
  return `${base}_${randomBytes(3).toString("hex")}`;
}

export async function getConnectorRow(ctx: TenantContext, id: string) {
  const [r] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, id))),
  );
  if (!r) throw new HttpError(404, "Not found");
  return r;
}

/** Tools a connector offers: static for ours, asked of the server for external ones (may start it). */
export async function connectorTools(r: ConnectorRecord): Promise<ToolDef[]> {
  const def = builtinKind(r.kind);
  if (def) return offeredTools(r.kind, r.config, def.tools);
  if (r.kind === "computer") return DESKTOP_TOOLS;
  const open = createOpener({
    key: gw().key,
    mode: loadConfig().mode,
    getOAuthApp: async () => null,
    pool: gw().pool,
    customPool: gw().custom,
    mcpRedirect: redirectUri("mcp"),
    saveSecrets: async (t, c, s) => gw().store.saveSecrets(t, c, s),
  });
  return (await open(r)).listTools();
}

export function publicConnector(r: typeof connectors.$inferSelect) {
  const { secretsEnc, config, ...rest } = r;
  const def = builtinKind(r.kind);
  const entry = r.kind === "external" ? loadCatalog().find((e) => e.id === config.catalogId) : undefined;
  if (r.kind === "custom_mcp") {
    return {
      ...rest,
      config,
      hasSecrets: Boolean(secretsEnc),
      label:
        config.transport === "stdio"
          ? "MCP server (command on this server)"
          : `MCP server at ${(() => {
              try {
                return new URL(String(config.url)).host;
              } catch {
                return "?";
              }
            })()}`,
      family: "app",
      auth: String(config.auth ?? "none"),
      provider: null,
      catalog: null,
    };
  }
  return {
    ...rest,
    config,
    hasSecrets: Boolean(secretsEnc),
    label: def?.label ?? entry?.name ?? (r.kind === "computer" ? "Agent computer (beta)" : r.kind),
    family: def?.family ?? "app",
    writeSwitch: def?.writeSwitch === true,
    pastedToken: Boolean(def?.tokenField && secretsEnc && openSecrets(gw().key, r)[def.tokenField.key]),
    auth: def?.auth ?? "token",
    provider: def?.provider ?? null,
    catalog: entry ? { id: entry.id, repo: entry.repo, licence: entry.licence } : null,
  };
}

async function audit(ctx: TenantContext, action: string, targetId: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "connector",
      targetId,
      detail,
    }),
  );
  ctx.log.info(action, { target_id: targetId });
}

export interface NewConnector {
  kind?: string;
  name?: string;
  config?: Record<string, unknown>;
  /** imap: { password }; external: { env: { NAME: value } }; custom_mcp: { headerValue?, env? } */
  secrets?: Record<string, unknown>;
  catalogId?: string;
}

const MAX_CONFIG = 4_000;

function cleanConfig(kind: string, c: Record<string, unknown> | undefined): Record<string, unknown> {
  const config = { ...(c ?? {}) };
  if (JSON.stringify(config).length > MAX_CONFIG) throw new HttpError(400, "Settings are too large");
  if (kind === "imap") {
    try {
      const v = imapConfig(config);
      if (
        loadConfig().mode === "saas" &&
        config.allowPlain === true &&
        process.env.GATEWAY_ALLOW_PRIVATE_HOSTS !== "1"
      ) {
        throw new Error("app.inferazo.com only connects to mail servers over TLS");
      }
      return { ...v, allowPlain: config.allowPlain === true, allowSend: config.allowSend === true };
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  const def = builtinKind(kind);
  if (def?.writeSwitch) config.allowWrite = config.allowWrite === true;
  if (typeof config.mailbox === "string" && config.mailbox && !/^[^\s@]+@[^\s@]+$/.test(config.mailbox)) {
    throw new HttpError(400, "Shared mailbox must be an email address");
  }
  return config;
}

/**
 * Registers a connector for the caller's tenant and gives every member the default scope (read + drafts).
 * Password connectors are tested at once; OAuth ones return the provider's sign-in address.
 */
export async function createConnector(ctx: TenantContext, b: NewConnector) {
  const cfg = loadConfig();
  const kind = String(b.kind ?? "");
  if (kind === "computer")
    throw new HttpError(400, "Add agent computers on the Agent computers page", "use_computers_page");
  const allowed = kindAllowed(kind, cfg.mode);
  if (!allowed.ok) throw new HttpError(403, allowed.reason, "not_in_this_mode");
  const name =
    String(b.name ?? "")
      .trim()
      .slice(0, 80) ||
    (builtinKind(kind)?.label ?? kind);
  const id = crypto.randomUUID();
  let config = cleanConfig(kind, b.config);
  let secrets: Record<string, unknown> = {};
  let status = "pending_auth";

  if (kind === "custom_mcp") {
    const rule = { mode: cfg.mode };
    let cc: ReturnType<typeof checkCustomConfig>;
    try {
      cc = checkCustomConfig(b.config ?? {}, rule);
      if (cc.url) await assertPublicUrl(new URL(cc.url), rule);
    } catch (e) {
      throw new HttpError(400, (e as Error).message, "bad_mcp_server");
    }
    config = { ...cc };
    const sec: CustomSecrets = {};
    if (cc.auth === "header") {
      const v = b.secrets?.headerValue;
      if (typeof v !== "string" || !v) throw new HttpError(400, "Give the header's value (e.g. Bearer …)");
      sec.headerValue = v.slice(0, 4000);
    }
    if (cc.transport === "stdio" && b.secrets?.env && typeof b.secrets.env === "object") {
      const env: Record<string, string> = {};
      for (const [k, v] of Object.entries(b.secrets.env as Record<string, unknown>).slice(0, 30)) {
        if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(k)) throw new HttpError(400, `Bad variable name ${k}`);
        env[k] = String(v).slice(0, 4000);
      }
      sec.env = env;
    }
    secrets = sec as Record<string, unknown>;
    status = cc.auth === "oauth" ? "pending_auth" : "ready";
  } else if (kind === "imap") {
    if (typeof b.secrets?.password !== "string" || !b.secrets.password)
      throw new HttpError(400, "Mailbox password is required");
    secrets = { password: b.secrets.password };
    status = "ready";
  } else if (kind === "local_files") {
    try {
      config = { root: await checkRoot(config.root, process.env) };
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    status = "ready";
  } else if (builtinKind(kind)?.fields?.length || builtinKind(kind)?.tokenField) {
    // Our own connectors set up with typed fields (CalDAV, Jira, Zendesk…) or a pasted token instead of a sign-in.
    const def = builtinKind(kind)!;
    try {
      const pasted = def.tokenField ? String(b.secrets?.[def.tokenField.key] ?? "").trim() : "";
      if (def.fields?.length) {
        const split = splitFields(def.fields, config, b.secrets ?? {});
        const checked = def.checkConfig
          ? await def.checkConfig(split.config, { mode: cfg.mode, env: process.env })
          : split.config;
        config = { ...checked, ...(config.allowWrite === true ? { allowWrite: true } : {}) };
        secrets = split.secrets;
        // A sign-in kind's fields are settings only: it is ready after the sign-in (or a pasted token).
        if (def.auth !== "oauth") status = "ready";
      }
      if (pasted) {
        if (pasted.length > 4000) throw new Error(`${def.tokenField!.label} is too long`);
        secrets = { ...secrets, [def.tokenField!.key]: pasted };
        status = "ready";
      }
    } catch (e) {
      if (e instanceof HttpError) throw e;
      throw new HttpError(400, (e as Error).message);
    }
  } else if (kind === "external") {
    let entry: ReturnType<typeof catalogEntry>;
    try {
      entry = catalogEntry(b.catalogId);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    const given = (b.secrets?.env ?? {}) as Record<string, unknown>;
    const env: Record<string, string> = {};
    const plain: Record<string, string> = {};
    for (const v of entry.env) {
      const val = given[v.name];
      if (typeof val === "string" && val !== "") (v.secret ? env : plain)[v.name] = val.slice(0, 4000);
      else if (v.required && v.default === undefined) throw new HttpError(400, `${entry.name} needs ${v.label}`);
    }
    config = {
      catalogId: entry.id,
      env: plain,
      ...(typeof config.image === "string" && cfg.mode === "onprem" ? { image: config.image } : {}),
    };
    secrets = { env };
    status = "ready";
  }

  const kindDef = builtinKind(kind);
  if (kindDef?.auth === "oauth" && kindDef.provider && status !== "ready") {
    const app = await gw().store.getOAuthApp(ctx.tenantId, kindDef.provider, gw().key);
    if (!app)
      throw new HttpError(409, "Save the app keys for this provider first (step 3 of the wizard)", "no_oauth_app");
  }
  const handle = await uniqueHandle(ctx.tenantId, name);
  const secretsEnc = Object.keys(secrets).length ? sealSecrets(gw().key, ctx.tenantId, id, secrets) : null;
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(connectors)
      .values({ id, tenantId: ctx.tenantId, handle, kind, name, config, secretsEnc, status, createdBy: ctx.userId }),
  );

  // Every member's own session starts with the read tools (+ drafts for mail); bots get nothing until granted.
  const def = builtinKind(kind);
  let tools: ToolDef[] = def?.tools ?? [];
  if (kind === "custom_mcp") {
    await upsertScope(ctx, id, "users", { access: "read", tools: [], approvalTools: [], caps: {} }, false);
    await audit(ctx, "connector.add", id, {
      kind,
      name,
      transport: config.transport,
      url: config.url ?? null,
      auth: config.auth ?? null,
      command: config.command ?? null,
    });
    const authorize = config.auth === "oauth" ? await startOAuth(ctx, id) : null;
    if (!authorize) await testConnector(ctx, id).catch(() => {});
    return { id, handle, authorizeUrl: authorize };
  }
  if (kind === "external") {
    const entry = catalogEntry(config.catalogId);
    tools = []; // unknown until the server runs; filled on the first test
    await upsertScope(ctx, id, "users", { access: "read", tools: [], approvalTools: [], caps: {} }, false);
    await audit(ctx, "connector.add", id, { kind, name, catalog: entry.id, licence: entry.licence });
  } else {
    const d = defaultScope(tools, def?.defaultWriteTools ?? []);
    await upsertScope(ctx, id, "users", d, false);
    await audit(ctx, "connector.add", id, { kind, name });
  }

  let authorize: string | null = null;
  if (def?.auth === "oauth" && status !== "ready") authorize = await startOAuth(ctx, id);
  else if (kind === "imap" || status === "ready") await testConnector(ctx, id).catch(() => {});
  return { id, handle, authorizeUrl: authorize };
}

export async function startOAuth(ctx: TenantContext, connectorId: string): Promise<string> {
  const r = await getConnectorRow(ctx, connectorId);
  if (r.kind === "custom_mcp") return startMcpOAuth(ctx, r);
  const def = builtinKind(r.kind);
  if (!def?.provider || !def.scopes) throw new HttpError(400, "This connector does not use a sign-in");
  const app = await gw().store.getOAuthApp(ctx.tenantId, def.provider, gw().key);
  if (!app)
    throw new HttpError(409, "Save the app keys for this provider first (step 3 of the wizard)", "no_oauth_app");
  const { verifier, challenge } = pkce();
  const state = randomBytes(24).toString("base64url");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(oauthStates).values({
      state,
      tenantId: ctx.tenantId,
      connectorId,
      provider: def.provider as string,
      verifier,
      userId: ctx.userId,
    }),
  );
  return authorizeUrl(app, {
    redirectUri: redirectUri(def.provider),
    scopes: def.scopes(r.config),
    state,
    challenge,
    loginHint: typeof r.config.mailbox === "string" ? undefined : undefined,
  });
}

/**
 * The provider sends the browser back here. The state must exist in the signed-in admin's own tenant and be
 * fresh (15 minutes) and single-use; the code is exchanged with the office's own app keys and PKCE verifier.
 */
export async function finishOAuth(ctx: TenantContext, provider: string, q: URLSearchParams): Promise<string> {
  if (provider === "mcp") return finishMcpOAuth(ctx, q);
  const state = q.get("state") ?? "";
  const [s] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(oauthStates)
      .where(and(eq(oauthStates.tenantId, ctx.tenantId), eq(oauthStates.state, state)))
      .returning(),
  );
  if (!s || s.provider !== provider)
    throw new HttpError(400, "This sign-in link is not valid for this workspace. Start again from Connectors.");
  if (Date.now() - s.createdAt.getTime() > 15 * 60_000)
    throw new HttpError(400, "The sign-in took too long. Start again.");
  if (q.get("error")) {
    await setStatus(
      ctx.tenantId,
      s.connectorId,
      "error",
      `Sign-in refused: ${q.get("error_description") ?? q.get("error")}`.slice(0, 300),
    );
    return s.connectorId;
  }
  const r = await getConnectorRow(ctx, s.connectorId);
  const app = await gw().store.getOAuthApp(ctx.tenantId, provider as OAuthProvider, gw().key);
  if (!app) throw new HttpError(409, "App keys were removed meanwhile");
  let tokens: Awaited<ReturnType<typeof exchangeCode>>;
  try {
    tokens = await exchangeCode(
      app,
      { code: q.get("code") ?? "", verifier: s.verifier, redirectUri: redirectUri(provider as OAuthProvider) },
      endpoints(),
    );
  } catch (e) {
    await setStatus(ctx.tenantId, r.id, "error", (e as Error).message.slice(0, 300));
    return r.id;
  }
  const prev = r.secretsEnc ? openSecrets(gw().key, { ...r, config: r.config }) : {};
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(connectors)
      .set({
        secretsEnc: sealSecrets(gw().key, ctx.tenantId, r.id, { ...prev, tokens }),
        status: "ready",
        lastError: null,
        updatedAt: new Date(),
      })
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, r.id))),
  );
  await audit(ctx, "connector.signed_in", r.id, { provider, scope: tokens.scope ?? null });
  await testConnector(ctx, r.id).catch(() => {});
  return r.id;
}

/** Sign-in to a hand-added MCP server (MCP authorization: discovery, dynamic registration, PKCE). */
async function startMcpOAuth(ctx: TenantContext, r: typeof connectors.$inferSelect): Promise<string> {
  const mode = loadConfig().mode;
  const cc = checkCustomConfig(r.config, { mode });
  if (cc.auth !== "oauth") throw new HttpError(400, "This server does not use a sign-in");
  const state = randomBytes(24).toString("base64url");
  const prev = (r.secretsEnc ? openSecrets(gw().key, r) : {}) as CustomSecrets;
  const save = async (oauth: CustomSecrets["oauth"]) =>
    gw().store.saveSecrets(ctx.tenantId, r.id, sealSecrets(gw().key, ctx.tenantId, r.id, { ...prev, oauth }));
  const p = new ConnectorOAuth({ client: prev.oauth?.client }, redirectUri("mcp"), save, state);
  let url: string | null;
  try {
    url = await startCustomOAuth(cc, p, { mode });
  } catch (e) {
    throw new HttpError(502, `The server's sign-in could not be started: ${(e as Error).message}`.slice(0, 300));
  }
  if (!url) throw new HttpError(409, "Already signed in");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(oauthStates)
      .values({ state, tenantId: ctx.tenantId, connectorId: r.id, provider: "mcp", verifier: "-", userId: ctx.userId }),
  );
  return url;
}

async function finishMcpOAuth(ctx: TenantContext, q: URLSearchParams): Promise<string> {
  const state = q.get("state") ?? "";
  const [s] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(oauthStates)
      .where(and(eq(oauthStates.tenantId, ctx.tenantId), eq(oauthStates.state, state)))
      .returning(),
  );
  if (!s || s.provider !== "mcp")
    throw new HttpError(400, "This sign-in link is not valid for this workspace. Start again from Connectors.");
  if (Date.now() - s.createdAt.getTime() > 15 * 60_000)
    throw new HttpError(400, "The sign-in took too long. Start again.");
  const r = await getConnectorRow(ctx, s.connectorId);
  if (q.get("error")) {
    await setStatus(
      ctx.tenantId,
      r.id,
      "error",
      `Sign-in refused: ${q.get("error_description") ?? q.get("error")}`.slice(0, 300),
    );
    return r.id;
  }
  const mode = loadConfig().mode;
  const prev = (r.secretsEnc ? openSecrets(gw().key, r) : {}) as CustomSecrets;
  let oauth = prev.oauth ?? {};
  const save = async (o: CustomSecrets["oauth"]) => {
    oauth = o ?? {};
    await gw().store.saveSecrets(ctx.tenantId, r.id, sealSecrets(gw().key, ctx.tenantId, r.id, { ...prev, oauth }));
  };
  try {
    await finishCustomOAuth(
      checkCustomConfig(r.config, { mode }),
      new ConnectorOAuth(oauth, redirectUri("mcp"), save),
      q.get("code") ?? "",
      { mode },
    );
  } catch (e) {
    await setStatus(ctx.tenantId, r.id, "error", (e as Error).message.slice(0, 300));
    return r.id;
  }
  await setStatus(ctx.tenantId, r.id, "ready", null);
  await audit(ctx, "connector.signed_in", r.id, { provider: "mcp" });
  await testConnector(ctx, r.id).catch(() => {});
  return r.id;
}

async function setStatus(tenantId: string, id: string, status: string, lastError: string | null) {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(connectors)
      .set({ status, lastError, updatedAt: new Date() })
      .where(and(eq(connectors.tenantId, tenantId), eq(connectors.id, id))),
  );
}

/**
 * The wizard's Test step: one harmless read through the gateway, as the admin, so it lands in the activity
 * log like any other call. External servers are started and asked for their tools; the every-member scope
 * then gets the server's read-only tools if it had none.
 */
export async function testConnector(ctx: TenantContext, id: string) {
  const r = await getConnectorRow(ctx, id);
  const rec: ConnectorRecord = { ...r, status: "ready" };
  const checks: { name: string; ok: boolean; detail: string }[] = [];
  try {
    const tools = await connectorTools(rec);
    checks.push({ name: "Tools", ok: true, detail: tools.map((t) => t.name).join(", ") });
    if (r.kind === "external" || r.kind === "custom_mcp") {
      const entry = r.kind === "external" ? catalogEntry(r.config.catalogId) : null;
      const [sc] = await withTenant(db(), ctx.tenantId, (tx) =>
        tx
          .select()
          .from(gatewayScopes)
          .where(
            and(
              eq(gatewayScopes.tenantId, ctx.tenantId),
              eq(gatewayScopes.connectorId, id),
              eq(gatewayScopes.principal, "users"),
            ),
          ),
      );
      if (sc && sc.tools.length === 0) {
        const reads = tools.filter((t) => (entry ? isReadOnly(entry, t) : t.access === "read")).map((t) => t.name);
        await upsertScope(ctx, id, "users", { access: "read", tools: reads, approvalTools: [], caps: {} }, false);
      }
    } else {
      const own = builtinKind(r.kind)?.probe;
      const probe = (
        own
          ? [own.tool, own.args]
          : (
              {
                mail: ["list_messages", { limit: 1 }],
                calendar: ["list_events", { limit: 1 }],
                files: ["list_files", { limit: 1 }],
              } as Record<string, [string, Record<string, unknown>]>
            )[builtinKind(r.kind)?.family ?? "files"]
      ) as [string, Record<string, unknown>];
      if (r.status !== "ready") await setStatus(ctx.tenantId, id, "ready", null);
      try {
        const res = await gw().gateway.callTool(ctx.tenantId, userPrincipal(ctx), `${r.handle}__${probe[0]}`, probe[1]);
        checks.push({
          name: "Read",
          ok: !res.isError,
          detail: res.isError ? (res.content[0]?.text ?? "") : `${probe[0]} answered`,
        });
        if (res.isError) throw new Error(res.content[0]?.text ?? "failed");
      } catch (e) {
        if (r.status !== "ready") await setStatus(ctx.tenantId, id, r.status, r.lastError);
        throw e;
      }
    }
    const def = builtinKind(r.kind);
    if (def?.family === "mail") {
      const sendOn = r.config.allowSend === true;
      checks.push({
        name: "Send",
        ok: true,
        detail: sendOn ? "allowed by the admin; still off for bots until granted" : "not permitted, as chosen",
      });
    }
    await setStatus(ctx.tenantId, id, "ready", null);
    return { ok: true, checks };
  } catch (e) {
    const msg = e instanceof GatewayError || e instanceof Error ? e.message : String(e);
    await setStatus(ctx.tenantId, id, "error", msg.slice(0, 300));
    checks.push({ name: "Connection", ok: false, detail: msg });
    return { ok: false, checks };
  }
}

export async function deleteConnector(ctx: TenantContext, id: string) {
  const r = await getConnectorRow(ctx, id);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.delete(connectors).where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, id))),
  );
  await gw().pool.stop(`${ctx.tenantId}:${id}`);
  await gw().custom.stop(`${ctx.tenantId}:${id}`);
  await audit(ctx, "connector.remove", id, { kind: r.kind, name: r.name });
}

export async function updateConnector(
  ctx: TenantContext,
  id: string,
  b: {
    name?: string;
    enabled?: boolean;
    usedBy?: string[];
    allowSend?: boolean;
    allowCreate?: boolean;
    allowWrite?: boolean;
    spaceIds?: string[];
    triageCategories?: string[];
  },
) {
  const r = await getConnectorRow(ctx, id);
  const set: Partial<typeof connectors.$inferInsert> = { updatedAt: new Date() };
  if (typeof b.allowWrite === "boolean") {
    if (!builtinKind(r.kind)?.writeSwitch) throw new HttpError(400, "This app has no Allow changes switch");
    set.config = { ...r.config, allowWrite: b.allowWrite };
  }
  if (Array.isArray(b.spaceIds)) set.spaceIds = await cleanSpaceIds(ctx, b.spaceIds);
  if (typeof b.name === "string" && b.name.trim()) set.name = b.name.trim().slice(0, 80);
  if (typeof b.enabled === "boolean") set.status = b.enabled ? (r.status === "off" ? "ready" : r.status) : "off";
  if (Array.isArray(b.usedBy)) set.usedBy = b.usedBy.filter((x) => ["email_triage"].includes(x));
  if (typeof b.allowSend === "boolean") set.config = { ...(set.config ?? r.config), allowSend: b.allowSend };
  if (typeof b.allowCreate === "boolean") set.config = { ...(set.config ?? r.config), allowCreate: b.allowCreate };
  if (Array.isArray(b.triageCategories)) {
    const cats = [...new Set(b.triageCategories.map((c) => String(c).trim().slice(0, 40)).filter(Boolean))].slice(
      0,
      12,
    );
    set.config = { ...(set.config ?? r.config), triageCategories: cats };
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    // One triage mailbox per workspace.
    if (set.usedBy?.includes("email_triage")) {
      const all = await tx.select().from(connectors).where(eq(connectors.tenantId, ctx.tenantId));
      for (const c of all) {
        if (c.id !== id && c.usedBy.includes("email_triage")) {
          await tx
            .update(connectors)
            .set({ usedBy: c.usedBy.filter((u) => u !== "email_triage") })
            .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, c.id)));
        }
      }
    }
    await tx
      .update(connectors)
      .set(set)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, id)));
  });
  await audit(ctx, "connector.change", id, { ...b });
}

/** Only the workspace's General and team spaces (not archived; no one's private space), at most 50; empty = all. */
async function cleanSpaceIds(ctx: TenantContext, raw: unknown[]): Promise<string[]> {
  const ids = [...new Set(raw.filter((x): x is string => typeof x === "string" && /^[\w-]{1,64}$/.test(x)))];
  if (ids.length > 50) throw new HttpError(400, "At most 50 spaces");
  if (!ids.length) return [];
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    systemScope(() =>
      tx
        .select({ id: spaces.id })
        .from(spaces)
        .where(
          and(
            eq(spaces.tenantId, ctx.tenantId),
            inArray(spaces.id, ids),
            isNull(spaces.archivedAt),
            ne(spaces.kind, "private"),
          ),
        ),
    ),
  );
  if (rows.length !== ids.length) throw new HttpError(400, "Unknown space");
  return ids;
}

// ---------------------------------------------------------------------------------------------------------------
// Scopes

export interface ScopeInput {
  access: "read" | "readwrite";
  tools: string[];
  approvalTools: string[];
  caps: Record<string, number>;
}

const PRINCIPAL = /^(users|user:[A-Za-z0-9_-]{1,64}|bot:[A-Za-z0-9_-]{1,64})$/;

export async function upsertScope(
  ctx: TenantContext,
  connectorId: string,
  principal: string,
  s: ScopeInput,
  log = true,
) {
  if (!PRINCIPAL.test(principal)) throw new HttpError(400, "Unknown principal");
  if (principal.startsWith("bot:")) {
    const [b] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(gatewayPrincipals)
        .where(and(eq(gatewayPrincipals.tenantId, ctx.tenantId), eq(gatewayPrincipals.id, principal.slice(4)))),
    );
    if (!b) throw new HttpError(404, "No such bot in this workspace");
  }
  const access = s.access === "readwrite" ? "readwrite" : "read";
  const strings = (v: unknown) =>
    Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, 200) : [];
  const tools = strings(s.tools);
  let approvalTools = strings(s.approvalTools).filter((t) => tools.includes(t));
  // Hand-added MCP servers: a write tool newly granted to someone needs a person's approval by default; the
  // admin can untick it afterwards (it is then no longer "newly granted").
  const [conn] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(connectors)
      .where(and(eq(connectors.tenantId, ctx.tenantId), eq(connectors.id, connectorId))),
  );
  if (conn?.kind === "custom_mcp") {
    const [prev] = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(gatewayScopes)
        .where(
          and(
            eq(gatewayScopes.tenantId, ctx.tenantId),
            eq(gatewayScopes.connectorId, connectorId),
            eq(gatewayScopes.principal, principal),
          ),
        ),
    );
    const had = new Set(prev?.tools ?? []);
    const added = tools.filter((t) => !had.has(t));
    if (added.length) {
      const writes = new Set(
        (await connectorTools({ ...conn, status: "ready" }).catch(() => []))
          .filter((t) => t.access === "write")
          .map((t) => t.name),
      );
      approvalTools = [...new Set([...approvalTools, ...added.filter((t) => writes.has(t))])];
    }
  }
  const caps: Record<string, number> = {};
  for (const [k, v] of Object.entries(s.caps ?? {})) {
    const n = Math.floor(Number(v));
    if (/^[a-z_]{1,32}$/.test(k) && Number.isFinite(n) && n >= 0 && n <= 10_000) caps[k] = n;
  }
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(gatewayScopes)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        connectorId,
        principal,
        access,
        tools,
        approvalTools,
        caps,
      })
      .onConflictDoUpdate({
        target: [gatewayScopes.tenantId, gatewayScopes.connectorId, gatewayScopes.principal],
        set: { access, tools, approvalTools, caps, updatedAt: new Date() },
      }),
  );
  if (log) await audit(ctx, "connector.scope_change", connectorId, { principal, access, tools, approvalTools, caps });
}

export async function listScopes(ctx: TenantContext, connectorId: string) {
  return withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(gatewayScopes)
      .where(and(eq(gatewayScopes.tenantId, ctx.tenantId), eq(gatewayScopes.connectorId, connectorId))),
  );
}

export async function deleteScope(ctx: TenantContext, connectorId: string, principal: string) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(gatewayScopes)
      .where(
        and(
          eq(gatewayScopes.tenantId, ctx.tenantId),
          eq(gatewayScopes.connectorId, connectorId),
          eq(gatewayScopes.principal, principal),
        ),
      ),
  );
  await audit(ctx, "connector.scope_change", connectorId, { principal, removed: true });
}

// ---------------------------------------------------------------------------------------------------------------
// OAuth app keys

export async function saveOAuthApp(
  ctx: TenantContext,
  b: { provider?: string; clientId?: string; clientSecret?: string; directoryId?: string },
) {
  const provider = b.provider;
  if (!isOAuthProvider(provider)) throw new HttpError(400, "Provider must be google, microsoft, hubspot or salesforce");
  const clientId = String(b.clientId ?? "").trim();
  const secret = String(b.clientSecret ?? "").trim();
  if (!/^[A-Za-z0-9._~-]{4,300}$/.test(clientId)) throw new HttpError(400, "That client ID does not look right");
  if (!secret || secret.length > 500) throw new HttpError(400, "Client secret is required");
  // Microsoft: the Entra directory id. Salesforce: the login host (login / test.salesforce.com or the My Domain).
  let directoryId = provider === "microsoft" || provider === "salesforce" ? String(b.directoryId ?? "").trim() : "";
  if (provider === "microsoft" && !/^[A-Za-z0-9.-]{3,100}$/.test(directoryId)) {
    throw new HttpError(400, "Directory (tenant) ID is required for a single-tenant Microsoft app");
  }
  if (provider === "salesforce") {
    try {
      directoryId = salesforceHost(directoryId);
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  const enc = seal({ secret }, gw().key, binding(ctx.tenantId, `oauth:${provider}`));
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(oauthApps)
      .values({ tenantId: ctx.tenantId, provider, clientId, clientSecretEnc: enc, directoryId: directoryId || null })
      .onConflictDoUpdate({
        target: [oauthApps.tenantId, oauthApps.provider],
        set: { clientId, clientSecretEnc: enc, directoryId: directoryId || null, updatedAt: new Date() },
      }),
  );
  await audit(ctx, "connector.app_keys", provider, { provider, clientId });
}

/** General and team spaces (not archived), for the "Spaces that may use it" picker on a connector's page. */
export async function spaceChoices(ctx: TenantContext) {
  return withTenant(db(), ctx.tenantId, (tx) =>
    systemScope(() =>
      tx
        .select({ id: spaces.id, name: spaces.name, kind: spaces.kind })
        .from(spaces)
        .where(and(eq(spaces.tenantId, ctx.tenantId), isNull(spaces.archivedAt), ne(spaces.kind, "private"))),
    ),
  );
}

export async function listOAuthApps(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.select().from(oauthApps).where(eq(oauthApps.tenantId, ctx.tenantId)),
  );
  return rows.map((r) => ({
    provider: r.provider,
    clientId: r.clientId,
    directoryId: r.directoryId,
    redirectUri: redirectUri(r.provider as OAuthProvider),
    updatedAt: r.updatedAt,
  }));
}

// ---------------------------------------------------------------------------------------------------------------
// Bots (gateway principals) and their tokens

const TOKEN_PREFIX = "izgw";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

export async function createBot(ctx: TenantContext, name: string) {
  const n = name.trim().slice(0, 60);
  if (!n) throw new HttpError(400, "Name is required");
  const id = crypto.randomUUID();
  // The tenant id is part of the token, so a lookup never has to search across tenants.
  const token = `${TOKEN_PREFIX}.${ctx.tenantId}.${randomBytes(32).toString("base64url")}`;
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.insert(gatewayPrincipals).values({
      id,
      tenantId: ctx.tenantId,
      kind: "bot",
      name: n,
      tokenHash: sha(token),
      tokenHint: `${token.slice(0, 9)}…${token.slice(-4)}`,
      createdBy: ctx.userId,
    }),
  );
  await audit(ctx, "connector.bot_add", id, { name: n });
  return { id, name: n, token };
}

export async function listBots(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(gatewayPrincipals)
      .where(eq(gatewayPrincipals.tenantId, ctx.tenantId))
      .orderBy(desc(gatewayPrincipals.createdAt)),
  );
  return rows.map(({ tokenHash: _h, ...r }) => r);
}

export async function revokeBot(ctx: TenantContext, id: string) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(gatewayPrincipals)
      .set({ revokedAt: new Date() })
      .where(and(eq(gatewayPrincipals.tenantId, ctx.tenantId), eq(gatewayPrincipals.id, id)))
      .returning(),
  );
  if (!rows.length) throw new HttpError(404, "Not found");
  await audit(ctx, "connector.bot_revoke", id, { name: rows[0]?.name });
}

/** Resolves a bearer token to its tenant and bot, or null. Looks only inside the tenant named in the token. */
export async function principalFromToken(token: string): Promise<{ tenantId: string; principal: Principal } | null> {
  const [prefix, tenantId, secret] = token.split(".");
  if (prefix !== TOKEN_PREFIX || !tenantId || !secret || !/^[A-Za-z0-9_-]{1,128}$/.test(tenantId)) return null;
  const [b] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(gatewayPrincipals)
      .where(and(eq(gatewayPrincipals.tenantId, tenantId), eq(gatewayPrincipals.tokenHash, sha(token)))),
  );
  if (!b || b.revokedAt) return null;
  return { tenantId, principal: { key: `bot:${b.id}`, kind: "bot", id: b.id, label: b.name } };
}

// ---------------------------------------------------------------------------------------------------------------
// Approvals

/**
 * A reviewed held step's summary is "<step> · <reason> · <arguments>" (packages/gateway/src/gateway.ts, judge):
 * the plain step and the review's reason for the card, or nulls for any other approval.
 */
export function reviewedParts(argsSummary: string): { step: string | null; reason: string | null } {
  const parts = argsSummary.split(" · ");
  if (parts.length < 3 || !/^(Press|Type|Sign in)\b/.test(parts[0]!)) return { step: null, reason: null };
  return { step: parts[0]!, reason: parts[1]! };
}

const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);

/**
 * The bot's person: someone who is not an admin may see and decide a computer step's approval when they started
 * that bot's computer task (in the chat, startedBy is the person who asked). Admins see and decide every approval.
 */
async function personsBots(ctx: TenantContext): Promise<Set<string>> {
  // Settings → Vault → Who can do what: "Members can approve computer steps for tasks they started" (on by default)
  const { loadVaultSwitches } = await import("./vault-switches");
  if (!(await loadVaultSwitches(ctx.tenantId)).membersApproveComputer) return new Set();
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ botId: computerSessions.botId })
      .from(computerSessions)
      .where(
        and(
          eq(computerSessions.tenantId, ctx.tenantId),
          eq(computerSessions.startedBy, ctx.userId),
          inArray(computerSessions.status, ["starting", "running", "waiting_approval", "waiting_person", "paused"]),
        ),
      ),
  );
  return new Set(rows.map((r) => `bot:${r.botId}`));
}

export async function listApprovals(ctx: TenantContext, status = "pending", id?: string) {
  if (!isAdmin(ctx)) {
    const mine = await personsBots(ctx);
    if (!mine.size) return [];
    return (await listAllApprovals(ctx, status, id)).filter(
      (a) => a.connectorKind === "computer" && mine.has(a.principal),
    );
  }
  return listAllApprovals(ctx, status, id);
}

async function listAllApprovals(ctx: TenantContext, status: string, id?: string) {
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: gatewayApprovals.id,
        connectorId: gatewayApprovals.connectorId,
        connector: connectors.name,
        connectorKind: connectors.kind,
        principal: gatewayApprovals.principal,
        tool: gatewayApprovals.tool,
        argsSummary: gatewayApprovals.argsSummary,
        status: gatewayApprovals.status,
        resultSummary: gatewayApprovals.resultSummary,
        createdAt: gatewayApprovals.createdAt,
      })
      .from(gatewayApprovals)
      .innerJoin(
        connectors,
        and(eq(connectors.tenantId, gatewayApprovals.tenantId), eq(connectors.id, gatewayApprovals.connectorId)),
      )
      .where(
        and(
          eq(gatewayApprovals.tenantId, ctx.tenantId),
          id ? eq(gatewayApprovals.id, id) : eq(gatewayApprovals.status, status),
        ),
      )
      .orderBy(desc(gatewayApprovals.createdAt))
      .limit(100),
  );
  const bots = new Map((await listBots(ctx)).map((b) => [`bot:${b.id}`, b.name]));
  // A computer step's own words, as the session's step log has them ('Click button "Submit order"') and its website
  const ids = rows.filter((r) => r.connectorKind === "computer").map((r) => r.id);
  const said = new Map<string, { summary: string; url: string | null }>();
  if (ids.length) {
    const steps = await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select({
          approvalId: computerSessionSteps.approvalId,
          summary: computerSessionSteps.summary,
          url: computerSessionSteps.url,
        })
        .from(computerSessionSteps)
        .where(
          and(
            eq(computerSessionSteps.tenantId, ctx.tenantId),
            eq(computerSessionSteps.kind, "approval"),
            inArray(computerSessionSteps.approvalId, ids),
          ),
        ),
    );
    for (const x of steps) if (x.approvalId) said.set(x.approvalId, { summary: x.summary, url: x.url });
  }
  return rows.map((r) => {
    const reviewed = reviewedParts(r.argsSummary);
    const plain = approvalWords(r.tool, r.argsSummary);
    const log = said.get(r.id);
    const fromLog = log ? stepOnSite(log.summary, log.url) : null;
    return {
      ...r,
      who: bots.get(r.principal) ?? r.principal,
      // Always words, never the stored JSON (the card and the chat show these; argsSummary stays for the log).
      step: reviewed.step ?? fromLog ?? plain.step,
      reason: reviewed.reason ?? plain.reason,
    };
  });
}

/** 'Click button "Submit order"' + its page -> 'Click button "Submit order" on shop.example.com'. */
function stepOnSite(summary: string, url: string | null): string {
  const s = summary
    .replace(/^Waiting for your approval:\s*/i, "")
    .trim()
    .replace(/[.]+$/, "");
  let h = "";
  try {
    h = url && /^https?:/.test(url) ? new URL(url).hostname.replace(/^www\./, "") : "";
  } catch {}
  return h && !s.toLowerCase().includes(h) ? `${s} on ${h}` : s;
}

/** One approval, whatever its status (the chat's computer approval card polls it). */
export async function getGatewayApproval(ctx: TenantContext, id: string) {
  const [a] = await listApprovals(ctx, "pending", id);
  if (!a) throw new HttpError(404, "Not found");
  return a;
}

export async function decideApproval(ctx: TenantContext, id: string, decision: "approve" | "reject") {
  const a = await gw().store.getApproval(ctx.tenantId, id);
  if (!a) throw new HttpError(404, "Not found");
  if (!isAdmin(ctx)) {
    if (!(await listApprovals(ctx, "pending", id)).length)
      throw new HttpError(403, "Only an admin or the person who asked the bot can decide this", "forbidden");
    // A step that uses a saved payment card: a member approves it only when the admin allows it.
    const { loadVaultSwitches } = await import("./vault-switches");
    if (decision === "approve" && !(await loadVaultSwitches(ctx.tenantId)).membersUseCards) {
      const names = vaultRefs(a.args).map((r) => r.name);
      const kinds = names.length
        ? await (await import("./vault"))
            .pgVault()
            .kindsOf(ctx.tenantId, names)
            .catch(() => names.map((name) => ({ name, kind: "payment" })))
        : [];
      if (kinds.some((k) => k.kind === "payment"))
        throw new HttpError(403, "This step uses a saved payment card: an admin approves it", "card_admin_only");
    }
  }
  const me = userPrincipal(ctx);
  if (decision === "reject") {
    await gw().gateway.reject(ctx.tenantId, id, me).catch(gatewayHttpError);
    await audit(ctx, "connector.approval_reject", a.connectorId, { approval: id, tool: a.tool });
    return { status: "rejected" };
  }
  let requester: Principal;
  if (a.principal.startsWith("bot:")) {
    const bot = (await listBots(ctx)).find((b) => `bot:${b.id}` === a.principal);
    requester = { key: a.principal, kind: "bot", id: a.principal.slice(4), label: bot?.name ?? "bot" };
  } else {
    requester = { key: a.principal, kind: "user", id: a.principal.slice(5), label: a.principal };
  }
  await audit(ctx, "connector.approval_approve", a.connectorId, { approval: id, tool: a.tool });
  const r = await gw().gateway.approve(ctx.tenantId, id, me, requester).catch(gatewayHttpError);
  return { status: r.isError ? "failed" : "approved", result: (r.content[0]?.text ?? "").slice(0, 2000) };
}

export { BUILTIN_KINDS };
