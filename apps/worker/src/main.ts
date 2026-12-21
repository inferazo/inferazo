/**
 * Inferazo worker: the bot broker (HTTP, on the internal bots network) and the job loop (bot runs in
 * Docker sandboxes, routines, approval expiry, scribe transcription and notes, audio retention, activity log
 * forwarding and its nightly retention purge).
 *   BROKER_PORT              8095
 *   BROKER_URL_FOR_SANDBOX   http://bot-broker:8095 (this container's alias on the bots network)
 *   BOT_SANDBOX              docker | inprocess (development only)
 *   BOT_SANDBOX_IMAGE / BOT_SANDBOX_NETWORK
 *   GATEWAY                  connectors (the M3 MCP gateway, default) | stub (fake tools for demos/tests)
 *   STT_URL                  speech-to-text server (services/stt, or a Cohere Transcribe 2 server on-prem)
 *   STT_MAX_CONCURRENT       scribe jobs sent to it at once (default 1; the others wait)
 *   BOT_ASKS_PER_HOUR        hand-offs between bots a workspace may start per hour (default 60 trial, 600 own server)
 */
import { readFileSync } from "node:fs";
import { sendMail } from "@inferazo/auth/mail";
import { asksPerHour, BotBroker, BotWorker, webBotWebDeps } from "@inferazo/bots";
import { LocalStorage, loadConfig, log, SYSTEM_TENANT } from "@inferazo/core";
import { runDueDataReports } from "@inferazo/data";
import { encryptionJobHandler, enqueueEncryptionJob, getDb, PgSpendMeter, startEncryptionJob } from "@inferazo/db";
import {
  deleteDueAudio,
  deleteExpiredLiveSessions,
  deleteExpiredUploads,
  limitConcurrency,
  processScribeNote,
} from "@inferazo/scribe";
import { sql } from "drizzle-orm";
import { forwardActivity, nightlyPurge } from "./activity";
import { botMailSender, inboundPoster, pollBotMailboxes, startBotMailSmtp } from "./botmail";
import { chatSender, SlackSockets, TelegramPollers } from "./chat";
import {
  botMemoryFromConfig,
  encryptionDeps,
  gatewayFromEnv,
  sandboxFromEnv,
  scribeDeps,
  triggerSources,
} from "./deps";

const cfg = loadConfig();
const db = getDb(cfg.databaseUrl);
const broker = new BotBroker({
  db,
  config: cfg,
  gateway: gatewayFromEnv(db, cfg),
  meter: new PgSpendMeter(db),
  memory: botMemoryFromConfig(cfg),
  // Bots search the web through the web app, with Ask's search services and rules (packages/bots/src/web-tool.ts).
  web: webBotWebDeps(process.env.WEB_INTERNAL_URL || cfg.appUrl, cfg.appSecret),
  asksPerHour: asksPerHour(cfg.mode),
});
const sandbox = sandboxFromEnv();
const dataStorage = new LocalStorage(cfg.storageDir);
const scribe = scribeDeps(db, cfg);
const sttSlot = limitConcurrency(Math.max(1, Number(process.env.STT_MAX_CONCURRENT ?? 1) || 1));
const port = Number(process.env.BROKER_PORT ?? 8095);
// Content encryption's background job (packages/db encryption/jobs.ts): encrypt existing data, re-encrypt under a
// new data key, or the admin-only decrypt.
const encryption = encryptionDeps(db, cfg);

const sources = process.env.GATEWAY === "stub" ? undefined : triggerSources(db, cfg);
const postInbound = inboundPoster(cfg);
// Slack apps in Socket Mode (on-prem): the worker keeps their sockets open and passes events to the web app.
const slackSockets = cfg.mode === "onprem" ? new SlackSockets(db, cfg) : null;
// Telegram bots set to long polling (on-prem): the worker reads their updates and passes them to the web app.
const telegramPollers = cfg.mode === "onprem" ? new TelegramPollers(db, cfg) : null;

const worker = new BotWorker({
  db,
  broker,
  sandbox,
  brokerUrlForSandbox:
    process.env.BROKER_URL_FOR_SANDBOX ??
    (sandbox.kind === "docker" ? "http://bot-broker:8095" : `http://127.0.0.1:${port}`),
  concurrency: Number(process.env.WORKER_CONCURRENCY ?? 2),
  mode: cfg.mode,
  triggerSources: sources,
  mailSender: botMailSender(cfg),
  chatSender: chatSender(cfg),
  reportMail: (m) => sendMail(m),
  appUrl: cfg.appUrl,
  handlers: {
    scribe: (job) => sttSlot(() => processScribeNote(scribe, job.tenantId, job.refId)),
    encryption: (job) => encryptionJobHandler(encryption, job.tenantId),
  },
  onSweep: async () => {
    const due = await db.execute<{ id: string; tenant_id: string }>(sql`select * from due_scribe_audio()`);
    await deleteDueAudio(scribe, due.rows);
    const stale = await db.execute<{ id: string; tenant_id: string }>(sql`select * from expired_uploads()`);
    await deleteExpiredUploads(scribe, stale.rows);
    const abandoned = await db.execute<{ id: string; tenant_id: string }>(sql`select * from expired_live_sessions()`);
    await deleteExpiredLiveSessions(scribe, abandoned.rows);
    await resumeEncryptionJobs().catch((e) =>
      log.error("encryption job sweep failed", { tenant_id: SYSTEM_TENANT, error: (e as Error).message }),
    );
    await nightlyPurge(db).catch((e) =>
      log.error("activity purge failed", { tenant_id: SYSTEM_TENANT, error: (e as Error).message }),
    );
    await forwardActivity(db, cfg);
    // Ask → Data: routine reports whose time has come (saved SQL, checked again and run read-only; no model call).
    await runDueDataReports({ db, storage: dataStorage, mode: cfg.mode }).catch((e) =>
      log.error("data reports failed", { tenant_id: SYSTEM_TENANT, error: (e as Error).message }),
    );
    // On-prem bot email, option (a): the bots' IMAP mailbox.
    if (sources && cfg.mode === "onprem") await pollBotMailboxes(db, sources, postInbound);
    await slackSockets?.sync();
    await telegramPollers?.sync();
  },
});

/** Key jobs whose worker stopped mid-way are queued again; on the hosted service, old workspaces are migrated. */
async function resumeEncryptionJobs() {
  const stale = await db.execute<{ tenant_id: string; job_id: string }>(sql`select * from encryption_jobs_to_resume()`);
  for (const r of stale.rows) await enqueueEncryptionJob(db, r.tenant_id, r.job_id);
  if (process.env.CONTENT_ENCRYPTION_AUTO_MIGRATE !== "1") return;
  const pending = await db.execute<{ tenant_id: string }>(sql`select * from encryption_pending_tenants(${5})`);
  for (const r of pending.rows)
    await startEncryptionJob(db, r.tenant_id, "encrypt", null).catch((e) =>
      log.warn("automatic encryption did not start", { tenant_id: r.tenant_id, error: (e as Error).message }),
    );
}

const server = await broker.listen(port, process.env.BROKER_HOST ?? "0.0.0.0");
worker.start();

// On-prem bot email, option (b): our own SMTP listener for a domain whose MX points at this server.
const smtpPort = Number(process.env.BOTMAIL_SMTP_PORT ?? 0);
const smtp =
  cfg.mode === "onprem" && smtpPort
    ? await startBotMailSmtp({
        db,
        post: postInbound,
        port: smtpPort,
        hostname: process.env.BOTMAIL_SMTP_HOSTNAME,
        maxBytes: Number(process.env.BOTMAIL_SMTP_MAX_BYTES ?? 25 * 1024 * 1024),
        tls:
          process.env.BOTMAIL_SMTP_TLS_KEY && process.env.BOTMAIL_SMTP_TLS_CERT
            ? {
                key: readFileSync(process.env.BOTMAIL_SMTP_TLS_KEY),
                cert: readFileSync(process.env.BOTMAIL_SMTP_TLS_CERT),
              }
            : undefined,
      })
    : null;
log.info("worker started", { tenant_id: SYSTEM_TENANT, port, sandbox: sandbox.kind, mode: cfg.mode });

for (const sig of ["SIGTERM", "SIGINT"] as const) {
  process.on(sig, () => {
    worker.stop();
    smtp?.close();
    slackSockets?.close();
    void telegramPollers?.close();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 5000).unref();
  });
}
