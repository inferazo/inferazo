import { type ChildProcess, spawn } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import type { TestProject } from "vitest/node";
import { runMigrations } from "../../packages/db/src/migrate";
import { startFakeProviders } from "../../packages/gateway/test/fake-providers";
import { startFakeMedia } from "../../packages/media/test/fake-media";
import { T } from "./env";
import { startFakeChat } from "./fake-chat";
import { startFakeLlm } from "./fake-llm";
import { startFakeResend } from "./fake-resend";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");

async function waitFor(url: string, ms = 90_000): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function freshDb(name: string) {
  const c = new pg.Client({ connectionString: T.ownerUrl });
  await c.connect();
  await c.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
  await c.query(`CREATE DATABASE ${name}`);
  await c.end();
  await runMigrations({ ownerUrl: T.ownerUrlFor(name), appUser: "inferazo_app", appPassword: "inferazo_app" });
}

function startWeb(port: number, env: Record<string, string>): ChildProcess {
  const p = spawn(
    "pnpm",
    ["--filter", "@inferazo/web", "exec", "next", "start", "-p", String(port), "-H", "127.0.0.1"],
    {
      cwd: root,
      env: { ...process.env, ...env, NEXT_TELEMETRY_DISABLED: "1", BETTER_AUTH_TELEMETRY: "0", NODE_ENV: "production" },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  const logs: string[] = [];
  // IT_WEB_LOG_DIR=<folder> keeps each server's whole log there (web-<port>.log), for debugging a failing suite.
  const keep = process.env.IT_WEB_LOG_DIR ? path.join(process.env.IT_WEB_LOG_DIR, `web-${port}.log`) : null;
  const add = (d: unknown) => {
    logs.push(String(d));
    if (keep) appendFileSync(keep, String(d));
  };
  p.stdout?.on("data", add);
  p.stderr?.on("data", add);
  p.on("exit", (code) => {
    if (code && code !== 0 && code !== 143) console.error(`web :${port} exited ${code}\n${logs.join("").slice(-3000)}`);
  });
  return p;
}

export default async function setup(project: TestProject) {
  for (const u of [`${T.parser}/health`, `${T.embedder}/health`, `${T.qdrant}/readyz`]) await waitFor(u, 120_000);
  await freshDb("iz_saas");
  await freshDb("iz_onprem");
  await freshDb("iz_unit");
  await freshDb("iz_onprem_conn");
  // Each run gets its own Qdrant collections.
  const run = Date.now().toString(36);
  const fake = await startFakeLlm();
  // Google and Microsoft stand-ins (OAuth, Gmail, Graph, Calendar, Drive): no real accounts in tests.
  const providers = await startFakeProviders();
  // Picture, video and speech services (OpenAI-compatible + ComfyUI) stand-in: no models are run.
  const media = await startFakeMedia();
  // Resend's receiving API stand-in, for bot email on Inferazo Cloud.
  const resend = await startFakeResend();
  // Slack's Web API and Microsoft's Bot Framework stand-ins, for Teams and Slack.
  const chat = await startFakeChat(readFileSync(path.join(root, "tests/fixtures/scribe/s00_sore_throat.webm")));
  const tmp = mkdtempSync(path.join(os.tmpdir(), "iz-it-"));
  const officeDir = path.join(realpathSync(tmp), "office");
  mkdirSync(path.join(officeDir, "Leases"), { recursive: true });
  writeFileSync(path.join(officeDir, "Leases", "kiln-lease.txt"), "Kiln & Co lease. Notice period: 90 days.\n");
  writeFileSync(path.join(officeDir, "handbook.md"), "# Office handbook\nThe office opens at 8.\n");
  // Content encryption at rest: every server (and the in-process brokers and workers some tests run) uses the same
  // master key (from APP_SECRET) and key store, as web and worker do in production.
  const keyStore = path.join(tmp, "keys");
  process.env.APP_SECRET ??= "test-secret-test-secret-test-secret";
  process.env.CONTENT_KEY_STORE_DIR = keyStore;
  const common = {
    CONTENT_KEY_STORE_DIR: keyStore,
    // Inferazo Connect: the key its tunnel tickets are signed with (connect.test.ts runs its own tunnel hub with it;
    // there is no egress proxy in the suite, so DESK_EGRESS_URL stays unset and nothing else changes).
    DESK_EGRESS_TOKEN: "it-desk-egress-token",
    QDRANT_URL: T.qdrant,
    PARSER_URL: T.parser,
    EMBEDDER_URL: T.embedder,
    MAIL_TRANSPORT: "outbox",
    APP_SECRET: "test-secret-test-secret-test-secret",
    BETTER_AUTH_SECRET: "test-auth-secret-test-auth-secret-xx",
    LOG_LEVEL: "warn",
    // M5: the coding agent and agent computers run as in-process fakes (no docker sandboxes in the suite);
    // repositories may be local bare repos and fake GitHub/GitLab APIs on 127.0.0.1.
    CODING_RUNNER: "fake",
    CODING_ALLOW_LOCAL_REMOTES: "1",
    COMPUTERS_RUNNER: "fake",
    // Playbook checks run on "Check now" in the tests; the weekly scheduler would take the one desktop mid-test.
    PLAYBOOK_CHECK_LOOP: "0",
    // Phone notifications: check for new approvals every half second (tests/integration/custom-mcp.test.ts).
    PUSH_INTERVAL_MS: "500",
    SPEND_ALERT_INTERVAL_MS: "500",
    // Meeting bot: an in-process fake joins, "records" a short clip and leaves (no browser container in the suite).
    MEET_RUNNER: "fake",
    MEET_FAKE_AUDIO: path.join(root, "tests/fixtures/scribe/s00_sore_throat.webm"),
    // Bot tools in the web app's catalog: the fake demo tools (the connector path is tested in bots.test.ts).
    GATEWAY: "stub",
    // Ask → Voice speech to text: the stack's real STT service.
    STT_URL: T.stt,
    // Ask → Data: a 3-second query limit, so the "endless query is stopped" tests are quick (data.test.ts).
    DATA_QUERY_TIMEOUT_MS: "3000",
    // WhatsApp Cloud API and Telegram Bot API stand-ins (fake-chat.ts).
    WHATSAPP_API_URL: `${chat.url}/wa`,
    TELEGRAM_API_URL: `${chat.url}/tg`,
    // Microsoft sign-in and Graph stand-ins for Teams transcripts (fake-chat.ts).
    MEET_MS_LOGIN_URL: `${chat.url}/ms`,
    MEET_GRAPH_URL: `${chat.url}/graph`,
    FAKE_CHAT_URL: chat.url,
    ...providers.env,
  };
  const saas = {
    ...common,
    INFERAZO_MODE: "saas",
    APP_URL: `http://127.0.0.1:${T.saasPort}`,
    // Bot email is off on Inferazo Cloud unless the operator switches it on (botmail.ts botMailUnavailable).
    BOTMAIL_IN_SAAS: "1",
    RESEND_INBOUND_WEBHOOK_SECRET: `whsec_${Buffer.from("test-resend-signing-secret-0123").toString("base64")}`,
    RESEND_API_URL: resend.url,
    RESEND_API_KEY: "re_test_key",
    SLACK_API_URL: `${chat.url}/slack`,
    BOTFRAMEWORK_OPENID_URL: `${chat.url}/bf/openid`,
    BOTFRAMEWORK_TOKEN_URL: `${chat.url}/bf/token/{tenant}`,
    BOTFRAMEWORK_TEST_HOSTS: new URL(chat.url).host,
    DATABASE_URL: T.appUrl("iz_saas"),
    QDRANT_COLLECTION: `it_saas_${run}`,
    STORAGE_DIR: path.join(tmp, "saas-files"),
    BACKUP_DIR: path.join(tmp, "saas-backups"),
    MAIL_OUTBOX_DIR: path.join(tmp, "saas-outbox"),
    OPENROUTER_API_KEY: "test-key-not-real",
    // Agent computers run in this saas server too, so tenant isolation is tested over HTTP with two tenants;
    // the default hosted-trial state (off, "runs on your own server") is covered by unit tests.
    COMPUTERS_IN_SAAS: "1",
    // Coding runs here (fake runner) so tenant isolation is tested over HTTP; the default demo state is a unit test.
    CODING_IN_SAAS: "1",
    // Ask → Code workspace: on here, with the in-process fake sandbox (code-workspace.test.ts); a fake GitHub API on
    // a fixed port and bare repositories under a folder stand in for GitHub. The real sandbox is
    // code-workspace.docker.test.ts (needs Docker).
    CODE_WORKSPACE_IN_SAAS: "1",
    CODE_WS_RUNNER: "fake",
    CODE_WS_DIR: path.join(tmp, "saas-codespace"),
    CODE_GITHUB_API: `http://127.0.0.1:${T.codeForgePort}`,
    CODE_GIT_CLONE_BASE: `file://${path.join(realpathSync(tmp), "forge")}`,
    OPENROUTER_BASE_URL: `${fake.url}/api/v1`,
    // Ask's Web switch and Deep research: the fake's stand-in SearXNG, whose result pages are on 127.0.0.1.
    SEARXNG_URL: `${fake.url}/searxng`,
    WEB_READER_ALLOW_PRIVATE: "1",
    // Hosted search services (Exa, Brave API, Tavily...): every provider's API is the fake's /providers/<kind>.
    SEARCH_PROVIDER_BASE_URL: `${fake.url}/providers`,
    // Images & video and Voice are off on Inferazo Cloud unless the operator switches them on with a service;
    // switched on here so tenant isolation is tested over HTTP (the default demo state is a unit test).
    MEDIA_IN_SAAS: "1",
    VOICE_IN_SAAS: "1",
    MEDIA_SAAS_IMAGES_URL: `${media.url}/v1`,
    MEDIA_SAAS_IMAGES_KIND: "openai",
    MEDIA_SAAS_VIDEO_URL: `${media.url}/v1`,
    VOICE_SAAS_URL: `${media.url}/v1`,
    VOICE_SAAS_CLONING: "1",
    // Ask → Create: on here with the fake renderer (real renders are packages/create/test/render-golden.test.ts).
    CREATE_IN_SAAS: "1",
    CREATE_RENDER: "fake",
    CREATE_RENDER_DIR: path.join(tmp, "saas-render"),
    CREATE_POLL_MS: "300",
    TRIAL_CREATE_PER_DAY: "8",
    // Inferazo Cloud billing with the fake payment provider (cloud-billing.test.ts); no real payments in the suite.
    BILLING_PROVIDER: "fake",
    // Cloud desktops: robots.txt is not fetched in the suite (no network).
    CLOUD_DESKS_ROBOTS: "0",
    FAKE_BILLING_SECRET: "it-fake-billing-secret",
    BILLING_LOOP_MS: "500",
  };
  const onprem = {
    ...common,
    INFERAZO_MODE: "onprem",
    SEARCH_PROVIDER_BASE_URL: `${fake.url}/providers`,
    APP_URL: `http://127.0.0.1:${T.onpremPort}`,
    DATABASE_URL: T.appUrl("iz_onprem"),
    QDRANT_COLLECTION: `it_onprem_${run}`,
    STORAGE_DIR: path.join(tmp, "onprem-files"),
    MAIL_OUTBOX_DIR: path.join(tmp, "onprem-outbox"),
    BACKUP_DIR: path.join(tmp, "onprem-backups"),
    // Updates: bundles and approvals in a folder; the test writes its own throwaway signing key's public half here.
    UPDATES_DIR: path.join(tmp, "onprem-updates"),
    UPDATE_KEYS_DIR: path.join(tmp, "update-keys"),
    INFERAZO_RECIPE_VERSION: "2026.12",
    // One preview server per machine (port 3091): only the saas test server runs code workspaces.
    CODE_WORKSPACE: "0",
    LOCAL_MODEL_URL: `${fake.url}/v1`,
    LOCAL_MODEL_NAME: "local-qwen",
    // Cloud desktops (cloud-desktops.test.ts): this install may link to the saas test server, over plain http.
    CLOUD_DESKS_URL: `http://127.0.0.1:${T.saasPort}`,
    CLOUD_DESKS_ALLOW_HTTP: "1",
    // OpenRouter base for sources an on-prem admin adds; points at the fake too.
    OPENROUTER_BASE_URL: `${fake.url}/api/v1`,
    // Connectors: folders under this root; external MCP servers in docker reach the host's fake APIs.
    FILES_ALLOWED_ROOTS: officeDir,
    GATEWAY_DOCKER_EXTRA_HOSTS: "host.docker.internal:host-gateway",
    // Remote access: requests carrying this secret count as "from outside"; the tunnel's status page and the
    // outside address are a small server remote-access.test.ts starts.
    REMOTE_INGRESS_SECRET: "it-remote-entry-secret-0123456789",
    REMOTE_CONFIG_DIR: path.join(tmp, "onprem-remote"),
    REMOTE_TUNNEL_STATUS_URL: `http://127.0.0.1:${T.remoteFakePort}/api/status`,
    REMOTE_HEALTH_URL: `http://127.0.0.1:${T.remoteFakePort}`,
  };
  const onpremConn = {
    ...onprem,
    APP_URL: `http://127.0.0.1:${T.onpremConnPort}`,
    DATABASE_URL: T.appUrl("iz_onprem_conn"),
    QDRANT_COLLECTION: `it_onprem_conn_${run}`,
    STORAGE_DIR: path.join(tmp, "onprem-conn-files"),
    MAIL_OUTBOX_DIR: path.join(tmp, "onprem-conn-outbox"),
  };
  // Inferazo Cloud as shipped (no operator media services): Voice and Images make media through OpenRouter, here the
  // fake OpenRouter media endpoints in packages/media/test/fake-media.ts. No real spend.
  // Create stays off here: this server shares iz_saas, and its render loop would take the saas server's jobs.
  const { MEDIA_IN_SAAS: _m, VOICE_IN_SAAS: _v, CREATE_IN_SAAS: _c, ...saasBase } = saas;
  const saasTrial = {
    ...saasBase,
    APP_URL: `http://127.0.0.1:${T.saasTrialPort}`,
    STORAGE_DIR: path.join(tmp, "saas-trial-files"),
    MAIL_OUTBOX_DIR: path.join(tmp, "saas-trial-outbox"),
    // Same database as the saas server: only that one emails spending alerts (to its outbox, usage-api.test.ts).
    SPEND_ALERT_LOOP: "0",
    // Likewise trial-ending emails (cloud-billing.test.ts reads the saas server's outbox).
    BILLING_LOOP: "0",
    OPENROUTER_BASE_URL: `${media.url}/api/v1`,
    // Pictures and clips: kie.ai (fake); speech: OpenRouter (fake).
    KIE_BASE_URL: media.url,
    KIE_API_KEY: "test-kie-key-not-real",
    TRIAL_VIDEO_POLL_MS: "50",
    CODE_WORKSPACE: "0",
  };
  const procs = [
    startWeb(T.saasPort, saas),
    startWeb(T.onpremPort, onprem),
    startWeb(T.onpremConnPort, onpremConn),
    startWeb(T.saasTrialPort, saasTrial),
  ];
  for (const p of [T.saasPort, T.onpremPort, T.onpremConnPort, T.saasTrialPort])
    await waitFor(`http://127.0.0.1:${p}/api/health`);

  project.provide("fakeLlm", fake.url);
  project.provide("saas", saas);
  project.provide("onprem", onprem);
  project.provide("onpremConn", onpremConn);
  project.provide("saasTrial", saasTrial);
  project.provide("run", run);
  project.provide("keyStore", keyStore);
  project.provide("providers", providers.url);
  project.provide("fakeMedia", media.url);
  project.provide("officeDir", officeDir);
  project.provide("resend", resend.url);
  project.provide("chat", chat.url);

  return async () => {
    for (const p of procs) p.kill("SIGTERM");
    await fake.close();
    await providers.close();
    await media.close();
    await resend.close();
    await chat.close();
    rmSync(tmp, { recursive: true, force: true });
  };
}

declare module "vitest" {
  export interface ProvidedContext {
    fakeLlm: string;
    saas: Record<string, string>;
    onprem: Record<string, string>;
    onpremConn: Record<string, string>;
    saasTrial: Record<string, string>;
    run: string;
    keyStore: string;
    providers: string;
    fakeMedia: string;
    officeDir: string;
    resend: string;
    chat: string;
  }
}
