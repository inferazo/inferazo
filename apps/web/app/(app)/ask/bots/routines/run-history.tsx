"use client";
import Link from "next/link";
import { Fragment, useEffect, useState } from "react";
import { statusPill } from "@/lib/bots-ui";
import { api, fmtDate, usd } from "@/lib/client";
import { PROBLEM_TITLES, type RoutineProblem } from "@/lib/routine-status";

interface Step {
  kind: string;
  tool: string | null;
  status: string;
  detail: string | null;
  createdAt: string;
}
interface HistRun {
  id: string;
  trigger: string;
  status: string;
  result: string | null;
  error: string | null;
  roomId: string | null;
  toolCalls: number;
  modelCalls: number;
  costUsd: number;
  createdAt: string;
  durationS: number | null;
  problem: RoutineProblem | null;
  steps: Step[];
}

export const duration = (s: number | null) =>
  s === null ? "—" : s < 60 ? `${s} s` : `${Math.floor(s / 60)} min ${s % 60} s`;

/** The last 50 runs of one routine: status, when, how long, cost, the output and the steps. */
export function RunHistory(p: {
  routine: { id: string; name: string };
  rooms: { id: string; slug: string }[];
  onClose: () => void;
}) {
  const [runs, setRuns] = useState<HistRun[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [err, setErr] = useState("");
  useEffect(() => {
    api(`/api/bots/routines/${p.routine.id}/runs`)
      .then((r) => setRuns(r.runs))
      .catch((e) => setErr(e.message));
  }, [p.routine.id]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && p.onClose();
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [p.onClose]);
  const roomSlug = (id: string | null) => p.rooms.find((r) => r.id === id)?.slug;

  return (
    <div className="rt-overlay" role="dialog" aria-modal="true" aria-label={`Run history: ${p.routine.name}`}>
      <div className="rt-sheet">
        <header>
          <h2>Run history: {p.routine.name}</h2>
          <button type="button" className="btn g" onClick={p.onClose}>
            Close
          </button>
        </header>
        <p className="note">The last 50 runs, newest first.</p>
        {err && <p className="err">{err}</p>}
        {runs && !runs.length && <p className="note">No runs yet.</p>}
        {runs && runs.length > 0 && (
          <table>
            <thead>
              <tr>
                <th>Started</th>
                <th>Status</th>
                <th>Took</th>
                <th>Cost</th>
                <th>Output</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <Fragment key={r.id}>
                  <tr data-run={r.id}>
                    <td>{fmtDate(r.createdAt)}</td>
                    <td>
                      {statusPill(r.status)}
                      {r.problem && (
                        <span className={`rt-problem${r.problem.kind === "person" ? " am" : ""}`}>
                          {PROBLEM_TITLES[r.problem.kind]}: {r.problem.text}
                        </span>
                      )}
                    </td>
                    <td>{duration(r.durationS)}</td>
                    <td>{usd(r.costUsd)}</td>
                    <td style={{ maxWidth: 360 }}>
                      {r.result ? (
                        <span title={r.result}>
                          {r.result.slice(0, 140)}
                          {r.result.length > 140 ? "…" : ""}
                        </span>
                      ) : (
                        "—"
                      )}{" "}
                      {roomSlug(r.roomId) && <Link href={`/ask/bots/room/${roomSlug(r.roomId)}`}>Open in room</Link>}
                    </td>
                    <td>
                      <button type="button" className="btn g sm" onClick={() => setOpen(open === r.id ? null : r.id)}>
                        {open === r.id ? "Hide steps" : `Steps (${r.steps.length})`}
                      </button>
                    </td>
                  </tr>
                  {open === r.id && (
                    <tr>
                      <td colSpan={6}>
                        {r.result && <pre style={{ whiteSpace: "pre-wrap", fontSize: 13 }}>{r.result}</pre>}
                        <ol className="rt-steps">
                          {r.steps.map((s, i) => (
                            // biome-ignore lint/suspicious/noArrayIndexKey: steps are fixed once loaded
                            <li key={i}>
                              {new Date(s.createdAt).toLocaleTimeString()} · {s.kind}
                              {s.tool ? ` ${s.tool}` : ""} · {s.status}
                              {s.detail ? ` · ${s.detail}` : ""}
                            </li>
                          ))}
                        </ol>
                        <span className="note">
                          {r.modelCalls} model calls · {r.toolCalls} tool calls
                        </span>
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
