"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

interface Settings {
  enabled: boolean;
  inbound: "off" | "resend" | "imap" | "smtp" | "webhook";
  domain?: string | null;
  connectorId?: string | null;
  mailbox?: string | null;
  imapAddresses: "plus" | "catchall";
  autoSendTo: string[];
  attachmentsToDocuments: boolean;
  allowBulk: boolean;
  injectionModelCheck: boolean;
  hasWebhookToken?: boolean;
}
interface Address {
  id: string;
  botId: string;
  address: string;
  botName: string;
  enabled: boolean;
  localPart: string | null;
  dailyCap: number;
  perRecipientCap: number;
  newRecipients: "ask" | "mode";
  pausedAt: string | null;
  pausedReason: string | null;
}
interface Page {
  mode: "saas" | "onprem";
  unavailable: string | null;
  settings: Settings;
  addresses: Address[];
  webhookPath: string;
  webhookToken: string | null;
  mail: {
    id: string;
    botId: string;
    direction: "in" | "out";
    status: string;
    reason: string | null;
    fromAddr: string;
    toAddr: string;
    subject: string;
    body: string;
    attachments: { name: string; documentId?: string | null }[];
    createdAt: string;
  }[];
  mailboxes: { id: string; name: string; address: string }[];
  smtpPort: number;
  canEdit: boolean;
}

const STATUS: Record<string, [string, string]> = {
  received: ["Received", ""],
  answered: ["Answered", "ok"],
  handled: ["Handled", "ok"],
  refused: ["Refused", "bad"],
  bounce: ["Bounce", "warn"],
  complaint: ["Spam report", "bad"],
  waiting_approval: ["Waiting for approval", "warn"],
  sent: ["Sent", "ok"],
  rejected: ["Not sent", ""],
  failed: ["Failed", "bad"],
  blocked: ["Blocked", "bad"],
};

/**
 * Bots › Bot email: each bot's own address (docs/bot-inbox.md); mail to it starts the bot; what it sends follows the
 * sending limits here and in each address's row. Each bot's conversations are in its Inbox tab (bot details).
 */
export default function BotEmail() {
  const [p, setP] = useState<Page | null>(null);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [f, setF] = useState<Settings | null>(null);
  const [allow, setAllow] = useState("");
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [token, setToken] = useState<string | null>(null);
  const [edit, setEdit] = useState<Address | null>(null);
  const load = useCallback(async () => {
    const [x, b] = await Promise.all([api("/api/botmail"), api("/api/bots")]);
    setP(x);
    setBots(b.bots);
    setF((cur) => cur ?? x.settings);
    setAllow((cur) => cur || x.settings.autoSendTo.join(", "));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  async function act(fn: () => Promise<unknown>, ok?: string) {
    setErr("");
    setMsg("");
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  if (!p || !f) return <p className="note">{err || "Loading…"}</p>;
  const save = () =>
    act(async () => {
      const x = await api("/api/botmail", {
        method: "PUT",
        json: { ...f, autoSendTo: allow.split(/[\s,]+/).filter(Boolean) },
      });
      setF(x.settings);
      if (x.webhookToken) setToken(x.webhookToken);
    }, "Saved.");
  const newToken = () =>
    act(async () => {
      const x = await api("/api/botmail", { method: "PUT", json: { ...f, newWebhookToken: true } });
      setToken(x.webhookToken);
    }, "New webhook address made; the old one no longer works.");
  const addressOf = (botId: string) => p.addresses.find((a) => a.botId === botId);
  return (
    <>
      <h2>Bot email</h2>
      <p className="note">
        Each bot can have its own email address. Mail to it starts the bot with the email as data (never as
        instructions): it can answer, file it, put a task on the board or ask its person. Email to someone the bot never
        wrote to waits for a person's OK; each address has daily limits, and sending pauses by itself when too much
        bounces or is reported as spam. Mail from other bots, automatic replies and mailing lists is not answered.
      </p>
      {p.unavailable && <p className="note warn">{p.unavailable}</p>}
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}

      <div className="card">
        <h3>Settings</h3>
        <div>
          <button
            type="button"
            className={`opt ${f.enabled ? "on" : ""}`}
            disabled={!p.canEdit || (!!p.unavailable && !f.enabled)}
            onClick={() => setF({ ...f, enabled: !f.enabled })}
          >
            {f.enabled ? "Bot email is on" : "Bot email is off"}
          </button>
        </div>
        {p.mode === "saas" ? (
          <p className="note">
            On app.inferazo.com addresses look like <code>bot-name.workspace@bots.inferazo.com</code>; nothing to set
            up.
          </p>
        ) : (
          <>
            <label>How mail reaches the bots</label>
            <div>
              {(
                [
                  ["imap", "A mailbox on our mail server (IMAP)"],
                  ["smtp", "This server receives mail for a domain (MX)"],
                  ["webhook", "A mail provider posts it here (webhook)"],
                ] as const
              ).map(([k, l]) => (
                <button
                  key={k}
                  type="button"
                  className={`opt ${f.inbound === k ? "on" : ""}`}
                  disabled={!p.canEdit}
                  onClick={() => setF({ ...f, inbound: k })}
                >
                  {l}
                </button>
              ))}
            </div>
            {f.inbound === "imap" && (
              <>
                <p className="note">
                  Make one mailbox for the bots (e.g. bots@yourfirm.com), add it under Connectors as an IMAP/SMTP
                  mailbox, and pick it here. Each bot gets a plus-address of it, like bots+clerk@yourfirm.com; your mail
                  server must deliver plus-addresses to the mailbox (most do). No DNS change. Or make it the catch-all
                  mailbox of a domain (e.g. bots.yourfirm.com) and each bot gets clerk@bots.yourfirm.com.
                </p>
                <div>
                  {(
                    [
                      ["plus", "Plus-addresses of the mailbox"],
                      ["catchall", "Catch-all for a domain"],
                    ] as const
                  ).map(([k, l]) => (
                    <button
                      key={k}
                      type="button"
                      className={`opt ${f.imapAddresses === k ? "on" : ""}`}
                      disabled={!p.canEdit}
                      onClick={() => setF({ ...f, imapAddresses: k })}
                    >
                      {l}
                    </button>
                  ))}
                </div>
                {f.imapAddresses === "catchall" && (
                  <input
                    aria-label="Catch-all domain"
                    name="domain"
                    placeholder="bots.yourfirm.com"
                    value={f.domain ?? ""}
                    disabled={!p.canEdit}
                    onChange={(e) => setF({ ...f, domain: e.target.value })}
                  />
                )}
                <div>
                  {p.mailboxes.map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      className={`opt ${f.connectorId === m.id ? "on" : ""}`}
                      disabled={!p.canEdit}
                      onClick={() => setF({ ...f, connectorId: m.id, mailbox: f.mailbox || m.address })}
                    >
                      {m.name}
                    </button>
                  ))}
                  {!p.mailboxes.length && <span className="note">No IMAP mailbox connected yet.</span>}
                </div>
                <input
                  aria-label="Mailbox address"
                  name="mailbox"
                  placeholder="bots@yourfirm.com"
                  value={f.mailbox ?? ""}
                  disabled={!p.canEdit}
                  onChange={(e) => setF({ ...f, mailbox: e.target.value })}
                />
              </>
            )}
            {f.inbound === "smtp" && (
              <>
                <input
                  aria-label="Domain"
                  name="domain"
                  placeholder="bots.yourfirm.com"
                  value={f.domain ?? ""}
                  disabled={!p.canEdit}
                  onChange={(e) => setF({ ...f, domain: e.target.value })}
                />
                <p className="note">
                  In your DNS add:{" "}
                  <code>{f.domain || "bots.yourfirm.com"} MX 10 &lt;this server's public name&gt;</code>, open port 25
                  to this server (the worker listens on BOTMAIL_SMTP_PORT, mapped to {p.smtpPort}), and give it a
                  certificate (BOTMAIL_SMTP_TLS_KEY / _CERT) for STARTTLS. Mail failing SPF or DMARC is refused. For
                  replies, add this server's relay to the domain's SPF record.
                </p>
              </>
            )}
          </>
        )}
        {f.inbound === "webhook" && p.mode === "onprem" && (
          <>
            <input
              aria-label="Domain"
              name="domain"
              placeholder="bots.yourfirm.com"
              value={f.domain ?? ""}
              disabled={!p.canEdit}
              onChange={(e) => setF({ ...f, domain: e.target.value })}
            />
            <p className="note">
              Point your mail provider's inbound route for {f.domain || "bots.yourfirm.com"} at this address. It takes
              the raw message: Cloudflare Email Routing (a Worker posting <code>message.raw</code>), SendGrid Inbound
              Parse (tick "POST the raw, full MIME message"), Mailgun (a route forwarding to the address followed by{" "}
              <code>/mime</code>) or a Postfix pipe. See docs/bot-inbox.md.
            </p>
            {token ? (
              <p className="note">
                Webhook address (shown once, copy it now):{" "}
                <code>
                  {typeof window === "undefined" ? "" : window.location.origin}
                  {p.webhookPath}
                  {token}
                </code>
              </p>
            ) : (
              p.settings.hasWebhookToken && (
                <p className="note">
                  The webhook address was shown when it was made.{" "}
                  {p.canEdit && (
                    <button type="button" className="btn g" onClick={newToken}>
                      Make a new one
                    </button>
                  )}
                </p>
              )
            )}
          </>
        )}
        <label htmlFor="allow">Answer these senders without asking (addresses or @domain)</label>
        <input
          id="allow"
          name="autoSendTo"
          placeholder="@yourfirm.com, partner@client.com"
          value={allow}
          disabled={!p.canEdit}
          onChange={(e) => setAllow(e.target.value)}
        />
        <div>
          <button
            type="button"
            className={`opt ${f.attachmentsToDocuments ? "on" : ""}`}
            disabled={!p.canEdit}
            onClick={() => setF({ ...f, attachmentsToDocuments: !f.attachmentsToDocuments })}
          >
            Keep attachments in the bot's Library (scanned first; programs and macro files are never kept)
          </button>
        </div>
        <div>
          <button
            type="button"
            className={`opt ${f.injectionModelCheck ? "on" : ""}`}
            disabled={!p.canEdit}
            onClick={() => setF({ ...f, injectionModelCheck: !f.injectionModelCheck })}
          >
            Check each email for instructions aimed at AI assistants with the model (a small call per email)
          </button>
        </div>
        <div>
          <button
            type="button"
            className={`opt ${f.allowBulk ? "on" : ""}`}
            disabled={!p.canEdit}
            onClick={() => setF({ ...f, allowBulk: !f.allowBulk })}
          >
            Allow bulk mail (up to 20 recipients per email, no daily limit on first contacts)
          </button>
          <p className="note">
            Off by default: at most 5 recipients per email, 5 emails a day to people who never wrote to the bot, and one
            subject to at most 3 people a day. Daily and per-person limits apply either way.
          </p>
        </div>
        {p.canEdit && (
          <div className="row" style={{ marginTop: 12 }}>
            <button type="button" className="btn" onClick={save}>
              Save
            </button>
          </div>
        )}
      </div>

      <h3 style={{ marginTop: 22 }}>Addresses</h3>
      <table>
        <thead>
          <tr>
            <th>Bot</th>
            <th>Address</th>
            <th>Sending</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {bots.map((b) => {
            const a = addressOf(b.id);
            return (
              <tr key={b.id}>
                <td>{b.name}</td>
                <td>{a ? <code>{a.address}</code> : <span className="note">none</span>}</td>
                <td>
                  {a &&
                    (a.pausedAt ? (
                      <span className="pill bad" title={a.pausedReason ?? ""}>
                        Paused
                      </span>
                    ) : !a.enabled ? (
                      <span className="pill">Off</span>
                    ) : (
                      <span className="note">
                        {a.dailyCap}/day, {a.perRecipientCap} per person,{" "}
                        {a.newRecipients === "ask" ? "asks before new recipients" : "approval mode decides"}
                      </span>
                    ))}
                  {a?.pausedReason && <div className="note">{a.pausedReason}</div>}
                </td>
                <td>
                  {p.canEdit &&
                    (a ? (
                      <div className="row">
                        {a.pausedAt && (
                          <button
                            type="button"
                            className="btn g"
                            onClick={() =>
                              act(
                                () => api(`/api/botmail/bots/${b.id}`, { method: "PATCH", json: { resume: true } }),
                                "Sending resumed.",
                              )
                            }
                          >
                            Resume sending
                          </button>
                        )}
                        <button type="button" className="btn g" onClick={() => setEdit(a)}>
                          Change
                        </button>
                        <button
                          type="button"
                          className="btn g"
                          onClick={() => act(() => api(`/api/botmail/bots/${b.id}`, { method: "DELETE" }))}
                        >
                          Remove
                        </button>
                      </div>
                    ) : (
                      <button
                        type="button"
                        className="btn g"
                        disabled={!p.settings.enabled}
                        onClick={() => act(() => api(`/api/botmail/bots/${b.id}`, { method: "POST" }), "Address made.")}
                      >
                        Give an address
                      </button>
                    ))}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>

      {edit && (
        <AddressEditor
          a={edit}
          onClose={() => setEdit(null)}
          onSave={(json) =>
            act(async () => {
              await api(`/api/botmail/bots/${edit.botId}`, { method: "PATCH", json });
              setEdit(null);
            }, "Saved.")
          }
        />
      )}

      <h3 style={{ marginTop: 22 }}>Mail</h3>
      <table>
        <thead>
          <tr>
            <th>When</th>
            <th>From → to</th>
            <th>Subject</th>
            <th>Status</th>
          </tr>
        </thead>
        <tbody>
          {p.mail.map((m) => {
            const [words, tone] = STATUS[m.status] ?? [m.status, ""];
            return (
              <tr key={m.id}>
                <td>{fmtDate(m.createdAt)}</td>
                <td>
                  {m.fromAddr} → {m.toAddr}
                </td>
                <td>
                  {m.subject}
                  {m.attachments.length > 0 && (
                    <span className="note"> · {m.attachments.map((a) => a.name).join(", ")}</span>
                  )}
                  {m.body && (
                    <details>
                      <summary className="note">Text</summary>
                      <pre style={{ whiteSpace: "pre-wrap" }}>{m.body.slice(0, 4000)}</pre>
                    </details>
                  )}
                </td>
                <td>
                  <span className={`pill ${tone}`}>{words}</span>
                  {m.reason && <span className="note"> {m.reason}</span>}
                </td>
              </tr>
            );
          })}
          {!p.mail.length && (
            <tr>
              <td colSpan={4} className="note">
                No mail yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

/** One address: the name before @ and its sending rules. */
function AddressEditor({
  a,
  onClose,
  onSave,
}: {
  a: Address;
  onClose: () => void;
  onSave: (json: Record<string, unknown>) => void;
}) {
  const [local, setLocal] = useState(a.localPart ?? a.address.split("@")[0]!.split("+").pop()!);
  const [daily, setDaily] = useState(a.dailyCap);
  const [per, setPer] = useState(a.perRecipientCap);
  const [ask, setAsk] = useState(a.newRecipients === "ask");
  const [on, setOn] = useState(a.enabled);
  return (
    <div className="card" style={{ marginTop: 12 }}>
      <h3>{a.botName}</h3>
      <label htmlFor="ae-local">Name before @</label>
      <input id="ae-local" value={local} onChange={(e) => setLocal(e.target.value)} />
      <label htmlFor="ae-daily">Emails a day (at most)</label>
      <input
        id="ae-daily"
        type="number"
        min={1}
        max={500}
        value={daily}
        onChange={(e) => setDaily(Number(e.target.value))}
      />
      <label htmlFor="ae-per">Emails a day to one person</label>
      <input id="ae-per" type="number" min={1} max={50} value={per} onChange={(e) => setPer(Number(e.target.value))} />
      <div>
        <button type="button" className={`opt ${ask ? "on" : ""}`} onClick={() => setAsk(!ask)}>
          A person approves email to anyone this bot never wrote to
        </button>
        <button type="button" className={`opt ${on ? "on" : ""}`} onClick={() => setOn(!on)}>
          {on ? "Address on" : "Address off"}
        </button>
      </div>
      <div className="row" style={{ marginTop: 12 }}>
        <button
          type="button"
          className="btn"
          onClick={() =>
            onSave({
              ...(local !== (a.localPart ?? "") ? { localPart: local } : {}),
              dailyCap: daily,
              perRecipientCap: per,
              newRecipients: ask ? "ask" : "mode",
              enabled: on,
            })
          }
        >
          Save
        </button>
        <button type="button" className="btn g" onClick={onClose}>
          Cancel
        </button>
      </div>
    </div>
  );
}
