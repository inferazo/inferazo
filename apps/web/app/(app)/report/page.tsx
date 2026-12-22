"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate } from "@/lib/client";
import { RunResults, statusTitle } from "./run-results";

/** Acceptance report (S.report): the acceptance test run on this server with the model Ask uses. */
export default function Report() {
  const [runs, setRuns] = useState<any[] | null>(null);
  const [mode, setMode] = useState("");
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    const r = await api("/api/report/runs");
    setRuns(r.runs);
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    api("/api/me")
      .then((m) => setMode(m.mode ?? ""))
      .catch(() => {});
  }, [load]);
  const running = runs?.some((r) => r.status === "running");
  useEffect(() => {
    if (!running) return;
    const t = setInterval(() => load().catch(() => {}), 2000);
    return () => clearInterval(t);
  }, [running, load]);

  async function start() {
    setErr("");
    setBusy(true);
    try {
      await api("/api/report/runs", { method: "POST" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy(false);
  }

  if (!runs) return <p className="note">{err || "Loading…"}</p>;
  const last = runs[0];
  return (
    <>
      <h1>Acceptance report{last ? `: ${statusTitle(last.status)}` : ""}</h1>
      <p className="note">
        {last
          ? `Run ${fmtDate(last.createdAt)} on ${mode === "saas" ? "app.inferazo.com" : "this server"} · model ${last.model ?? "—"}`
          : "Run the acceptance test with the model Ask uses: invoice fields, answers with citations, refusals, planted attacks, load and a backup check."}
      </p>
      {err && <p className="err">{err}</p>}
      {last && <RunResults run={last} />}
      <div className="row" style={{ marginTop: 16 }}>
        {last && last.status !== "running" && (
          <a className="btn" href={`/api/report/runs/${last.id}/html`}>
            Download report
          </a>
        )}
        <button type="button" className={last ? "btn g" : "btn"} disabled={busy || running} onClick={start}>
          {running ? "Running…" : last ? "Re-run" : "Run the acceptance test"}
        </button>
      </div>
      <p className="note" style={{ marginTop: 12 }}>
        The cases are bundled samples (invented invoices and documents), so the run uses none of the office's data.
        {mode === "saas" ? " Model calls count towards your plan's AI allowance (a run is about 15 short calls)." : ""}
      </p>
      {runs.length > 1 && (
        <>
          <h2>Earlier runs</h2>
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Result</th>
                <th>Model</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {runs.slice(1).map((r) => (
                <tr key={r.id}>
                  <td>{fmtDate(r.createdAt)}</td>
                  <td className={r.status === "passed" ? "ok" : r.status === "failed" ? "rd" : "note"}>
                    {statusTitle(r.status)}
                  </td>
                  <td>{r.model}</td>
                  <td>
                    {r.status !== "running" && (
                      <a className="btn g small" href={`/api/report/runs/${r.id}/html`}>
                        Download
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}
