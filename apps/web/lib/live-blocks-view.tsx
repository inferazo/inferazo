"use client";
import type { ChartSpec } from "@inferazo/data/chart";
import { useCallback, useEffect, useRef, useState } from "react";
import { DataChart } from "@/app/(app)/ask/data-tab";
import { AnswerMarkdown } from "@/lib/answer-markdown";
import { api } from "@/lib/client";

type Cell = string | number | boolean | null;

/** A block as the server sends it to draw (lib/server/live-pages.ts publicDoc). */
export interface ViewBlock {
  id: string;
  type: "text" | "table" | "chart" | "button" | "form";
  title?: string;
  text?: string;
  runAsOwner?: boolean;
  maxRows?: number;
  refreshMinutes?: number | null;
  chart?: "bar" | "line" | null;
  x?: string | null;
  y?: string | null;
  label?: string;
  submitLabel?: string;
  fields?: { name: string; label: string; type: string; required: boolean; options?: string[] }[];
  action?: { kind: string };
  target?: { kind: string };
}

interface Rows {
  columns: string[];
  rows: Cell[][];
  truncated: boolean;
  chart: ChartSpec | null;
  at: string;
}

interface Props {
  blocks: ViewBlock[];
  /** "/api/pages/<id>" for members, "/api/s/<token>" for a link. */
  base: string;
  via: "member" | "link";
  /** Live blocks turned off by an admin: drawn, but nothing runs. */
  off?: boolean;
}

/**
 * A live page's blocks (docs/guides/pages.md "Live pages"): drawn here, run on the server. Tables and charts load
 * when the page opens and again every refreshMinutes while it stays open; buttons and forms start a run and show its
 * result under them. On a link, a block its owner did not open to link visitors says to sign in and runs nothing.
 */
export function LiveBlocksView({ blocks, base, via, off }: Props) {
  return (
    <div className="live-page" data-testid="live-page">
      {off && <p className="note">Live blocks are turned off in this workspace, so nothing on this page runs.</p>}
      {blocks.map((b) =>
        b.type === "text" ? (
          <div key={b.id} className="live-text">
            <AnswerMarkdown text={b.text ?? ""} />
          </div>
        ) : (
          <section key={b.id} className="live-block" data-block={b.id}>
            {b.title && <h3>{b.title}</h3>}
            {off ? (
              <p className="note">Turned off.</p>
            ) : via === "link" && !b.runAsOwner ? (
              <p className="note">Sign in as a member of this workspace to see this.</p>
            ) : b.type === "table" || b.type === "chart" ? (
              <DataBlock b={b} base={base} />
            ) : b.type === "button" ? (
              <ButtonBlock b={b} base={base} />
            ) : (
              <FormBlock b={b} base={base} />
            )}
          </section>
        ),
      )}
    </div>
  );
}

function DataBlock({ b, base }: { b: ViewBlock; base: string }) {
  const [r, setR] = useState<Rows | null>(null);
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    setBusy(true);
    setErr("");
    try {
      setR(await api<Rows>(`${base}/blocks/${b.id}`, { method: "POST", json: {} }));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [base, b.id]);
  useEffect(() => {
    load();
    if (!b.refreshMinutes) return;
    const t = setInterval(load, b.refreshMinutes * 60_000);
    return () => clearInterval(t);
  }, [load, b.refreshMinutes]);
  let chart: ChartSpec | null = null;
  if (r && b.type === "chart") {
    const x = b.x ? r.columns.indexOf(b.x) : -1;
    const y = b.y ? r.columns.indexOf(b.y) : -1;
    chart =
      x >= 0 && y >= 0
        ? { type: b.chart ?? "bar", x, y }
        : r.chart
          ? { ...r.chart, ...(b.chart ? { type: b.chart } : {}) }
          : null;
  }
  return (
    <>
      <p className="note live-meta">
        {r ? `Updated ${new Date(r.at).toLocaleTimeString()}` : busy ? "Loading…" : ""}
        {b.refreshMinutes ? ` · refreshes every ${b.refreshMinutes} minutes` : ""}{" "}
        <button type="button" className="linkb" disabled={busy} onClick={load}>
          Refresh
        </button>
      </p>
      {err && <p className="err">{err}</p>}
      {r &&
        b.type === "chart" &&
        (chart ? (
          <DataChart columns={r.columns} rows={r.rows} chart={chart} />
        ) : (
          <p className="note">This result doesn't make a chart.</p>
        ))}
      {r && b.type === "table" && (
        <div className="live-table">
          <table>
            <thead>
              <tr>
                {r.columns.map((c) => (
                  <th key={c}>{c}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {r.rows.map((row, i) => (
                // biome-ignore lint/suspicious/noArrayIndexKey: rows have no ids
                <tr key={i}>
                  {row.map((c, j) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: columns are positional
                    <td key={j}>{c === null ? "" : String(c)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
          {r.rows.length === 0 && <p className="note">No rows.</p>}
          {r.truncated && <p className="note">Only the first {r.rows.length} rows are shown.</p>}
        </div>
      )}
    </>
  );
}

/** Polls a run a button or form started until it ends, then shows its answer. */
function useRun(base: string) {
  const [state, setState] = useState<{ status: string; result: string | null; note: string | null } | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    return () => {
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  const follow = useCallback(
    (runId: string) => {
      setState({ status: "queued", result: null, note: null });
      const tick = async () => {
        try {
          const s = await api<{ status: string; done: boolean; result: string | null; note: string | null }>(
            `${base}/runs/${runId}`,
          );
          setState(s);
          if (!s.done) timer.current = setTimeout(tick, 2000);
        } catch (e) {
          setState({ status: "failed", result: null, note: (e as Error).message });
        }
      };
      tick();
    },
    [base],
  );
  return { state, follow, reset: () => setState(null) };
}

function RunResult({ state }: { state: ReturnType<typeof useRun>["state"] }) {
  if (!state) return null;
  return (
    <div className="live-result" aria-live="polite">
      {state.result ? (
        <AnswerMarkdown text={state.result} />
      ) : (
        <p className="note">
          {state.note ??
            (state.status === "queued" || state.status === "running" ? "Working…" : `Ended: ${state.status}`)}
        </p>
      )}
    </div>
  );
}

function ButtonBlock({ b, base }: { b: ViewBlock; base: string }) {
  const [err, setErr] = useState("");
  const [busy, setBusy] = useState(false);
  const run = useRun(base);
  return (
    <>
      <button
        type="button"
        className="btn"
        disabled={busy || (run.state !== null && !["done", "failed", "stopped", "expired"].includes(run.state.status))}
        onClick={async () => {
          setErr("");
          setBusy(true);
          try {
            const r = await api<{ runId: string }>(`${base}/blocks/${b.id}`, { method: "POST", json: {} });
            run.follow(r.runId);
          } catch (e) {
            setErr((e as Error).message);
          } finally {
            setBusy(false);
          }
        }}
      >
        {b.label}
      </button>
      {err && <p className="err">{err}</p>}
      <RunResult state={run.state} />
    </>
  );
}

function FormBlock({ b, base }: { b: ViewBlock; base: string }) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const run = useRun(base);
  return (
    <form
      className="live-form"
      onSubmit={async (e) => {
        e.preventDefault();
        setErr("");
        setMsg("");
        setBusy(true);
        try {
          const r = await api<{ kind: string; runId?: string; message?: string }>(`${base}/blocks/${b.id}`, {
            method: "POST",
            json: { values },
          });
          if (r.runId) run.follow(r.runId);
          else setMsg(r.message ?? "Sent.");
          setValues({});
        } catch (x) {
          setErr((x as Error).message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {(b.fields ?? []).map((f) => {
        const id = `lf-${b.id}-${f.name}`;
        const common = {
          id,
          name: f.name,
          required: f.required,
          value: values[f.name] ?? "",
          onChange: (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>) =>
            setValues({ ...values, [f.name]: e.target.value }),
        };
        return (
          <label key={f.name} htmlFor={id}>
            {f.label}
            {f.required ? " *" : ""}
            {f.type === "textarea" ? (
              <textarea rows={3} {...common} />
            ) : f.type === "select" ? (
              <select {...common}>
                <option value="">Choose…</option>
                {(f.options ?? []).map((o) => (
                  <option key={o} value={o}>
                    {o}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={
                  f.type === "number" ? "number" : f.type === "date" ? "date" : f.type === "email" ? "email" : "text"
                }
                step="any"
                {...common}
              />
            )}
          </label>
        );
      })}
      <button type="submit" className="btn" disabled={busy}>
        {busy ? "Sending…" : (b.submitLabel ?? "Send")}
      </button>
      {err && <p className="err">{err}</p>}
      {msg && <p className="note">{msg}</p>}
      <RunResult state={run.state} />
    </form>
  );
}
