"use client";
import { useCallback, useEffect, useState } from "react";
import { ApprovalCard } from "@/lib/approval-card";
import type { BotAvatar } from "@/lib/bot-avatar";
import { api, fmtDate } from "@/lib/client";
import { BotAvatarIcon } from "../bot/avatar";

interface Approval {
  id: string;
  botId: string;
  botName: string;
  botAvatar?: Partial<BotAvatar> | null;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  /** Plain words when the tool can say (a new routine: schedule, time zone, room, instructions). */
  summary?: string | null;
  reviewReason?: string | null;
  expiresAt: string;
  createdAt: string;
}

/** Everything bots are waiting on a person for (sending, submitting, buying, deleting), in one queue. */
export default function Approvals() {
  const [list, setList] = useState<Approval[] | null>(null);
  const [err, setErr] = useState("");
  const load = useCallback(async () => setList((await api("/api/bots/approvals")).approvals), []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
  }, [load]);
  async function decide(id: string, decision: "approve" | "reject", edits?: Record<string, string>) {
    await api(`/api/bots/approvals/${id}`, { method: "POST", json: { decision, edits } });
    await load().catch(() => {});
  }
  return (
    <>
      <h2>Approvals</h2>
      <p className="note">
        Bots never send, submit, buy or delete on their own: each of those waits here for a person. An approval lapses
        if nobody decides in time.
      </p>
      {err && <p className="err">{err}</p>}
      {list === null ? (
        <p className="note">Loading…</p>
      ) : list.length === 0 ? (
        <p className="note">Nothing is waiting for you.</p>
      ) : (
        <div className="approval-list">
          {list.map((a) => (
            <div key={a.id} className="card approval-card">
              <div className="note">
                <BotAvatarIcon bot={{ id: a.botId, name: a.botName, avatar: a.botAvatar }} size={20} />{" "}
                <b>{a.botName}</b> wants to <b>{a.tool}</b> <span className="pill am">{a.effect}</span> · asked{" "}
                {fmtDate(a.createdAt)} · lapses {fmtDate(a.expiresAt)}
              </div>
              <ApprovalCard a={{ ...a, status: "pending" }} onDecide={(d, edits) => decide(a.id, d, edits)} />
            </div>
          ))}
        </div>
      )}
    </>
  );
}
