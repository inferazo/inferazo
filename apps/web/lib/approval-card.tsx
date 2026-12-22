"use client";
import { applyDraftEdits, draftOf } from "@inferazo/bots/drafts";
import { useState } from "react";

/**
 * One waiting bot action. Outbound actions (email, message, calendar event, pull request, form) show as a draft card:
 * the fields, a sentence saying what Send will do, and Send / Edit / Discard. Edits go with Send and the action runs
 * with the person's version. Anything else shows what it would do and Approve / Not now. Used in rooms, on a bot's
 * page, on Approvals (phone) and in Bots › Approvals.
 */
export interface CardApproval {
  id: string;
  status: string;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  summary?: string | null;
  reviewReason?: string | null;
  editedArgs?: Record<string, unknown> | null;
}

const DONE_WORDS: Record<string, [string, string]> = {
  approved: ["Sent", "Approved"],
  done: ["Sent", "Done"],
  rejected: ["Discarded", "Turned down"],
  expired: ["Lapsed: nobody decided in time", "Lapsed"],
  failed: ["Failed", "Failed"],
};

export function ApprovalCard({
  a,
  onDecide,
  compact = false,
  canDecide = true,
  messageBody,
}: {
  a: CardApproval;
  /** Resolves when saved; throws with a readable message. */
  onDecide: (decision: "approve" | "reject", edits?: Record<string, string>) => Promise<void>;
  compact?: boolean;
  /** false: shown read-only (an admin reading someone's conversation). */
  canDecide?: boolean;
  /**
   * The chat message the card sits under. When it already says the summary (the broker writes "<summary> It waits for
   * a person to approve."), the card does not repeat it: until 21 Dec 2026 rooms and bot chats showed it twice.
   */
  messageBody?: string;
}) {
  const shown = a.editedArgs ?? a.args;
  const draft = draftOf(a.tool, a.effect, shown);
  const [editing, setEditing] = useState(false);
  const [edits, setEdits] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const pending = a.status === "pending";
  const btn = compact ? { minHeight: 34, padding: "4px 12px" } : undefined;

  // The sentence follows the person's edits as they type; an invalid edit keeps the last good sentence.
  let preview = draft;
  if (draft && Object.keys(edits).length) {
    try {
      preview = draftOf(a.tool, a.effect, applyDraftEdits(a.tool, a.effect, a.args, edits).args) ?? draft;
    } catch {}
  }

  async function decide(d: "approve" | "reject") {
    setErr("");
    setBusy(true);
    try {
      await onDecide(d, d === "approve" && Object.keys(edits).length ? edits : undefined);
      setEditing(false);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (!draft) {
    return (
      <div className="approval-card-body">
        {a.summary ? (
          messageBody?.includes(a.summary.trim()) ? null : (
            <p>{a.summary}</p>
          )
        ) : (
          <pre className="log">{JSON.stringify(a.args, null, 1).slice(0, 600)}</pre>
        )}
        {a.reviewReason && <p className="note">Why it asks: {a.reviewReason}</p>}
        {err && <p className="err">{err}</p>}
        {pending && canDecide ? (
          <div className="row approval-actions" style={{ marginTop: 6 }}>
            <button type="button" className="btn" style={btn} disabled={busy} onClick={() => decide("approve")}>
              Approve
            </button>
            <button type="button" className="btn g" style={btn} disabled={busy} onClick={() => decide("reject")}>
              Not now
            </button>
          </div>
        ) : pending ? null : (
          <span className={`pill ${a.status === "approved" || a.status === "done" ? "ok" : "rd"}`}>
            {DONE_WORDS[a.status]?.[1] ?? a.status}
          </span>
        )}
      </div>
    );
  }

  return (
    <section className={`draft-card draft-${draft.kind}`} aria-label={`${draft.title} draft`}>
      <div className="draft-head">
        <b>{draft.title}</b>
        {!pending && (
          <span className={`pill ${a.status === "approved" || a.status === "done" ? "ok" : "rd"}`}>
            {DONE_WORDS[a.status]?.[0] ?? a.status}
            {a.editedArgs ? " · edited" : ""}
          </span>
        )}
      </div>
      <p className="draft-what">
        {pending ? "Send will do this: " : ""}
        {preview!.what}
      </p>
      <dl className="draft-fields">
        {draft.fields.map((f) => {
          const id = `draft-${a.id}-${f.key || f.label}`;
          const value = edits[f.key] ?? f.value;
          return (
            <div key={id} className="draft-field">
              <dt>
                <label htmlFor={id}>{f.label}</label>
              </dt>
              <dd>
                {editing && !f.readOnly ? (
                  f.multiline ? (
                    <textarea
                      id={id}
                      name={f.key}
                      rows={Math.min(12, Math.max(3, value.split("\n").length + 1))}
                      value={value}
                      onChange={(e) => setEdits({ ...edits, [f.key]: e.target.value })}
                    />
                  ) : (
                    <input
                      id={id}
                      name={f.key}
                      value={value}
                      placeholder={f.list ? "name@example.com, other@example.com" : undefined}
                      onChange={(e) => setEdits({ ...edits, [f.key]: e.target.value })}
                    />
                  )
                ) : f.multiline ? (
                  <div id={id} className="draft-body">
                    {value}
                  </div>
                ) : (
                  <span id={id}>{value || <span className="note">(empty)</span>}</span>
                )}
              </dd>
            </div>
          );
        })}
      </dl>
      {a.reviewReason && <p className="note">Why it asks: {a.reviewReason}</p>}
      {err && <p className="err">{err}</p>}
      {pending && canDecide && (
        <div className="row approval-actions">
          <button type="button" className="btn" style={btn} disabled={busy} onClick={() => decide("approve")}>
            {Object.keys(edits).length ? "Send my version" : "Send"}
          </button>
          <button
            type="button"
            className="btn g"
            style={btn}
            disabled={busy}
            aria-pressed={editing}
            onClick={() => setEditing(!editing)}
          >
            {editing ? "Done editing" : "Edit"}
          </button>
          <button type="button" className="btn g" style={btn} disabled={busy} onClick={() => decide("reject")}>
            Discard
          </button>
        </div>
      )}
    </section>
  );
}
