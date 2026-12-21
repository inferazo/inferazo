"use client";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { actionLabel, actorLabel, describeDetail, formatUsd } from "@/lib/activity-labels";
import type { BotAvatar } from "@/lib/bot-avatar";
import { api, fmtDate } from "@/lib/client";
import { modelLabel } from "@/lib/privacy";
import { BotAvatarIcon } from "../ask/bots/bot/avatar";

interface Row {
  id: string;
  createdAt: string;
  actorEmail: string | null;
  action: string;
  targetType: string | null;
  detail: Record<string, unknown>;
  model: string | null;
  promptTokens: number | null;
  completionTokens: number | null;
  costUsd: number | null;
  promptText: string | null;
}

const FILTERS: [string, string][] = [
  ["", "Everything"],
  ["a:auth.", "Sign-ins"],
  ["a:document.", "Documents"],
  ["a:ask.", "Questions"],
  ["a:model.call", "Model use and cost"],
  ["a:bot.", "Bots"],
  ["a:routine.", "Routines"],
  ["a:admin.", "Admin changes"],
  ["a:connector.", "All connector activity"],
];
const PROBLEM: Record<string, string> = {
  missing: "an entry is missing",
  unlinked: "an entry does not link to the one before it",
  changed: "an entry was changed after it was written",
  missing_end: "the newest entries are missing",
};

type BotLite = { id: string; name: string; avatar?: Partial<BotAvatar> | null };

/** The bot an entry is about (its picture goes beside "Who"): the acting bot, else the bot named in the details. */
function rowBot(r: Row, bots: BotLite[]): BotLite | null {
  const d = r.detail ?? {};
  const by = typeof d.by === "string" && d.by.startsWith("bot:") ? d.by.slice(4) : null;
  const id = by ?? (typeof d.botId === "string" ? d.botId : null);
  return id ? (bots.find((b) => b.id === id) ?? null) : null;
}

export default function Activity() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [err, setErr] = useState("");
  const [conns, setConns] = useState<{ id: string; name: string }[]>([]);
  const [bots, setBots] = useState<BotLite[]>([]);
  useEffect(() => {
    api("/api/bots")
      .then((r) => setBots(r.bots ?? []))
      .catch(() => {});
  }, []);
  const [filter, setFilter] = useState<string | null>(null);
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
  const [check, setCheck] = useState<{ ok: boolean; text: string } | null>(null);
  useEffect(() => {
    const q = new URLSearchParams(window.location.search);
    setFilter(q.get("connector") ? `c:${q.get("connector")}` : q.get("action") ? `a:${q.get("action")}` : "");
    api("/api/connectors")
      .then((r) => setConns(r.connectors.map((c: { id: string; name: string }) => ({ id: c.id, name: c.name }))))
      .catch(() => {});
  }, []);
  const query = useCallback(() => {
    const q = new URLSearchParams();
    if (filter?.startsWith("c:")) q.set("connector", filter.slice(2));
    else if (filter?.startsWith("a:")) q.set("action", filter.slice(2));
    if (from) q.set("from", from);
    if (to) q.set("to", to);
    return q;
  }, [filter, from, to]);
  useEffect(() => {
    if (filter === null) return;
    const qs = query().toString();
    api(`/api/activity${qs ? `?${qs}` : ""}`)
      .then((r) => setRows(r.activity))
      .catch((e) => setErr(e.message));
  }, [filter, query]);
  function exportHref(format: "csv" | "jsonl") {
    const q = query();
    q.set("format", format);
    return `/api/activity/export?${q}`;
  }
  async function verify() {
    setCheck({ ok: true, text: "Checking every entry…" });
    try {
      const r = await api("/api/activity/verify", { method: "POST" });
      setCheck(
        r.ok
          ? {
              ok: true,
              text: `Intact: all ${r.checked.toLocaleString("en-US")} entries are present, in order and unchanged.`,
            }
          : { ok: false, text: `Not intact: ${PROBLEM[r.problem] ?? r.problem} (entry number ${r.badSeq}).` },
      );
    } catch (e) {
      setCheck({ ok: false, text: (e as Error).message });
    }
  }
  return (
    <>
      <h1>Activity log</h1>
      <p className="note">
        Who did what in this workspace: sign-ins, uploads, questions, admin changes and every model call with its model,
        tokens and cost. Question text is stored only if "Keep question text in the activity log" is on in Settings.
      </p>
      {err && <p className="err">{err}</p>}
      <label htmlFor="flt">Show</label>
      <select
        id="flt"
        name="filter"
        style={{ maxWidth: 360 }}
        value={filter ?? ""}
        onChange={(e) => {
          setRows(null);
          setFilter(e.target.value);
        }}
      >
        {FILTERS.map(([v, l]) => (
          <option key={v} value={v}>
            {l}
          </option>
        ))}
        {conns.map((c) => (
          <option key={c.id} value={`c:${c.id}`}>
            Connector: {c.name}
          </option>
        ))}
      </select>
      <div className="row" style={{ gap: 12, flexWrap: "wrap", alignItems: "flex-end" }}>
        <div>
          <label htmlFor="from">From</label>
          <input id="from" type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        </div>
        <div>
          <label htmlFor="to">To</label>
          <input id="to" type="date" value={to} onChange={(e) => setTo(e.target.value)} />
        </div>
        <a className="btn g" href={exportHref("csv")} download>
          Export CSV
        </a>
        <a className="btn g" href={exportHref("jsonl")} download>
          Export JSON Lines
        </a>
        <button type="button" className="btn g" onClick={verify}>
          Verify log integrity
        </button>
      </div>
      <p className="note">
        Exports include everything shown here for the chosen filter and dates, every stored field, and each entry's
        number and hash. Entries are chained: each stores the hash of the one before, and no one, admins included, can
        change or delete them; only the retention period removes old ones (
        <Link href="/settings/activity">retention and forwarding</Link>).
      </p>
      {check && <p className={check.ok ? "note" : "err"}>{check.text}</p>}
      <div className="tablewrap" style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Time</th>
              <th>Who</th>
              <th>What</th>
              <th>Details</th>
            </tr>
          </thead>
          <tbody>
            {(rows ?? []).map((r) => (
              <tr key={r.id}>
                <td className="note">{fmtDate(r.createdAt)}</td>
                <td style={{ overflowWrap: "anywhere" }}>
                  {(() => {
                    const b = rowBot(r, bots);
                    const who = actorLabel(r);
                    if (!b) return who;
                    return (
                      <>
                        <BotAvatarIcon bot={b} size={18} /> {who.startsWith("Bot: ") || who === "A bot" ? b.name : who}
                      </>
                    );
                  })()}
                </td>
                <td>{actionLabel(r.action, r.detail ?? {})}</td>
                <td className="note">
                  {r.model && (
                    <div title={r.model}>
                      {modelLabel(r.model)} · {(r.promptTokens ?? 0).toLocaleString("en-US")} tokens in,{" "}
                      {(r.completionTokens ?? 0).toLocaleString("en-US")} out · {formatUsd(Number(r.costUsd ?? 0))}
                    </div>
                  )}
                  {describeDetail(r.action, r.detail ?? {}).join(" · ")}
                  {r.promptText && <div>“{r.promptText}”</div>}
                </td>
              </tr>
            ))}
            {rows !== null && rows.length === 0 && (
              <tr>
                <td colSpan={4} className="note">
                  {filter
                    ? "Nothing of this kind has happened in this workspace yet. Pick Everything to see all activity."
                    : "Nothing has happened in this workspace yet."}
                </td>
              </tr>
            )}
            {rows === null && !err && (
              <tr>
                <td colSpan={4} className="note">
                  Loading…
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </>
  );
}
