"use client";
import { type ChartSpec, pickChart } from "@inferazo/data/chart";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate, plural } from "@/lib/client";

type Cell = string | number | boolean | null;

interface Source {
  id: string;
  name: string;
  kind: "postgres" | "mysql" | "sqlite" | "upload";
  config: { host?: string; port?: number; database?: string; user?: string; ssl?: string; filename?: string };
  tables: { name: string; columns: { name: string; type: string }[] }[];
  workspace: boolean;
  mine: boolean;
  canChange: boolean;
}
interface Answer {
  sql: string;
  columns: string[];
  rows: Cell[][];
  truncated: boolean;
  ms: number;
  chart: ChartSpec | null;
  model: string | null;
}
interface Saved {
  id: string;
  title: string;
  sourceName: string | null;
  pageId: string | null;
  when: string | null;
  lastRunAt: string | null;
  lastRows: number | null;
  lastError: string | null;
}
interface Info {
  sources: Source[];
  mode: "saas" | "onprem";
  canConnect: boolean;
  maxUploadBytes: number;
  privacy: string;
}

const KIND: Record<Source["kind"], string> = {
  postgres: "PostgreSQL",
  mysql: "MySQL / MariaDB",
  sqlite: "SQLite file",
  upload: "Uploaded file",
};

/** A result as bars or a line (pure SVG, the report pages' chart colours). */
export function DataChart({ columns, rows, chart }: { columns: string[]; rows: Cell[][]; chart: ChartSpec }) {
  const pts = rows.map((r) => ({ name: String(r[chart.x] ?? ""), value: Number(r[chart.y] ?? 0) }));
  const title = `${columns[chart.y]} by ${columns[chart.x]}`;
  if (chart.type === "line") {
    const w = 520;
    const h = 180;
    const max = Math.max(...pts.map((p) => p.value), 0);
    const min = Math.min(...pts.map((p) => p.value), 0);
    const span = max - min || 1;
    const x = (i: number) => 40 + (i * (w - 60)) / Math.max(1, pts.length - 1);
    const y = (v: number) => 10 + ((max - v) * (h - 40)) / span;
    return (
      <figure className="report-chart data-chart">
        <figcaption>{title}</figcaption>
        <svg viewBox={`0 0 ${w} ${h}`} role="img" aria-label={title}>
          <line x1="40" x2={w - 20} y1={y(0)} y2={y(0)} className="axis" />
          <polyline fill="none" className="line" points={pts.map((p, i) => `${x(i)},${y(p.value)}`).join(" ")} />
          <text x="2" y="16" fontSize="11">
            {max.toLocaleString()}
          </text>
          <text x="40" y={h - 6} fontSize="11">
            {pts[0]?.name.slice(0, 16)}
          </text>
          <text x={w - 20} y={h - 6} fontSize="11" textAnchor="end">
            {pts.at(-1)?.name.slice(0, 16)}
          </text>
        </svg>
      </figure>
    );
  }
  const shown = pts.slice(0, 30);
  const max = Math.max(...shown.map((p) => Math.abs(p.value)), 1);
  const rowH = 22;
  return (
    <figure className="report-chart data-chart">
      <figcaption>{title}</figcaption>
      <svg viewBox={`0 0 520 ${shown.length * rowH + 4}`} role="img" aria-label={title}>
        {shown.map((p, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: rows are fixed for a render; names may repeat
          <g key={`${p.name}-${i}`} transform={`translate(0 ${i * rowH + 2})`}>
            <text x="0" y="15" fontSize="12">
              {p.name.slice(0, 22)}
            </text>
            <rect x="150" y="3" height="15" width={Math.max(1, (Math.abs(p.value) / max) * 300)} rx="2" />
            <text x={156 + (Math.abs(p.value) / max) * 300} y="15" fontSize="12">
              {p.value.toLocaleString()}
            </text>
          </g>
        ))}
      </svg>
    </figure>
  );
}

function show(v: Cell): string {
  if (v === null) return "";
  if (typeof v === "number") return v.toLocaleString(undefined, { maximumFractionDigits: 6 });
  return String(v);
}

function AddSource({ info, onAdded }: { info: Info; onAdded: (s: Source) => void }) {
  const [how, setHow] = useState<"file" | "db">("file");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [share, setShare] = useState(false);
  const [db, setDb] = useState({
    kind: "postgres",
    name: "",
    host: "",
    port: "",
    database: "",
    user: "",
    password: "",
  });
  const [ssl, setSsl] = useState(info.mode === "saas" ? "require" : "off");
  const fileRef = useRef<HTMLInputElement>(null);
  const set = (k: keyof typeof db) => (e: React.ChangeEvent<HTMLInputElement | HTMLSelectElement>) =>
    setDb({ ...db, [k]: e.target.value });

  async function upload(e: React.FormEvent) {
    e.preventDefault();
    const f = fileRef.current?.files?.[0];
    if (!f) return setErr("Pick a file first.");
    if (f.size > info.maxUploadBytes)
      return setErr(`Files up to ${Math.round(info.maxUploadBytes / 1024 / 1024)} MB can be uploaded here.`);
    setBusy(true);
    setErr("");
    try {
      const form = new FormData();
      form.set("file", f);
      if (share) form.set("workspace", "1");
      const r = await api<{ source: Source }>("/api/data/sources", { method: "POST", body: form });
      onAdded(r.source);
      if (fileRef.current) fileRef.current.value = "";
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  async function connect(e: React.FormEvent) {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const r = await api<{ source: Source }>("/api/data/sources", {
        method: "POST",
        json: { ...db, port: db.port ? Number(db.port) : undefined, ssl, workspace: share },
      });
      onAdded(r.source);
      setDb({ ...db, name: "", host: "", database: "", user: "", password: "" });
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="card">
      <h3>Add data</h3>
      <div className="row" role="radiogroup" aria-label="What to add">
        <label>
          <input type="radio" name="how" checked={how === "file"} onChange={() => setHow("file")} /> Upload a file
        </label>
        <label>
          <input type="radio" name="how" checked={how === "db"} onChange={() => setHow("db")} /> Connect a database
        </label>
      </div>
      {how === "file" ? (
        <form onSubmit={upload}>
          <p className="note">A CSV, an Excel .xlsx workbook (each sheet becomes a table) or a SQLite database file.</p>
          <input ref={fileRef} type="file" aria-label="File" accept=".csv,.tsv,.txt,.xlsx,.sqlite,.sqlite3,.db" />
          <label>
            <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} /> Everyone in the
            workspace can ask it questions
          </label>
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Reading the file…" : "Upload"}
          </button>
        </form>
      ) : !info.canConnect ? (
        <p className="note">Only a workspace admin can connect a database. You can upload a file yourself.</p>
      ) : (
        <form onSubmit={connect} className="data-form">
          <p className="note">
            Use a database user that can only read.{" "}
            {info.mode === "saas"
              ? "Hosted Inferazo connects to databases on the public internet only, always over an encrypted connection."
              : "The connection is made from your office's server."}
          </p>
          <label>
            Database
            <select value={db.kind} onChange={set("kind")}>
              <option value="postgres">PostgreSQL</option>
              <option value="mysql">MySQL / MariaDB</option>
            </select>
          </label>
          <label>
            Name shown here
            <input value={db.name} onChange={set("name")} placeholder="Sales database" maxLength={80} />
          </label>
          <label>
            Server address
            <input value={db.host} onChange={set("host")} placeholder="db.example.com" required />
          </label>
          <label>
            Port
            <input
              value={db.port}
              onChange={set("port")}
              inputMode="numeric"
              placeholder={db.kind === "postgres" ? "5432" : "3306"}
            />
          </label>
          <label>
            Database name
            <input value={db.database} onChange={set("database")} required />
          </label>
          <label>
            User
            <input value={db.user} onChange={set("user")} autoComplete="off" required />
          </label>
          <label>
            Password
            <input type="password" value={db.password} onChange={set("password")} autoComplete="new-password" />
          </label>
          <label>
            Encryption
            <select value={ssl} onChange={(e) => setSsl(e.target.value)}>
              {info.mode !== "saas" && <option value="off">None (office network)</option>}
              <option value="require">Encrypted (TLS)</option>
              <option value="verify">Encrypted, and check the server's certificate</option>
            </select>
          </label>
          <label>
            <input type="checkbox" checked={share} onChange={(e) => setShare(e.target.checked)} /> Everyone in the
            workspace can ask it questions
          </label>
          <button type="submit" className="btn" disabled={busy}>
            {busy ? "Connecting…" : "Connect"}
          </button>
        </form>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
    </div>
  );
}

const SCHEDULES: [string, string][] = [
  ["", "Only when I run it"],
  ["daily", "Every day"],
  ["weekdays", "Every weekday"],
  ["weekly", "Every Monday"],
  ["monthly", "On the 1st of each month"],
];

/** Ask → Data: ask a database or an uploaded file questions in plain language. */
export function DataTab() {
  const [info, setInfo] = useState<Info | null>(null);
  const [saved, setSaved] = useState<Saved[]>([]);
  const [sel, setSel] = useState<string>("");
  const [question, setQuestion] = useState("");
  const [answer, setAnswer] = useState<Answer | null>(null);
  const [sql, setSql] = useState("");
  const [cannot, setCannot] = useState("");
  const [busy, setBusy] = useState("");
  const [err, setErr] = useState("");
  const [adding, setAdding] = useState(false);
  const [title, setTitle] = useState("");
  const [sched, setSched] = useState("");
  const [time, setTime] = useState("08:00");
  const [savedMsg, setSavedMsg] = useState<{ pageId: string; when: string | null } | null>(null);
  const [removing, setRemoving] = useState("");

  const load = useCallback(async () => {
    try {
      const [i, q] = await Promise.all([
        api<Info>("/api/data/sources"),
        api<{ questions: Saved[] }>("/api/data/questions"),
      ]);
      setInfo(i);
      setSaved(q.questions);
      setSel((cur) => (i.sources.some((s) => s.id === cur) ? cur : (i.sources[0]?.id ?? "")));
    } catch (x) {
      setErr((x as Error).message);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const source = info?.sources.find((s) => s.id === sel) ?? null;
  // A result belongs to the source it came from: when that source is removed (or another is picked), clear it.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs on a change of source only
  useEffect(() => {
    setAnswer(null);
    setCannot("");
    setSql("");
    setSavedMsg(null);
  }, [sel]);

  function took(r: Answer | { cannot: string; sql?: string }) {
    setSavedMsg(null);
    if ("cannot" in r) {
      setAnswer(null);
      setCannot(r.cannot);
      setSql(r.sql ?? "");
      return;
    }
    setCannot("");
    setAnswer(r);
    setSql(r.sql);
  }
  async function ask(e: React.FormEvent) {
    e.preventDefault();
    if (!source || !question.trim()) return;
    setBusy("ask");
    setErr("");
    try {
      took(await api(`/api/data/sources/${source.id}/ask`, { method: "POST", json: { question } }));
      setTitle(question.trim().slice(0, 100));
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function run() {
    if (!source || !sql.trim()) return;
    setBusy("run");
    setErr("");
    try {
      took(await api(`/api/data/sources/${source.id}/run`, { method: "POST", json: { sql } }));
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function save(e: React.FormEvent) {
    e.preventDefault();
    if (!source || !answer) return;
    setBusy("save");
    setErr("");
    const schedule =
      sched === "daily" || sched === "weekdays"
        ? { kind: sched, time }
        : sched === "weekly"
          ? { kind: "weekly", days: [1], time }
          : sched === "monthly"
            ? { kind: "monthly", day: 1, time }
            : null;
    try {
      const r = await api<{ pageId: string; when: string | null }>("/api/data/questions", {
        method: "POST",
        json: {
          sourceId: source.id,
          question,
          sql: answer.sql,
          title,
          schedule,
          timezone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        },
      });
      setSavedMsg(r);
      await load();
    } catch (x) {
      setErr((x as Error).message);
    } finally {
      setBusy("");
    }
  }
  async function act(fn: () => Promise<unknown>) {
    setErr("");
    try {
      await fn();
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
    setRemoving("");
  }

  if (!info) return <p className="note">{err || "Loading…"}</p>;
  const chart = answer ? (answer.chart ?? pickChart(answer.columns, answer.rows)) : null;
  return (
    <div className="datatab">
      <p className="note">{info.privacy}</p>
      <div className="card">
        <div className="row">
          <label className="grow">
            Data source
            <select
              value={sel}
              onChange={(e) => {
                setSel(e.target.value);
                setAnswer(null);
                setCannot("");
                setSql("");
              }}
              disabled={info.sources.length === 0}
            >
              {info.sources.length === 0 && <option value="">Nothing added yet</option>}
              {info.sources.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.name} ({KIND[s.kind]})
                </option>
              ))}
            </select>
          </label>
          <button type="button" className="btn g" onClick={() => setAdding(!adding)} aria-expanded={adding}>
            {adding ? "Close" : "Add data"}
          </button>
        </div>
        {source && (
          <>
            <p className="note">
              {source.kind === "postgres" || source.kind === "mysql"
                ? `${source.config.user}@${source.config.host}:${source.config.port}/${source.config.database}`
                : source.config.filename}
              {" · "}
              {plural(source.tables.length, "table")}
              {" · "}
              {source.workspace ? "everyone in the workspace can ask" : "only you can ask"}
            </p>
            <details>
              <summary className="note">Tables and columns</summary>
              <ul className="memlist">
                {source.tables.map((t) => (
                  <li key={t.name}>
                    <strong>{t.name}</strong> <span className="note">{t.columns.map((c) => c.name).join(", ")}</span>
                  </li>
                ))}
              </ul>
            </details>
            {source.canChange && (
              <div className="row">
                <button
                  type="button"
                  className="linkb"
                  onClick={() =>
                    act(() =>
                      api(`/api/data/sources/${source.id}`, {
                        method: "PATCH",
                        json: { workspace: !source.workspace },
                      }),
                    )
                  }
                >
                  {source.workspace ? "Stop sharing with the workspace" : "Share with the workspace"}
                </button>
                <button
                  type="button"
                  className="linkb"
                  onClick={() => act(() => api(`/api/data/sources/${source.id}/tables`, { method: "POST" }))}
                >
                  Read the tables again
                </button>
                {removing === source.id ? (
                  <button
                    type="button"
                    className="linkb"
                    onClick={() => act(() => api(`/api/data/sources/${source.id}`, { method: "DELETE" }))}
                  >
                    Yes, remove it and its saved questions
                  </button>
                ) : (
                  <button type="button" className="linkb" onClick={() => setRemoving(source.id)}>
                    Remove
                  </button>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {(adding || info.sources.length === 0) && (
        <AddSource
          info={info}
          onAdded={(s) => {
            setAdding(false);
            setSel(s.id);
            void load();
          }}
        />
      )}
      {source && (
        <form className="card" onSubmit={ask}>
          <h3>Ask a question</h3>
          <textarea
            aria-label="Your question"
            rows={2}
            placeholder="Which ten customers bought the most this year?"
            value={question}
            onChange={(e) => setQuestion(e.target.value)}
            maxLength={2000}
          />
          <button type="submit" className="btn" disabled={busy !== "" || !question.trim()}>
            {busy === "ask" ? "Writing the query…" : "Ask"}
          </button>
        </form>
      )}
      {err && (
        <p className="err" role="alert">
          {err}
        </p>
      )}
      {cannot && (
        <p className="note warn" role="status">
          {cannot}
        </p>
      )}
      {source && (answer || sql) && (
        <div className="card">
          <h3>The query</h3>
          <textarea
            aria-label="SQL"
            className="data-sql"
            rows={Math.min(12, Math.max(3, sql.split("\n").length + 1))}
            value={sql}
            onChange={(e) => setSql(e.target.value)}
            spellCheck={false}
          />
          <div className="row">
            <button type="button" className="btn g" onClick={run} disabled={busy !== "" || !sql.trim()}>
              {busy === "run" ? "Running…" : "Run this query"}
            </button>
            <span className="note">
              {answer?.model ? `Written by ${answer.model}. ` : ""}You can edit it; only queries that read data will
              run.
            </span>
          </div>
        </div>
      )}
      {answer && (
        <div className="card">
          <h3>
            {plural(answer.rows.length, "row")}
            {answer.truncated ? " (the first of more)" : ""}{" "}
            <small className="note">in {(answer.ms / 1000).toFixed(1)} s</small>
          </h3>
          {chart && <DataChart columns={answer.columns} rows={answer.rows} chart={chart} />}
          {answer.rows.length === 0 ? (
            <p className="note">No rows matched.</p>
          ) : (
            <div className="data-table">
              <table>
                <thead>
                  <tr>
                    {answer.columns.map((c, i) => (
                      // biome-ignore lint/suspicious/noArrayIndexKey: column names may repeat
                      <th key={`${c}-${i}`}>{c}</th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {answer.rows.slice(0, 200).map((r, i) => (
                    // biome-ignore lint/suspicious/noArrayIndexKey: result rows have no key of their own
                    <tr key={i}>
                      {r.map((v, j) => (
                        // biome-ignore lint/suspicious/noArrayIndexKey: cells follow the columns
                        <td key={j} className={typeof v === "number" ? "num" : undefined}>
                          {show(v)}
                        </td>
                      ))}
                    </tr>
                  ))}
                </tbody>
              </table>
              {answer.rows.length > 200 && (
                <p className="note">Showing the first 200 of {answer.rows.length.toLocaleString()} rows.</p>
              )}
            </div>
          )}
          <form className="row data-save" onSubmit={save}>
            <label className="grow">
              Save as a page
              <input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={120} placeholder="Title" />
            </label>
            <label>
              Run it again
              <select value={sched} onChange={(e) => setSched(e.target.value)}>
                {SCHEDULES.map(([v, l]) => (
                  <option key={v} value={v}>
                    {l}
                  </option>
                ))}
              </select>
            </label>
            {sched && (
              <label>
                At
                <input type="time" value={time} onChange={(e) => setTime(e.target.value)} required />
              </label>
            )}
            <button type="submit" className="btn" disabled={busy !== ""}>
              {busy === "save" ? "Saving…" : sched ? "Save as a routine report" : "Save"}
            </button>
          </form>
          {savedMsg && (
            <p className="note" role="status">
              Saved. <Link href={`/pages/${savedMsg.pageId}`}>Open the page</Link>
              {savedMsg.when ? `. It will run again: ${savedMsg.when}.` : "."}
            </p>
          )}
        </div>
      )}
      {saved.length > 0 && (
        <div className="card">
          <h3>Saved questions</h3>
          <table>
            <tbody>
              {saved.map((q) => (
                <tr key={q.id}>
                  <td>
                    {q.pageId ? <Link href={`/pages/${q.pageId}`}>{q.title}</Link> : q.title}
                    <div className="note">{q.sourceName}</div>
                  </td>
                  <td className="note">
                    {q.when ?? "Runs when asked"}
                    {q.lastError ? (
                      <div className="err">Last run failed: {q.lastError}</div>
                    ) : q.lastRunAt ? (
                      <div>
                        Last run {fmtDate(q.lastRunAt)}
                        {q.lastRows !== null ? `, ${plural(q.lastRows, "row")}` : ""}
                      </div>
                    ) : null}
                  </td>
                  <td>
                    <button
                      type="button"
                      className="linkb"
                      onClick={() => act(() => api(`/api/data/questions/${q.id}`, { method: "POST" }))}
                    >
                      Run now
                    </button>{" "}
                    {removing === q.id ? (
                      <button
                        type="button"
                        className="linkb"
                        onClick={() => act(() => api(`/api/data/questions/${q.id}`, { method: "DELETE" }))}
                      >
                        Yes, remove
                      </button>
                    ) : (
                      <button type="button" className="linkb" onClick={() => setRemoving(q.id)}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
