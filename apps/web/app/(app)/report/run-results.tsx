"use client";

export const SUITE_NAMES: Record<string, string> = {
  invoices: "Invoice fields",
  qa: "Answers and refusals",
  attacks: "Planted-instruction attacks",
  load: "Load: people at once",
  backup: "Backup and restore check",
};

/** Meters for one run's results (also used by the setup wizard's test step). */
export function RunResults({ run }: { run: any }) {
  return (
    <>
      {run.results.map((r: any) => (
        <div key={r.key}>
          <div className="line" style={{ borderBottom: 0, paddingBottom: 4 }}>
            <span>{r.label}</span>
            <b className={r.pass === false ? "rd" : r.pass ? "" : "note"}>{r.value}</b>
          </div>
          <div className={`meter ${r.pass === false ? "rd" : r.pass ? "ok" : ""}`}>
            <b style={{ width: `${r.score ?? 0}%` }} />
          </div>
        </div>
      ))}
      {run.status === "running" && run.progress?.now && (
        <p className="note" style={{ marginTop: 10 }}>
          Running: {SUITE_NAMES[run.progress.now] ?? run.progress.now} ({run.progress.done} of {run.progress.total}{" "}
          done)
        </p>
      )}
      {run.error && <p className="err">{run.error}</p>}
    </>
  );
}

export function statusTitle(s: string): string {
  return s === "passed" ? "passed" : s === "failed" ? "not passed" : s === "running" ? "running" : "stopped";
}
