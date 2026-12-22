"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

interface Forwarding {
  forwardEnabled?: boolean;
  kind?: "syslog" | "webhook";
  host?: string;
  port?: number;
  transport?: "tls" | "udp";
  facility?: number;
  hostname?: string;
  caPem?: string;
  url?: string;
  hasWebhookSecret?: boolean;
}

interface Data {
  retention: { days: number; fixed: boolean };
  retentionChoices: number[];
  forwarding: Forwarding;
  state: {
    sentCount: number;
    deadLetterCount: number;
    attempts: number;
    nextAttemptAt: string | null;
    lastError: string | null;
    lastErrorAt: string | null;
    lastSuccessAt: string | null;
  } | null;
}

function daysLabel(d: number): string {
  if (d % 365 === 0) return d === 365 ? "1 year" : `${d / 365} years`;
  if (d === 2555) return "7 years";
  return `${d} days`;
}

export default function ActivitySettings() {
  const [data, setData] = useState<Data | null>(null);
  const [form, setForm] = useState<Forwarding>({});
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [secret, setSecret] = useState("");
  const [test, setTest] = useState("");

  const load = useCallback(async () => {
    const d: Data = await api("/api/settings/activity");
    setData(d);
    setForm({ transport: "tls", port: 6514, ...d.forwarding });
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function save(body: Record<string, unknown>, done = "Saved") {
    setErr("");
    setMsg("");
    try {
      const r = await api("/api/settings/activity", { method: "PUT", json: body });
      if (r.webhookSecret) setSecret(r.webhookSecret);
      setMsg(done);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  async function sendTest() {
    setTest("Sending…");
    try {
      const r = await api("/api/settings/activity/test", { method: "POST" });
      setTest(r.ok ? "Test event sent. Check that it arrived in your security log system." : `Failed: ${r.error}`);
    } catch (e) {
      setTest(`Failed: ${(e as Error).message}`);
    }
  }

  if (!data) return <p className="note">{err || "Loading…"}</p>;
  const set = (k: keyof Forwarding, v: unknown) => setForm((f) => ({ ...f, [k]: v }));
  const st = data.state;
  return (
    <>
      <p className="note">
        <Link href="/settings">Settings</Link> / Activity log
      </p>
      <h1>Activity log: retention and forwarding</h1>
      {err && <p className="err">{err}</p>}
      {msg && <p className="note">{msg}</p>}

      <div className="card">
        <h3>How long entries are kept</h3>
        {data.retention.fixed ? (
          <p className="note">
            app.inferazo.com keeps the activity log for {data.retention.days} days. On your own server you choose from
            90 days to 7 years.
          </p>
        ) : (
          <>
            <p className="note">
              Entries older than this are removed each night, oldest first; the removal itself is logged. Default: 1
              year.
            </p>
            <label htmlFor="ret">Keep for</label>
            <select
              id="ret"
              style={{ maxWidth: 240 }}
              value={data.retention.days}
              onChange={(e) => save({ retentionDays: Number(e.target.value) })}
            >
              {[...new Set([...data.retentionChoices, data.retention.days])]
                .sort((a, b) => a - b)
                .map((d) => (
                  <option key={d} value={d}>
                    {daysLabel(d)}
                  </option>
                ))}
            </select>
          </>
        )}
      </div>

      <div className="card">
        <h3>Forward to a security log system</h3>
        <p className="note">
          Every new entry is sent as it happens (within about 30 seconds) to your SIEM: syslog (RFC 5424) over TLS or
          UDP, or an HTTPS webhook with a signed JSON body. If it can't be reached, sending is retried with growing
          waits for about 3 hours; entries that still fail are counted below and stay in the log here.
        </p>
        <label className="row" style={{ margin: "8px 0", color: "var(--ink)" }}>
          <input
            type="checkbox"
            style={{ width: 20, minHeight: 20 }}
            checked={!!form.forwardEnabled}
            onChange={(e) => set("forwardEnabled", e.target.checked)}
          />
          Forwarding {form.forwardEnabled ? "on" : "off"}
        </label>
        <label htmlFor="kind">Send with</label>
        <select
          id="kind"
          style={{ maxWidth: 320 }}
          value={form.kind ?? ""}
          onChange={(e) => set("kind", e.target.value || undefined)}
        >
          <option value="">Choose…</option>
          <option value="syslog">Syslog (RFC 5424)</option>
          <option value="webhook">HTTPS webhook (JSON)</option>
        </select>
        {form.kind === "syslog" && (
          <>
            <label htmlFor="host">Syslog server</label>
            <input
              id="host"
              placeholder="siem.example.com"
              value={form.host ?? ""}
              onChange={(e) => set("host", e.target.value)}
            />
            <label htmlFor="transport">Transport</label>
            <select
              id="transport"
              style={{ maxWidth: 320 }}
              value={form.transport ?? "tls"}
              onChange={(e) => {
                set("transport", e.target.value);
                set("port", e.target.value === "udp" ? 514 : 6514);
              }}
            >
              <option value="tls">TCP with TLS (RFC 5425, usually port 6514)</option>
              <option value="udp">UDP (RFC 5426, usually port 514; not encrypted)</option>
            </select>
            <label htmlFor="port">Port</label>
            <input
              id="port"
              type="number"
              style={{ maxWidth: 160 }}
              value={form.port ?? ""}
              onChange={(e) => set("port", Number(e.target.value))}
            />
            <label htmlFor="facility">Facility (optional, 0-23; default 13, log audit)</label>
            <input
              id="facility"
              type="number"
              style={{ maxWidth: 160 }}
              value={form.facility ?? ""}
              onChange={(e) => set("facility", e.target.value === "" ? undefined : Number(e.target.value))}
            />
            {form.transport !== "udp" && (
              <>
                <label htmlFor="ca">
                  Your CA certificate (optional, PEM; only if the server's certificate is private)
                </label>
                <textarea
                  id="ca"
                  rows={4}
                  value={form.caPem ?? ""}
                  onChange={(e) => set("caPem", e.target.value || undefined)}
                />
              </>
            )}
          </>
        )}
        {form.kind === "webhook" && (
          <>
            <label htmlFor="url">Webhook address</label>
            <input
              id="url"
              placeholder="https://siem.example.com/hooks/inferazo"
              value={form.url ?? ""}
              onChange={(e) => set("url", e.target.value)}
            />
            <p className="note">
              Each request is a POST of {"{ events: [...] }"} with headers X-Inferazo-Timestamp and X-Inferazo-Signature
              = sha256= HMAC-SHA256 of "timestamp.body" with the signing secret.{" "}
              {data.forwarding.hasWebhookSecret
                ? "A signing secret is set."
                : "A signing secret is made when you save."}
            </p>
          </>
        )}
        {secret && (
          <p className="note">
            Signing secret (shown once, copy it into your SIEM now): <code>{secret}</code>
          </p>
        )}
        <div className="row" style={{ gap: 8, marginTop: 12, flexWrap: "wrap" }}>
          <button
            type="button"
            className="btn"
            onClick={() => {
              const { hasWebhookSecret: _h, ...f } = form;
              return save({ forwarding: f });
            }}
          >
            Save
          </button>
          <button type="button" className="btn g" onClick={sendTest} disabled={!data.forwarding.kind}>
            Send test event
          </button>
          {data.forwarding.kind === "webhook" && (
            <button
              type="button"
              className="btn g"
              onClick={() => save({ rotateWebhookSecret: true }, "New signing secret made")}
            >
              New signing secret
            </button>
          )}
        </div>
        {test && <p className={test.startsWith("Failed") ? "err" : "note"}>{test}</p>}
        {st && (
          <p className="note">
            Sent {st.sentCount.toLocaleString("en-US")} · Dead letters (gave up after retries){" "}
            <b>{st.deadLetterCount.toLocaleString("en-US")}</b>
            {st.lastSuccessAt && <> · Last sent {fmtDate(st.lastSuccessAt)}</>}
            {st.attempts > 0 && st.nextAttemptAt && (
              <>
                {" "}
                · Retrying (attempt {st.attempts + 1}) at {fmtDate(st.nextAttemptAt)}
              </>
            )}
            {st.lastError && (
              <>
                <br />
                Last error{st.lastErrorAt ? ` (${fmtDate(st.lastErrorAt)})` : ""}: {st.lastError}
              </>
            )}
          </p>
        )}
      </div>
    </>
  );
}
