"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";

interface Thread {
  id: string;
  subject: string;
  with: string;
  last: string;
  count: number;
  state: "waiting" | "answered" | "filed" | "needs_ok" | "refused";
  folder: string | null;
  flagged: boolean;
  preview: string;
}
interface Inbox {
  address: {
    address: string;
    enabled: boolean;
    dailyCap: number;
    perRecipientCap: number;
    newRecipients: "ask" | "mode";
    paused: string | null;
  } | null;
  emailOn: boolean;
  unavailable: string | null;
  canManage: boolean;
  readsBodies: boolean;
  threads: Thread[];
}
interface Message {
  id: string;
  direction: "in" | "out";
  status: string;
  reason: string | null;
  from: string;
  to: string[];
  subject: string;
  body: string;
  attachments: { name: string; size: number; documentId?: string | null; blocked?: string }[];
  flags: { kind: string; detail: string }[];
  folder: string | null;
  createdAt: string;
}
interface ThreadView {
  readsBodies: boolean;
  messages: Message[];
  waiting: { approvalId: string; mailId: string; body: string; createdAt: string }[];
}

const STATE: Record<Thread["state"], [string, string]> = {
  waiting: ["New", "am"],
  answered: ["Answered", "ok"],
  filed: ["Filed", ""],
  needs_ok: ["Reply needs your OK", "am"],
  refused: ["Not taken", ""],
};

const OUT_STATUS: Record<string, string> = {
  sent: "Sent",
  failed: "Not sent",
  blocked: "Not sent",
  rejected: "Not sent",
  waiting_approval: "Waiting for approval",
};

/**
 * A bot's Inbox (bot details panel): its own address, whether it may send, and its conversations: what came in, what
 * it answered, what waits for a person's OK. Mail text is shown to admins and the bot's person; others see who and when.
 */
export function InboxTab({ botId }: { botId: string }) {
  const [box, setBox] = useState<Inbox | null>(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<Thread | null>(null);
  const [show, setShow] = useState<"inbox" | "all">("inbox");
  const load = useCallback(async () => setBox(await api<Inbox>(`/api/bots/${botId}/inbox`)), [botId]);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  if (!box) return <p className="note">{err || "Loading…"}</p>;
  const a = box.address;
  const threads = box.threads.filter((t) => show === "all" || (t.state !== "filed" && t.state !== "refused"));
  return (
    <div className="bp-inbox">
      <section className="bp-sec" aria-label="Address">
        <h4>Email address</h4>
        {a ? (
          <>
            <code style={{ wordBreak: "break-all" }}>{a.address}</code>
            <span className="bp-row-sub">
              {a.paused
                ? `Sending paused: ${a.paused}`
                : !a.enabled
                  ? "Switched off"
                  : `Up to ${a.dailyCap} emails a day, ${a.perRecipientCap} to one person${
                      a.newRecipients === "ask" ? "; asks you before writing to someone new" : ""
                    }`}
            </span>
          </>
        ) : (
          <p className="note">
            {box.unavailable ??
              (box.emailOn ? "This bot has no email address yet." : "Bot email is off in this workspace.")}{" "}
            {box.canManage && !box.unavailable && <Link href="/ask/bots/email">Give it one in Bot email</Link>}
          </p>
        )}
      </section>
      {(a || box.threads.length > 0) && (
        <section className="bp-sec" aria-label="Conversations">
          <h4>Conversations</h4>
          <fieldset className="bp-chips" aria-label="Show">
            {(["inbox", "all"] as const).map((k) => (
              <button
                key={k}
                type="button"
                className={`bp-chipbtn ${show === k ? "on" : ""}`}
                aria-pressed={show === k}
                onClick={() => setShow(k)}
              >
                {k === "inbox" ? "Inbox" : "All"}
              </button>
            ))}
          </fieldset>
          {err && <p className="err">{err}</p>}
          {!threads.length && <p className="note">No mail yet. Email to its address shows here.</p>}
          <ul className="bp-list">
            {threads.map((t) => {
              const [words, tone] = STATE[t.state];
              return (
                <li key={t.id}>
                  <button type="button" className="bp-lib-row" onClick={() => setOpen(t)}>
                    <span style={{ minWidth: 0, flex: 1 }}>
                      <span className="bp-row-name">
                        {t.subject}
                        {t.count > 1 && <span className="note"> ({t.count})</span>}
                      </span>
                      <span className="bp-row-sub">
                        {t.with} · {fmtDate(t.last)}
                        {t.flagged && " · had instructions for AI assistants"}
                      </span>
                      {t.preview && <span className="bp-row-sub">{t.preview}</span>}
                    </span>
                    <span className={`pill ${tone}`}>{t.folder && t.state === "filed" ? t.folder : words}</span>
                  </button>
                </li>
              );
            })}
          </ul>
        </section>
      )}
      {open && (
        <ThreadModal
          botId={botId}
          thread={open}
          onClose={() => setOpen(null)}
          onChanged={() => load().catch((e) => setErr(e.message))}
        />
      )}
    </div>
  );
}

function ThreadModal({
  botId,
  thread,
  onClose,
  onChanged,
}: {
  botId: string;
  thread: Thread;
  onClose: () => void;
  onChanged: () => void;
}) {
  const [v, setV] = useState<ThreadView | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(
    async () => setV(await api<ThreadView>(`/api/bots/${botId}/inbox/${thread.id}`)),
    [botId, thread.id],
  );
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  useEffect(() => {
    const esc = (e: KeyboardEvent) => e.key === "Escape" && onClose();
    window.addEventListener("keydown", esc);
    return () => window.removeEventListener("keydown", esc);
  }, [onClose]);
  const lastIn = v?.messages.filter((m) => m.direction === "in").at(-1);
  async function file(folder: string | null) {
    if (!lastIn) return;
    setErr("");
    try {
      await api(`/api/bots/${botId}/inbox/mail/${lastIn.id}`, { method: "PATCH", json: { folder } });
      await load();
      onChanged();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  return (
    <div className="bp-modal-bg">
      <button type="button" className="bp-scrim" aria-label="Close" tabIndex={-1} onClick={onClose} />
      <div className="bp-modal" role="dialog" aria-modal="true" aria-label={thread.subject}>
        <div className="bp-modal-head">
          <div style={{ minWidth: 0 }}>
            <h3 style={{ margin: 0 }}>{thread.subject}</h3>
            <span className="note">With {thread.with}</span>
          </div>
          <button type="button" className="icon-btn bp-x" aria-label="Close" onClick={onClose}>
            ✕
          </button>
        </div>
        <div className="bp-modal-body">
          {err && <p className="err">{err}</p>}
          {!v && !err && <p className="note">Loading…</p>}
          {v?.messages.map((m) => (
            <article key={m.id} className={`msg ${m.direction === "out" ? "bot" : ""}`} style={{ maxWidth: "100%" }}>
              <div className="note">
                {m.direction === "in" ? `From ${m.from}` : `The bot wrote to ${m.to.join(", ")}`} ·{" "}
                {fmtDate(m.createdAt)}
                {m.direction === "out" && ` · ${OUT_STATUS[m.status] ?? m.status}`}
                {m.reason && ` (${m.reason})`}
              </div>
              {m.flags.length > 0 && (
                <p className="note warn">
                  Instructions aimed at AI assistants: {m.flags.map((f) => f.detail).join("; ")}. The bot treats them as
                  data and does not follow them.
                </p>
              )}
              {v.readsBodies ? (
                <pre style={{ whiteSpace: "pre-wrap", margin: "6px 0", font: "inherit" }}>{m.body || "(no text)"}</pre>
              ) : (
                <p className="note">Only the bot's person and admins read the text.</p>
              )}
              {m.attachments.length > 0 && (
                <ul className="bp-list">
                  {m.attachments.map((at) => (
                    <li key={at.name} className="note">
                      {at.documentId ? (
                        <a href={`/api/documents/${at.documentId}/file`} target="_blank" rel="noopener noreferrer">
                          {at.name}
                        </a>
                      ) : (
                        at.name
                      )}
                      {at.blocked ? ` (blocked: ${at.blocked})` : at.documentId ? " (in the Library)" : ""}
                    </li>
                  ))}
                </ul>
              )}
            </article>
          ))}
          {v?.waiting.map((w) => (
            <article key={w.approvalId} className="msg bot" style={{ maxWidth: "100%" }}>
              <div className="note">The bot's reply waits for a person's OK · {fmtDate(w.createdAt)}</div>
              {w.body && <pre style={{ whiteSpace: "pre-wrap", margin: "6px 0", font: "inherit" }}>{w.body}</pre>}
              <Link href="/ask/bots/approvals">Open Approvals</Link>
            </article>
          ))}
          {v?.readsBodies && lastIn && (
            <div className="row" style={{ marginTop: 10 }}>
              {lastIn.folder ? (
                <button type="button" className="btn g" onClick={() => file(null)}>
                  Back to the inbox
                </button>
              ) : (
                ["done", "archive", "spam"].map((f) => (
                  <button key={f} type="button" className="btn g" onClick={() => file(f)}>
                    {f === "done" ? "Done" : f === "archive" ? "Archive" : "Spam"}
                  </button>
                ))
              )}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
