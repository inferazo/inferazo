/**
 * Teams and Slack in the worker: answers and approval buttons go back to the thread (httpChatSender), and Slack
 * apps in Socket Mode (on-prem behind a firewall: no inbound port, the worker dials out to Slack) are kept connected;
 * what arrives over the socket is acknowledged and passed to the web app (POST /api/chat/internal), which checks
 * and handles it exactly like the Events API. Telegram bots set to long polling are read the same way (getUpdates,
 * one loop per bot), so an on-prem install needs no public URL for Telegram either.
 */
import {
  chatSecrets,
  httpChatSender,
  internalChatToken,
  type SlackSecrets,
  TELEGRAM_API,
  type TelegramSecrets,
  telegramCall,
} from "@inferazo/bots";
import { type AppConfig, tenantLogger } from "@inferazo/core";
import { chatConnections, type Db, withTenant } from "@inferazo/db";
import { installKey } from "@inferazo/gateway";
import { and, eq, sql } from "drizzle-orm";

const list = (v: string | undefined) => (v ?? "").split(/[\s,]+/).filter(Boolean);

export function chatSender(cfg: AppConfig, env = process.env) {
  return httpChatSender({
    key: installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret }),
    slackApi: env.SLACK_API_URL || undefined,
    botFrameworkTokenUrl: env.BOTFRAMEWORK_TOKEN_URL || undefined,
    serviceHosts: list(env.BOTFRAMEWORK_TEST_HOSTS),
    whatsappApi: env.WHATSAPP_API_URL || undefined,
    telegramApi: env.TELEGRAM_API_URL || undefined,
    appUrl: cfg.appUrl,
  });
}

interface Socket {
  ws: WebSocket;
  closed: boolean;
}

/** Keeps one Socket Mode connection per Slack app that asks for it; call sync() on every sweep. */
export class SlackSockets {
  private open = new Map<string, Socket>();
  private readonly key: Buffer;
  private readonly slackApi: string;
  private readonly base: string;
  private readonly token: string;

  constructor(
    private readonly db: Db,
    cfg: AppConfig,
    env = process.env,
    private readonly f: typeof fetch = fetch,
  ) {
    this.key = installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
    this.slackApi = (env.SLACK_API_URL || "https://slack.com/api").replace(/\/+$/, "");
    this.base = (env.WEB_INTERNAL_URL || cfg.appUrl).replace(/\/+$/, "");
    this.token = internalChatToken(cfg.appSecret);
  }

  async sync() {
    const rows = (
      await this.db.execute<{ id: string; tenant_id: string }>(sql`select * from chat_socket_connections()`)
    ).rows;
    const want = new Set(rows.map((r) => r.id));
    for (const [id, s] of this.open)
      if (!want.has(id) || s.closed) {
        s.ws.close();
        this.open.delete(id);
      }
    for (const r of rows)
      if (!this.open.has(r.id))
        await this.connect(r.tenant_id, r.id).catch((e) =>
          tenantLogger(r.tenant_id).warn("Slack Socket Mode could not connect", { error: (e as Error).message }),
        );
  }

  get connected() {
    return [...this.open.entries()].filter(([, s]) => !s.closed).map(([id]) => id);
  }

  close() {
    for (const s of this.open.values()) s.ws.close();
    this.open.clear();
  }

  private async connect(tenantId: string, id: string) {
    const [c] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(chatConnections)
        .where(and(eq(chatConnections.tenantId, tenantId), eq(chatConnections.id, id))),
    );
    const s = chatSecrets<SlackSecrets>(this.key, tenantId, id, c?.secretEnc ?? null);
    if (!s?.appToken) throw new Error("no app-level token (xapp-)");
    const r = await this.f(`${this.slackApi}/apps.connections.open`, {
      method: "POST",
      headers: { authorization: `Bearer ${s.appToken}`, "content-type": "application/x-www-form-urlencoded" },
      signal: AbortSignal.timeout(15_000),
    });
    const j = (await r.json().catch(() => ({}))) as { ok?: boolean; url?: string; error?: string };
    if (!j.ok || !j.url) throw new Error(`Slack refused: ${j.error ?? r.status}`);
    const ws = new WebSocket(j.url);
    const sock: Socket = { ws, closed: false };
    this.open.set(id, sock);
    ws.addEventListener("close", () => {
      sock.closed = true;
    });
    ws.addEventListener("error", () => {
      sock.closed = true;
    });
    ws.addEventListener("message", (ev) => {
      void this.onMessage(tenantId, id, sock, String(ev.data));
    });
  }

  private async onMessage(tenantId: string, id: string, sock: Socket, raw: string) {
    let m: { type?: string; envelope_id?: string; payload?: unknown };
    try {
      m = JSON.parse(raw);
    } catch {
      return;
    }
    if (m.type === "disconnect") {
      sock.closed = true;
      sock.ws.close();
      return;
    }
    if (!m.envelope_id) return;
    // Acknowledge at once (Slack wants it within 3 seconds); the web app does the rest.
    sock.ws.send(JSON.stringify({ envelope_id: m.envelope_id }));
    if (m.type !== "events_api" && m.type !== "interactive") return;
    try {
      const r = await this.f(`${this.base}/api/chat/internal`, {
        method: "POST",
        headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
        body: JSON.stringify({ connectionId: id, type: m.type, payload: m.payload }),
        signal: AbortSignal.timeout(60_000),
      });
      if (!r.ok) throw new Error(`web app answered ${r.status}`);
    } catch (e) {
      tenantLogger(tenantId).warn("Slack event not handed over", { error: (e as Error).message });
    }
  }
}

interface Poller {
  stop: boolean;
  done: Promise<void>;
}

/**
 * Long polling for Telegram bots that ask for it (on-prem): one getUpdates loop per bot (25-second waits), every update
 * passed to the web app (POST /api/chat/internal), which checks and handles it like the webhook. The offset moves on
 * only after the web app took an update; a repeat is harmless (each message is taken once).
 */
export class TelegramPollers {
  private open = new Map<string, Poller>();
  private readonly key: Buffer;
  private readonly api: string;
  private readonly base: string;
  private readonly token: string;

  constructor(
    private readonly db: Db,
    cfg: AppConfig,
    env = process.env,
    private readonly f: typeof fetch = fetch,
    private readonly waitSeconds = 25,
  ) {
    this.key = installKey({ CONNECTOR_SECRET_KEY: env.CONNECTOR_SECRET_KEY, APP_SECRET: cfg.appSecret });
    this.api = env.TELEGRAM_API_URL || TELEGRAM_API;
    this.base = (env.WEB_INTERNAL_URL || cfg.appUrl).replace(/\/+$/, "");
    this.token = internalChatToken(cfg.appSecret);
  }

  async sync() {
    const rows = (await this.db.execute<{ id: string; tenant_id: string }>(sql`select * from chat_poll_connections()`))
      .rows;
    const want = new Set(rows.map((r) => r.id));
    for (const [id, p] of this.open)
      if (!want.has(id)) {
        p.stop = true;
        this.open.delete(id);
      }
    for (const r of rows) if (!this.open.has(r.id)) this.start(r.tenant_id, r.id);
  }

  get polling() {
    return [...this.open.keys()];
  }

  async close() {
    const all = [...this.open.values()];
    for (const p of all) p.stop = true;
    this.open.clear();
    await Promise.allSettled(all.map((p) => p.done));
  }

  private start(tenantId: string, id: string) {
    const p: Poller = { stop: false, done: Promise.resolve() };
    p.done = this.loop(tenantId, id, p).catch((e) =>
      tenantLogger(tenantId).warn("Telegram polling stopped", { error: (e as Error).message }),
    );
    this.open.set(id, p);
  }

  private async loop(tenantId: string, id: string, p: Poller) {
    let offset = 0;
    let fails = 0;
    while (!p.stop) {
      try {
        const [c] = await withTenant(this.db, tenantId, (tx) =>
          tx
            .select()
            .from(chatConnections)
            .where(and(eq(chatConnections.tenantId, tenantId), eq(chatConnections.id, id))),
        );
        const s = chatSecrets<TelegramSecrets>(this.key, tenantId, id, c?.secretEnc ?? null);
        if (!c?.enabled || !s?.botToken) return;
        const updates = await telegramCall<{ update_id: number }[]>(
          this.api,
          s.botToken,
          "getUpdates",
          { offset, timeout: this.waitSeconds, allowed_updates: ["message", "callback_query"] },
          this.f,
          (this.waitSeconds + 15) * 1000,
        );
        for (const u of updates) {
          if (p.stop) return;
          const r = await this.f(`${this.base}/api/chat/internal`, {
            method: "POST",
            headers: { authorization: `Bearer ${this.token}`, "content-type": "application/json" },
            body: JSON.stringify({ connectionId: id, type: "telegram", payload: u }),
            signal: AbortSignal.timeout(60_000),
          });
          if (!r.ok) throw new Error(`web app answered ${r.status}`);
          offset = u.update_id + 1;
        }
        fails = 0;
      } catch (e) {
        fails++;
        tenantLogger(tenantId).warn("Telegram getUpdates failed", { error: (e as Error).message });
        await new Promise((r) => setTimeout(r, Math.min(60_000, 1000 * 2 ** Math.min(fails, 6))));
      }
    }
  }
}
