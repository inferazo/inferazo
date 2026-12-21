/**
 * Sending activity events to a security log system (SIEM): syslog (RFC 5424 messages over TCP+TLS with RFC 5425
 * octet-counting framing, or over UDP per RFC 5426) or an HTTPS webhook (JSON body, HMAC-SHA256 signature).
 * Pure Node; no third-party code. The caller picks the destination and checks the host is allowed (saas: public only).
 */
import { createHmac } from "node:crypto";
import dgram from "node:dgram";
import { isIP } from "node:net";
import tls from "node:tls";

export interface SiemEvent {
  id: string;
  seq: number;
  hash: string;
  prevHash: string;
  time: string;
  tenantId: string;
  actorId: string | null;
  actorEmail: string | null;
  action: string;
  label: string;
  details: string[];
  detail: Record<string, unknown>;
  targetType: string | null;
  targetId: string | null;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  promptText: string | null;
}

export interface SyslogTarget {
  kind: "syslog";
  host: string;
  port: number;
  transport: "tls" | "udp";
  /** Extra trusted CA (PEM) for a syslog server with a private certificate. The system CAs are always trusted. */
  caPem?: string;
  /** Syslog facility number (0-23); default 13 (log audit, RFC 5424 table 1). */
  facility?: number;
  /** HOSTNAME field; default the app's host name. */
  hostname?: string;
}

export interface WebhookTarget {
  kind: "webhook";
  url: string;
  /** HMAC-SHA256 key; the receiver checks X-Inferazo-Signature with it. */
  secret: string;
}

export type SiemTarget = SyslogTarget | WebhookTarget;

/** IANA's documentation enterprise number (RFC 5612), used for our structured-data id until we register our own. */
export const SD_ID = "inferazo@32473";
const UDP_MAX = 8192;

function sdEscape(v: string): string {
  return v.replace(/[\\"\]]/g, (c) => `\\${c}`);
}

/** PRINTUSASCII, no spaces, at most n characters; "-" when empty (RFC 5424 NILVALUE). */
function field(v: string | null | undefined, n: number): string {
  const s = (v ?? "").replace(/[^\x21-\x7e]/g, "").slice(0, n);
  return s || "-";
}

/** Severity: warning (4) for failures and refusals, notice (5) for admin changes, informational (6) otherwise. */
export function severityOf(action: string): number {
  if (/(fail|refus|reject|expire|purged)/.test(action)) return 4;
  if (/^(admin|auth|connector\.(add|remove|scope)|update|backup)\b/.test(action)) return 5;
  return 6;
}

/** One RFC 5424 message: header, one SD element with the chain fields, then the event as JSON (UTF-8, with BOM). */
export function formatSyslog(e: SiemEvent, o: { facility?: number; hostname?: string; appName?: string } = {}): string {
  const fac =
    Number.isInteger(o.facility) && (o.facility as number) >= 0 && (o.facility as number) <= 23 ? o.facility! : 13;
  const pri = fac * 8 + severityOf(e.action);
  const sd = [
    ["tenant", e.tenantId],
    ["seq", String(e.seq)],
    ["hash", e.hash],
    ["prevHash", e.prevHash],
    ["actor", e.actorEmail ?? e.actorId ?? "system"],
    ["action", e.action],
  ]
    .map(([k, v]) => `${k}="${sdEscape(v ?? "")}"`)
    .join(" ");
  return `<${pri}>1 ${e.time} ${field(o.hostname, 255)} ${field(o.appName ?? "inferazo", 48)} - ${field(
    e.action,
    32,
  )} [${SD_ID} ${sd}] ﻿${JSON.stringify(e)}`;
}

/** RFC 5425 / 6587 octet counting: "<length in bytes> <message>". */
export function frameOctetCounting(msg: string): Buffer {
  const b = Buffer.from(msg, "utf8");
  return Buffer.concat([Buffer.from(`${b.length} `, "ascii"), b]);
}

export function signWebhook(secret: string, timestamp: string, body: string): string {
  return `sha256=${createHmac("sha256", secret).update(`${timestamp}.${body}`).digest("hex")}`;
}

async function sendTls(t: SyslogTarget, msgs: string[], timeoutMs: number): Promise<void> {
  const ca = t.caPem ? [...tls.rootCertificates, t.caPem] : undefined;
  await new Promise<void>((resolve, reject) => {
    const sock = tls.connect({
      host: t.host,
      port: t.port,
      ca,
      servername: isIP(t.host) ? undefined : t.host,
      rejectUnauthorized: true,
    });
    const timer = setTimeout(() => sock.destroy(new Error(`syslog server ${t.host}:${t.port} timed out`)), timeoutMs);
    sock.once("error", (e) => {
      clearTimeout(timer);
      reject(e);
    });
    sock.once("secureConnect", () => {
      sock.end(Buffer.concat(msgs.map(frameOctetCounting)), () => {
        clearTimeout(timer);
        resolve();
      });
    });
  });
}

async function sendUdp(t: SyslogTarget, msgs: string[]): Promise<void> {
  const sock = dgram.createSocket(isIP(t.host) === 6 ? "udp6" : "udp4");
  try {
    for (const m of msgs) {
      let b = Buffer.from(m, "utf8");
      if (b.length > UDP_MAX) b = b.subarray(0, UDP_MAX);
      await new Promise<void>((ok, bad) => sock.send(b, t.port, t.host, (err) => (err ? bad(err) : ok())));
    }
  } finally {
    sock.close();
  }
}

async function sendWebhook(t: WebhookTarget, events: SiemEvent[], timeoutMs: number, test: boolean): Promise<void> {
  const body = JSON.stringify({ source: "inferazo", test, events });
  const ts = String(Math.floor(Date.now() / 1000));
  const r = await fetch(t.url, {
    method: "POST",
    redirect: "manual",
    signal: AbortSignal.timeout(timeoutMs),
    headers: {
      "content-type": "application/json",
      "user-agent": "inferazo-activity-forwarder",
      "x-inferazo-timestamp": ts,
      "x-inferazo-signature": signWebhook(t.secret, ts, body),
    },
    body,
  });
  if (r.status < 200 || r.status > 299) {
    const text = (await r.text().catch(() => "")).slice(0, 200);
    throw new Error(`webhook answered ${r.status}${text ? `: ${text}` : ""}`);
  }
}

/** Send a batch. Throws on any failure (connection, TLS, non-2xx), so the caller retries the whole batch. */
export async function sendToSiem(
  t: SiemTarget,
  events: SiemEvent[],
  o: { timeoutMs?: number; test?: boolean; hostname?: string } = {},
): Promise<void> {
  if (events.length === 0) return;
  const timeoutMs = o.timeoutMs ?? 10_000;
  if (t.kind === "webhook") return sendWebhook(t, events, timeoutMs, !!o.test);
  const msgs = events.map((e) => formatSyslog(e, { facility: t.facility, hostname: t.hostname ?? o.hostname }));
  if (t.transport === "udp") return sendUdp(t, msgs);
  return sendTls(t, msgs, timeoutMs);
}
