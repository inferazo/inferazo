/**
 * Wiring shared by the worker process and the tests: the gateway, the sandbox, the scribe pipeline.
 */

import {
  ContactsGateway,
  CreateGateway,
  checkWatchUrl,
  DockerSandbox,
  DocsGateway,
  GitHubGateway,
  getBot,
  InboxGateway,
  InProcessSandbox,
  type McpGateway,
  ModelUnavailableError,
  RoutinesGateway,
  ragDocumentIndex,
  resolveBotModel,
  type Sandbox,
  StubGateway,
  siteAllowList,
  TasksGateway,
  type TriggerSources,
  VaultGateway,
  WorkspaceDocsGateway,
} from "@inferazo/bots";
import { ComputerToolGateway, webComputerDeps } from "@inferazo/bots/computer-tool";
import { ConnectorGateway } from "@inferazo/bots/connectors";
import { ThisComputerGateway, webThisComputerDeps } from "@inferazo/bots/this-computer-tool";
import { type AppConfig, LocalStorage } from "@inferazo/core";
import { createEnabled } from "@inferazo/create/enabled";
import { type Db, type EncryptionDeps, PgSpendMeter, visibleKnowledgeIds, withTenant } from "@inferazo/db";
import {
  assertAllowedHost,
  builtinKind,
  createOpener,
  ExternalPool,
  Gateway,
  installKey,
  offeredTools,
  PgGatewayStore,
  PgVault,
} from "@inferazo/gateway";
import { createEmbeddingsClient, createLocalProvider, createOpenRouterProvider } from "@inferazo/models";
import { indexDocText, TenantVectorStore } from "@inferazo/rag";
import type { ScribeDeps, ScribeModel } from "@inferazo/scribe";
import { botMailSender } from "./botmail";

/**
 * The tool gateway for bot runs: the M3 MCP gateway over the tenant's connectors (default), or the
 * in-memory stub (GATEWAY=stub: fake mail/calendar/files for demos and tests; touches nothing real).
 */
export function gatewayFromEnv(db: Db, cfg: AppConfig, env = process.env): McpGateway {
  const docs = new WorkspaceDocsGateway(toolGateway(db, cfg, env), documentIndex(cfg, db));
  // Ask → Create's tools (make_carousel, make_video, cut_clips, add_captions): they queue work the web app renders.
  const create = new CreateGateway(db, docs, {
    mode: cfg.mode,
    enabled: createEnabled(cfg.mode, env),
    appUrl: cfg.appUrl,
    env,
  });
  const vault = new PgVault(
    db,
    () => installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret }),
    cfg.mode,
  );
  // A bot's own email inbox (bot-inbox.ts) in front: its sending limits are checked before any approval.
  // GitHub (github.ts): the github_app tools on repositories mapped under Chat apps, with each repository's reply rule.
  return new GitHubGateway(
    new InboxGateway(
      new VaultGateway(
        new ContactsGateway(
          db,
          new TasksGateway(db, new DocsGateway(new RoutinesGateway(db, create, cfg.mode), docsToolDeps(db, cfg))),
        ),
        vault,
      ),
      { db, mode: cfg.mode, sender: botMailSender(cfg, env) },
    ),
    {
      db,
      key: installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret }),
      apiUrl: env.GITHUB_API_URL || undefined,
    },
  );
}

/** Docs and files for bots (packages/bots/src/docs-tool.ts): rendered by the parser service, stored per tenant. */
export function docsToolDeps(db: Db, cfg: AppConfig) {
  const store = new TenantVectorStore({
    url: cfg.qdrantUrl,
    apiKey: cfg.qdrantApiKey,
    collection: cfg.qdrantCollection,
    dim: cfg.embeddingDim,
    // Spaces: a bot run (broker, inside the run's space scope) searches only its space's documents and docs.
    visibleDocumentIds: (tenantId) => visibleKnowledgeIds(db, tenantId),
  });
  const embedder = createEmbeddingsClient({ baseUrl: cfg.embedderUrl, model: cfg.embeddingModel });
  return {
    db,
    parserUrl: cfg.parserUrl,
    files: new LocalStorage(cfg.storageDir),
    index: async (tenantId: string, doc: { id: string; title: string; body: string }) => {
      await indexDocText(store, (t) => embedder.embed(t), tenantId, doc);
    },
  };
}

/** The workspace's indexed documents, read the same way Ask reads them (Qdrant filtered by tenant_id). */
export function documentIndex(cfg: AppConfig, db: Db) {
  const store = new TenantVectorStore({
    url: cfg.qdrantUrl,
    apiKey: cfg.qdrantApiKey,
    collection: cfg.qdrantCollection,
    dim: cfg.embeddingDim,
    // Spaces: a bot run (broker, inside the run's space scope) searches only its space's documents and docs.
    visibleDocumentIds: (tenantId) => visibleKnowledgeIds(db, tenantId),
  });
  const embedder = createEmbeddingsClient({ baseUrl: cfg.embedderUrl, model: cfg.embeddingModel });
  return ragDocumentIndex({ embed: (t) => embedder.embed(t), store });
}

/** A bot's own memory embeds with the same local embedder as documents (packages/bots/src/memory-tool.ts). */
export function botMemoryFromConfig(cfg: AppConfig) {
  const embedder = createEmbeddingsClient({ baseUrl: cfg.embedderUrl, model: cfg.embeddingModel });
  return { embed: (t: string[]) => embedder.embed(t) };
}

function toolGateway(db: Db, cfg: AppConfig, env: NodeJS.ProcessEnv): McpGateway {
  const kind = env.GATEWAY ?? "connectors";
  if (kind === "stub") return new StubGateway();
  if (kind !== "connectors") throw new Error(`GATEWAY=${kind} is not known (connectors | stub)`);
  const key = installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
  const store = new PgGatewayStore(db);
  const open = createOpener({
    key,
    mode: cfg.mode,
    getOAuthApp: (t, p) => store.getOAuthApp(t, p, key),
    saveSecrets: (t, c, s) => store.saveSecrets(t, c, s),
    pool: new ExternalPool(),
  });
  const connectors = new ConnectorGateway({
    gateway: new Gateway(store, open, undefined, new PgVault(db, () => key, cfg.mode)),
    store,
    toolsOf: async (r) => {
      const def = builtinKind(r.kind);
      return def ? offeredTools(r.kind, r.config, def.tools) : (await open(r)).listTools();
    },
    botName: async (tenantId, botId) =>
      (await withTenant(db, tenantId, (tx) => getBot(tx, tenantId, botId)))?.name ?? "bot",
  });
  const web = (env.WEB_INTERNAL_URL || cfg.appUrl).replace(/\/+$/, "");
  // This computer: open a file / run a command on the person's own computer through the desktop app, which asks
  // them every time (packages/bots/src/this-computer-tool.ts).
  const own = (inner: McpGateway) => new ThisComputerGateway(inner, webThisComputerDeps(web, cfg.appSecret));
  // The computer tool: <computer>.use on each of the workspace's computers; the web app starts the session and
  // reports progress and the result in the chat (packages/bots/src/computer-tool.ts).
  return own(
    new ComputerToolGateway(
      connectors,
      webComputerDeps(web, cfg.appSecret, async (tenantId) =>
        (await store.listConnectors(tenantId))
          .filter((c) => c.tenantId === tenantId && c.kind === "computer" && c.status === "ready")
          .map((c) => ({ handle: c.handle, name: c.name })),
      ),
    ),
  );
}

/**
 * What the polled triggers look at: the tenant's own connectors (opened directly, read tools and draft_reply only),
 * and web pages on the workspace's site allow-list (GET only, no cookies, public addresses only in the trial,
 * redirects checked again, 2 MB and 15 s at most).
 */
export function triggerSources(db: Db, cfg: AppConfig, env = process.env, f: typeof fetch = fetch): TriggerSources {
  const key = installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
  const store = new PgGatewayStore(db);
  const open = createOpener({
    key,
    mode: cfg.mode,
    getOAuthApp: (t, p) => store.getOAuthApp(t, p, key),
    saveSecrets: (t, c, s) => store.saveSecrets(t, c, s),
    pool: new ExternalPool(),
  });
  const ALLOWED = new Set(["list_messages", "read_message", "get_attachment", "list_files", "draft_reply"]);
  const record = async (tenantId: string, connectorId: string) => {
    const r = await store.getConnector(tenantId, connectorId);
    if (!r || r.tenantId !== tenantId) throw new Error("the connector is gone");
    if (r.status !== "ready") throw new Error(`${r.name} is not connected`);
    return r;
  };
  return {
    async connectorTool(tenantId, connectorId, tool, args) {
      if (!ALLOWED.has(tool)) throw new Error(`${tool} is not used by triggers`);
      const inst = await open(await record(tenantId, connectorId));
      try {
        const res = await inst.callTool(tool, args);
        const text = res.content.map((c) => c.text).join("\n");
        if (res.isError) throw new Error(text.slice(0, 200));
        return text;
      } finally {
        await inst.close?.().catch(() => {});
      }
    },
    async mailboxAddresses(tenantId, connectorId) {
      const c = (await record(tenantId, connectorId)).config;
      return [c.address, c.user, c.account, c.email].filter(
        (x): x is string => typeof x === "string" && x.includes("@"),
      );
    },
    async fetchPage(tenantId, url) {
      const allow = await withTenant(db, tenantId, (tx) => siteAllowList(tx, tenantId, cfg.mode));
      let u = checkWatchUrl(url, allow);
      for (let hop = 0; hop < 4; hop++) {
        await assertAllowedHost(u.hostname, cfg.mode, env);
        const r = await f(u, {
          method: "GET",
          redirect: "manual",
          headers: { "user-agent": "InferazoPageWatch/1.0", accept: "text/html,text/plain;q=0.9,*/*;q=0.1" },
          signal: AbortSignal.timeout(15_000),
        });
        if (r.status >= 300 && r.status < 400 && r.headers.get("location")) {
          u = checkWatchUrl(new URL(r.headers.get("location")!, u).toString(), allow);
          continue;
        }
        if (!r.ok) throw new Error(`${u.hostname} answered ${r.status}`);
        const reader = r.body?.getReader();
        if (!reader) return "";
        const parts: Uint8Array[] = [];
        let n = 0;
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          n += value.byteLength;
          if (n > 2 * 1024 * 1024) {
            await reader.cancel();
            break;
          }
          parts.push(value);
        }
        return Buffer.concat(parts).toString("utf8");
      }
      throw new Error("too many redirects");
    },
  };
}

export function sandboxFromEnv(env = process.env): Sandbox {
  const kind = env.BOT_SANDBOX ?? "docker";
  if (kind === "docker") {
    return new DockerSandbox({
      image: env.BOT_SANDBOX_IMAGE ?? "inferazo/bot-sandbox:latest",
      network: env.BOT_SANDBOX_NETWORK ?? "inferazo-bots",
      memoryMb: Number(env.BOT_SANDBOX_MEMORY_MB ?? 512),
      cpus: Number(env.BOT_SANDBOX_CPUS ?? 1),
    });
  }
  // Bots must run sandboxed. In-process is for local development only and refused in production.
  if (kind === "inprocess" && env.NODE_ENV !== "production") return new InProcessSandbox();
  throw new Error(`BOT_SANDBOX=${kind} is not allowed here`);
}

export function scribeDeps(db: Db, cfg: AppConfig, env = process.env): ScribeDeps {
  return {
    db,
    files: new LocalStorage(cfg.storageDir),
    stt: { url: env.STT_URL ?? "http://localhost:8092", apiKey: env.STT_API_KEY || undefined, model: env.STT_MODEL },
    meter: new PgSpendMeter(db),
    // saas: OpenRouter (ZDR). onprem: this server's own model only; clinical text is never sent to a
    // cloud source from the scribe unless an admin later allows OpenRouter for "scribe".
    model: async (tenantId): Promise<ScribeModel> => {
      const t = await withTenant(db, tenantId, (tx) =>
        resolveBotModel(tx, cfg, tenantId, { model: null, modelSourceId: null }, "scribe"),
      ).catch((e) => {
        throw e instanceof ModelUnavailableError ? new Error(e.message) : e;
      });
      const provider =
        t.kind === "openrouter"
          ? createOpenRouterProvider({ apiKey: t.apiKey ?? "", baseUrl: t.baseUrl, defaultModel: t.model })
          : createLocalProvider({ baseUrl: t.baseUrl, apiKey: t.apiKey, defaultModel: t.model });
      return { provider, model: t.model, metered: t.metered, pricing: t.pricing };
    },
  };
}

/** What the content encryption job touches: the database, the workspace's files and its passages in Qdrant. */
export function encryptionDeps(db: Db, cfg: AppConfig): EncryptionDeps {
  const store = new TenantVectorStore({
    url: cfg.qdrantUrl,
    apiKey: cfg.qdrantApiKey,
    collection: cfg.qdrantCollection,
    dim: cfg.embeddingDim,
  });
  return { db, files: new LocalStorage(cfg.storageDir), vectors: store };
}
