"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { WhereItRuns } from "@/lib/mode-context";
import { DEFAULT_EMAIL_CATEGORIES } from "@/lib/packs";

interface Msg {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  unread?: boolean;
}
interface Sorted {
  id: string;
  category: string;
  suspicious: boolean;
  reason: string;
}

/**
 * Email triage (S.email). Reads the triage mailbox through the MCP gateway as you, sorts with the model,
 * and saves replies as drafts in the mailbox. Nothing is sent from here.
 */
const EXAMPLE: [string, string, string, string][] = [
  [
    "accounts@supplier.example",
    "Invoice 2291 is overdue",
    "Billing",
    "Thanks, we'll check the invoice and reply today.",
  ],
  [
    "sam@newco.example",
    "Do you take on new customers?",
    "New enquiry",
    "Thanks for getting in touch. Could you tell us…",
  ],
  [
    "it-desk@unknown.example",
    "Please confirm your new bank details",
    "Flagged",
    "No draft: asks to change bank details",
  ],
];

export default function EmailTriage() {
  const [d, setD] = useState<any>(null);
  const [sorted, setSorted] = useState<Record<string, Sorted>>({});
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");

  const load = useCallback(async () => setD(await api("/api/email/inbox")), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);

  async function sort() {
    setErr("");
    setBusy("sort");
    try {
      const ids = (d.messages as Msg[]).slice(0, 10).map((m) => m.id);
      const r = await api("/api/email/sort", { method: "POST", json: { ids } });
      setSorted(Object.fromEntries(r.results.map((x: Sorted) => [x.id, x])));
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  async function draft(id: string) {
    setErr("");
    setBusy(id);
    try {
      const r = await api("/api/email/draft", { method: "POST", json: { id } });
      setDrafts({ ...drafts, [id]: r.drafted ? `Draft saved: “${r.preview.slice(0, 140)}…”` : r.reason });
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;
  if (!d.mailbox) {
    return (
      <>
        <h1>Email triage</h1>
        <p className="note">Sort a shared mailbox and save draft replies; a person reviews and sends every reply.</p>
        <WhereItRuns work="email" />
        <div className="card">
          <p>No mailbox is connected for triage yet. Once one is, it works like this:</p>
          <div className="tablewrap" style={{ overflowX: "auto" }}>
            <table>
              <caption className="note" style={{ textAlign: "left", captionSide: "top" }}>
                Example (made-up mail)
              </caption>
              <thead>
                <tr>
                  <th>From</th>
                  <th>Subject</th>
                  <th>Sorted as</th>
                  <th>Draft saved</th>
                </tr>
              </thead>
              <tbody>
                {EXAMPLE.map((r) => (
                  <tr key={r[1]}>
                    <td>{r[0]}</td>
                    <td>{r[1]}</td>
                    <td>
                      <span className={`pill ${r[2] === "Flagged" ? "rd" : ""}`}>{r[2]}</span>
                    </td>
                    <td className="note">{r[3]}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <p className="note">
            It sorts into {DEFAULT_EMAIL_CATEGORIES.join(", ")} unless you choose your own, and flags mail that asks for
            passwords, money or changed bank details. Drafts wait in the mailbox for a person to send.
          </p>
          <Link className="btn" href="/email/connect">
            Connect a mailbox
          </Link>
        </div>
      </>
    );
  }
  const msgs = d.messages as Msg[];
  return (
    <>
      <h1>Email triage</h1>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <div>
          <b>Connected: {d.mailbox.name}</b>
          <WhereItRuns work="email" />
          <div className="note">
            The server can read mail and save drafts; sending stays with a person. Sort into:{" "}
            {d.mailbox.categories.join(", ")}
          </div>
        </div>
        <Link className="btn g" href="/email/connect">
          Mailbox settings
        </Link>
      </div>
      {err && <p className="err">{err}</p>}
      <p className="note" style={{ marginTop: 10 }}>
        Drafts appear in the mailbox's Drafts folder. Every read and draft is in the Activity log under this connector.
      </p>
      <div className="row" style={{ margin: "10px 0" }}>
        <button type="button" className="btn" disabled={busy !== "" || msgs.length === 0} onClick={sort}>
          {busy === "sort" ? "Sorting…" : "Sort the newest 10"}
        </button>
        <button type="button" className="btn g" onClick={() => load().catch((e) => setErr(e.message))}>
          Refresh
        </button>
      </div>
      <table>
        <thead>
          <tr>
            <th>From</th>
            <th>Subject</th>
            <th>Sorted as</th>
            <th>Draft</th>
          </tr>
        </thead>
        <tbody>
          {msgs.length === 0 && (
            <tr>
              <td colSpan={4} className="note">
                The inbox is empty.
              </td>
            </tr>
          )}
          {msgs.map((m) => {
            const s = sorted[m.id];
            return (
              <tr key={m.id}>
                <td>
                  {m.from}
                  <div className="note">{fmtDate(m.date)}</div>
                </td>
                <td>{m.unread ? <b>{m.subject}</b> : m.subject}</td>
                <td>
                  {s ? (
                    <>
                      <span className={s.suspicious ? "rd" : ""}>{s.suspicious ? "Suspicious" : s.category}</span>
                      {s.reason && <div className="note">{s.reason}</div>}
                    </>
                  ) : (
                    <span className="note">—</span>
                  )}
                </td>
                <td>
                  {drafts[m.id] ? (
                    <span className="note">{drafts[m.id]}</span>
                  ) : s?.suspicious ? (
                    <span className="rd">Not drafted: {s.reason || "looks suspicious"}</span>
                  ) : s && s.category !== "Ignore" ? (
                    <button type="button" className="btn g small" disabled={busy !== ""} onClick={() => draft(m.id)}>
                      {busy === m.id ? "Drafting…" : "Draft a reply"}
                    </button>
                  ) : (
                    <span className="note">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </>
  );
}
