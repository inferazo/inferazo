"use client";
import { Bot, Mail as MailIcon } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ApprovalCard } from "@/lib/approval-card";
import { api, plural } from "@/lib/client";
import { type MailThread, senderName } from "@/lib/mail-calendar";

interface Waiting {
  id: string;
  status: string;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  summary: string | null;
  reviewReason: string | null;
  editedArgs: Record<string, unknown> | null;
  botName: string;
  createdAt: string;
  canDecide: boolean;
}
interface Thread extends MailThread {
  drafts: Waiting[];
}
interface InboxData {
  mailboxes: { id: string; name: string; kind: string }[];
  box: { id: string; name: string } | null;
  threads: Thread[];
  otherDrafts: Waiting[];
}
interface Message {
  id: string;
  from: string;
  to?: string;
  cc?: string;
  subject: string;
  date: string;
  body: string;
  attachments?: string[];
}

const when = (iso: string) =>
  iso
    ? new Date(iso).toLocaleString(undefined, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })
    : "";

/** A bot's waiting draft, with the existing draft card: Send / Edit / Discard go through approvals. */
function DraftBlock({ d, onDone }: { d: Waiting; onDone: () => void }) {
  return (
    <section className="card mail-draft" aria-label={`Draft by ${d.botName}`}>
      <p className="note" style={{ marginTop: 0 }}>
        <Bot size={14} aria-hidden /> {d.botName} wrote this draft. It waits for you: nothing is sent until you press
        Send.
      </p>
      <ApprovalCard
        a={d}
        canDecide={d.canDecide}
        onDecide={async (decision, edits) => {
          await api(`/api/bots/approvals/${d.id}`, { method: "POST", json: { decision, edits } });
          onDone();
        }}
      />
      {!d.canDecide && <p className="note">Only an admin, or the person who asked the bot, can send or discard it.</p>}
    </section>
  );
}

/**
 * Mail: the connected mailboxes this person may read, as threads, read through the gateway as them. Read-only:
 * the only thing done here is deciding a bot's waiting draft, on the thread it answers. Sending stays in approvals.
 */
export default function MailPage() {
  const [d, setD] = useState<InboxData | null>(null);
  const [boxId, setBoxId] = useState("");
  const [q, setQ] = useState("");
  const [search, setSearch] = useState("");
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);
  const [msgs, setMsgs] = useState<Record<string, Message | "loading" | { error: string }>>({});

  const load = useCallback(async () => {
    setErr("");
    try {
      const qs = new URLSearchParams();
      if (boxId) qs.set("box", boxId);
      if (search) qs.set("q", search);
      setD(await api<InboxData>(`/api/mail?${qs}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [boxId, search]);
  useEffect(() => {
    load();
  }, [load]);

  async function readOne(id: string) {
    if (!d?.box || msgs[id]) return;
    setMsgs((m) => ({ ...m, [id]: "loading" }));
    try {
      const r = await api<{ message: Message }>(`/api/mail/${d.box.id}/${encodeURIComponent(id)}`);
      setMsgs((m) => ({ ...m, [id]: r.message }));
    } catch (e) {
      setMsgs((m) => ({ ...m, [id]: { error: (e as Error).message } }));
    }
  }
  function toggle(t: Thread) {
    const next = open === t.key ? null : t.key;
    setOpen(next);
    if (next && t.messages[0]) readOne(t.messages[0].id);
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (!d.box)
    return (
      <>
        <h1>Mail</h1>
        <div className="card">
          <p style={{ marginTop: 0 }}>No connected mailbox you may read.</p>
          <p className="note">
            An admin connects Gmail, Outlook or any IMAP mailbox in <Link href="/connectors">Apps</Link> and chooses who
            may read it.
          </p>
        </div>
      </>
    );
  const drafts = d.threads.reduce((n, t) => n + t.drafts.length, 0) + d.otherDrafts.length;
  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Mail</h1>
        <form
          className="row"
          aria-label="Search mail"
          onSubmit={(e) => {
            e.preventDefault();
            setSearch(q.trim());
          }}
        >
          {d.mailboxes.length > 1 && (
            <select aria-label="Mailbox" value={d.box.id} onChange={(e) => setBoxId(e.target.value)}>
              {d.mailboxes.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          )}
          <input
            aria-label="Search this mailbox"
            placeholder="Search"
            value={q}
            onChange={(e) => setQ(e.target.value)}
          />
          <button type="submit" className="btn g">
            Search
          </button>
          {search && (
            <button
              type="button"
              className="btn g"
              onClick={() => {
                setQ("");
                setSearch("");
              }}
            >
              Clear
            </button>
          )}
        </form>
      </div>
      <p className="note">
        {d.box.name}: {search ? `messages matching "${search}"` : "the newest messages"}, read as you. Nothing is sent
        from here;{" "}
        {drafts
          ? `${plural(drafts, "draft")} from bots wait${drafts === 1 ? "s" : ""} for you below.`
          : "bots' drafts show here when they wait for you."}
      </p>
      {err && <p className="err">{err}</p>}
      {d.otherDrafts.length > 0 && (
        <section aria-label="Drafts waiting">
          <h2>Drafts waiting</h2>
          {d.otherDrafts.map((x) => (
            <DraftBlock key={x.id} d={x} onDone={load} />
          ))}
        </section>
      )}
      {d.threads.length === 0 ? (
        <p className="note">No messages.</p>
      ) : (
        <ul className="mail-threads" aria-label="Threads">
          {d.threads.map((t) => (
            <li key={t.key} className={t.unread ? "unread" : undefined}>
              <button type="button" className="mail-thread" aria-expanded={open === t.key} onClick={() => toggle(t)}>
                <span className="mail-who">{t.senders.slice(0, 3).join(", ")}</span>
                <span className="mail-subject">
                  {t.subject}
                  {t.messages.length > 1 && <span className="note"> ({t.messages.length})</span>}
                  {t.drafts.length > 0 && <span className="pill"> {plural(t.drafts.length, "draft")} waiting</span>}
                </span>
                <span className="note">{when(t.latest)}</span>
              </button>
              {open === t.key && (
                <div className="mail-open">
                  {t.messages.map((m) => {
                    const full = msgs[m.id];
                    return (
                      <article key={m.id} className="card" aria-label={`Message from ${senderName(m.from)}`}>
                        <div className="row" style={{ justifyContent: "space-between" }}>
                          <b>
                            <MailIcon size={14} aria-hidden /> {m.from}
                          </b>
                          <span className="note">{when(m.date ? new Date(m.date).toISOString() : "")}</span>
                        </div>
                        {full && typeof full === "object" && "body" in full ? (
                          <>
                            {full.to && <p className="note">To {full.to}</p>}
                            <pre className="mail-body">{full.body}</pre>
                            {full.attachments?.length ? (
                              <p className="note">Attached: {full.attachments.join(", ")}</p>
                            ) : null}
                          </>
                        ) : full === "loading" ? (
                          <p className="note">Loading…</p>
                        ) : full && typeof full === "object" && "error" in full ? (
                          <p className="err">{full.error}</p>
                        ) : (
                          <>
                            {m.snippet && <p className="note">{m.snippet}</p>}
                            <button type="button" className="btn g" onClick={() => readOne(m.id)}>
                              Read
                            </button>
                          </>
                        )}
                      </article>
                    );
                  })}
                  {t.drafts.map((x) => (
                    <DraftBlock key={x.id} d={x} onDone={load} />
                  ))}
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}
