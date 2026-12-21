"use client";
import { useCallback, useEffect, useState } from "react";
import { approvalWords } from "@/lib/approval-words";
import { api } from "@/lib/client";

/**
 * A step on a bot's computer that waits for a person (Settings → Permissions said so): what the step does, in plain
 * words from the page, why it was not let through, and Approve / Say no. Used on Approvals; the chat embeds it with
 * just the approval id (it loads and follows the approval itself) — <ComputerApprovalCard id={approvalId} />.
 *
 * API: GET /api/gateway/approvals/<id> → { approval: { id, status, who, step, reason, argsSummary, resultSummary } };
 * POST the same address with { decision: "approve" | "reject" }.
 */
export interface ComputerApproval {
  id: string;
  status: string;
  who: string;
  /** 'Click button "Reply" on x.com': always plain words from the server (null only from an older server). */
  step: string | null;
  /** Why it waits: the hard floor, an Ask-first rule, the approval model's reason; null in Ask every time. */
  reason: string | null;
  argsSummary: string;
  tool?: string;
  resultSummary?: string | null;
}

const DONE: Record<string, string> = {
  approved: "Approved: the bot did it",
  rejected: "You said no: the bot will not do it",
  failed: "Approved, but the step failed",
};

export function ComputerApprovalCard({
  id,
  initial,
  onDone,
  compact = false,
}: {
  id: string;
  initial?: ComputerApproval;
  onDone?: (status: "approved" | "rejected" | "failed") => void;
  compact?: boolean;
}) {
  const [a, setA] = useState<ComputerApproval | null>(initial ?? null);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const load = useCallback(async () => {
    const r = await api<{ approval: ComputerApproval }>(`/api/gateway/approvals/${id}`);
    setA(r.approval);
  }, [id]);
  useEffect(() => {
    if (!initial) load().catch((e) => setErr((e as Error).message));
  }, [initial, load]);
  // While it waits, follow it: someone may decide it on Approvals or on a phone.
  useEffect(() => {
    if (a && a.status !== "pending") return;
    const t = setInterval(() => load().catch(() => {}), 5000);
    return () => clearInterval(t);
  }, [a, load]);

  async function decide(decision: "approve" | "reject") {
    setErr("");
    setBusy(true);
    try {
      const r = await api<{ status: string }>(`/api/gateway/approvals/${id}`, { method: "POST", json: { decision } });
      const st = (r.status === "rejected" ? "rejected" : r.status === "failed" ? "failed" : "approved") as
        | "approved"
        | "rejected"
        | "failed";
      setA((x) => (x ? { ...x, status: st } : x));
      onDone?.(st);
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (!a) return <p className="note">{err || "Loading…"}</p>;
  const btn = compact ? { minHeight: 34, padding: "4px 12px" } : undefined;
  // never the stored arguments as JSON: words, from the server or made here
  const words = a.step
    ? { step: a.step, reason: a.reason }
    : approvalWords(a.tool ?? "confirmed_action", a.argsSummary);
  return (
    <div className="computer-approval" data-testid="computer-approval">
      <p style={{ margin: "2px 0" }}>
        <b>{words.step || "A step on the bot's computer"}</b>
      </p>
      {words.reason && <p className="note">{words.reason}</p>}
      {err && <p className="err">{err}</p>}
      {a.status === "pending" ? (
        <div className="row approval-actions">
          <button type="button" className="btn" style={btn} disabled={busy} onClick={() => decide("approve")}>
            Approve
          </button>
          <button type="button" className="btn g" style={btn} disabled={busy} onClick={() => decide("reject")}>
            Say no
          </button>
        </div>
      ) : (
        <p className="note">{DONE[a.status] ?? a.status}</p>
      )}
    </div>
  );
}
