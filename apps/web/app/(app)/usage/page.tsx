"use client";
import { useCallback, useEffect, useState } from "react";
import { api, fmtDate, fmtDay, usd } from "@/lib/client";
import "./usage.css";
import { askConfirm } from "@/lib/in-page-dialog";

interface Agg {
  calls: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  modelSeconds: number;
}
interface Report {
  mode: "saas" | "onprem";
  scope: "workspace" | "own";
  from: string;
  to: string;
  timezone: string;
  totals: Agg & { runs: number; paidCostUsd: number };
  trial: { capUsd: number; spentUsd: number; leftUsd: number; endsAt: string | null } | null;
  byDay: (Agg & { day: string })[];
  byBot: (Agg & { botId: string | null; name: string })[];
  byPerson: (Agg & { userId: string | null; name: string })[];
  byModel: (Agg & { model: string; sourceKind: string; paid: boolean })[];
  bots: { id: string; name: string }[];
  people: { id: string; name: string }[];
}
interface Limit {
  id: string;
  scope: "workspace" | "bot" | "person";
  scopeId: string;
  scopeName: string;
  period: "day" | "month";
  limitUsd: number;
  emailWarning: boolean;
  spentUsd: number;
  status: "ok" | "warning" | "stopped";
  resetsAt: string;
}
interface Limits {
  canEdit: boolean;
  trial: { capUsd: number; spentUsd: number } | null;
  limits: Limit[];
  alerts: { id: string; level: "warning" | "stopped"; text: string; createdAt: string }[];
  bots: { id: string; name: string }[];
  people: { id: string; name: string }[];
}

const RANGES: [string, string, number][] = [
  ["7d", "Last 7 days", 7],
  ["30d", "Last 30 days", 30],
  ["90d", "Last 90 days", 90],
];
const n = (v: number) => Math.round(v).toLocaleString("en-GB");
const tokens = (a: Agg) => a.promptTokens + a.completionTokens;
const secs = (s: number) =>
  s < 90 ? `${s.toFixed(1)} s` : s < 5400 ? `${(s / 60).toFixed(1)} min` : `${(s / 3600).toFixed(1)} h`;
const dayInput = (iso: string) => iso.slice(0, 10);
const PERIOD_WORDS = { day: "per day", month: "per month" };
const SCOPE_WORDS = { workspace: "Whole workspace", bot: "Bot", person: "Person" };

/** Daily bars (cost on Inferazo Cloud, tokens on-prem): one series, labelled, values on hover and in the table. */
function DayChart(p: { days: Report["byDay"]; money: boolean }) {
  const val = (d: Agg) => (p.money ? d.costUsd : tokens(d));
  const max = Math.max(...p.days.map(val), 0);
  if (!p.days.length || max === 0) return <p className="note">Nothing used in this range.</p>;
  const W = 640;
  const H = 160;
  const bw = W / p.days.length;
  return (
    <figure className="us-chart">
      <svg viewBox={`0 0 ${W} ${H + 18}`} role="img" aria-label={p.money ? "Cost per day" : "Tokens per day"}>
        {p.days.map((d, i) => {
          const h = Math.max(1, (val(d) / max) * H);
          return (
            <g key={d.day}>
              <rect x={i * bw + bw * 0.15} y={H - h} width={bw * 0.7} height={h} rx={2}>
                <title>
                  {fmtDay(d.day)}: {p.money ? usd(d.costUsd) : `${n(tokens(d))} tokens`}, {d.calls} calls
                </title>
              </rect>
              {(p.days.length <= 14 || i % Math.ceil(p.days.length / 10) === 0) && (
                <text x={i * bw + bw / 2} y={H + 14} textAnchor="middle">
                  {d.day.slice(5)}
                </text>
              )}
            </g>
          );
        })}
      </svg>
      <figcaption className="note">
        {p.money ? "Cost" : "Tokens"} per day (highest {p.money ? usd(max) : n(max)})
      </figcaption>
    </figure>
  );
}

/** Share of the range per bot (or person): a bar per row, largest first. */
function Split(p: { rows: { key: string; name: string; value: number; label: string }[] }) {
  const total = p.rows.reduce((s, r) => s + r.value, 0);
  if (!total) return <p className="note">Nothing yet.</p>;
  return (
    <ul className="us-split">
      {p.rows.map((r) => (
        <li key={r.key}>
          <span className="name">{r.name}</span>
          <span className="bar" aria-hidden="true">
            <span style={{ width: `${(r.value / total) * 100}%` }} />
          </span>
          <span className="val">
            {r.label} · {Math.round((r.value / total) * 100)}%
          </span>
        </li>
      ))}
    </ul>
  );
}

export default function UsagePage() {
  const [range, setRange] = useState("30d");
  const [from, setFrom] = useState(() => new Date(Date.now() - 30 * 86_400_000).toISOString());
  const [to, setTo] = useState(() => new Date(Date.now() + 60_000).toISOString());
  const [bot, setBot] = useState("");
  const [person, setPerson] = useState("");
  const [r, setR] = useState<Report | null>(null);
  const [lim, setLim] = useState<Limits | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const [form, setForm] = useState({
    scope: "workspace",
    scopeId: "",
    period: "month",
    limitUsd: "",
    emailWarning: true,
  });

  const qs = useCallback(() => {
    const u = new URLSearchParams({ from, to });
    if (bot) u.set("bot", bot);
    if (person) u.set("person", person);
    return u.toString();
  }, [from, to, bot, person]);
  const load = useCallback(async () => {
    try {
      const [a, b] = await Promise.all([api(`/api/usage?${qs()}`), api("/api/usage/limits")]);
      setR(a);
      setLim(b);
      setErr("");
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [qs]);
  useEffect(() => {
    load();
  }, [load]);

  const pick = (k: string, days: number) => {
    setRange(k);
    setFrom(new Date(Date.now() - days * 86_400_000).toISOString());
    setTo(new Date(Date.now() + 60_000).toISOString());
  };
  async function saveLimit() {
    setErr("");
    setMsg("");
    try {
      await api("/api/usage/limits", {
        method: "PUT",
        json: { ...form, scopeId: form.scope === "workspace" ? null : form.scopeId, limitUsd: Number(form.limitUsd) },
      });
      setMsg("Limit saved.");
      setForm({ ...form, limitUsd: "" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }
  async function removeLimit(id: string) {
    if (!(await askConfirm({ message: "Remove this limit?", confirmLabel: "Remove", danger: true }))) return;
    try {
      await api(`/api/usage/limits/${id}`, { method: "DELETE" });
      await load();
    } catch (e) {
      setErr((e as Error).message);
    }
  }

  const money = r?.mode !== "onprem";
  const own = r?.scope === "own";
  return (
    <>
      <h1>Usage</h1>
      <p className="note">
        {own
          ? "Your own use: questions you asked and bot runs you started."
          : "Everything the workspace used: Ask, bots, routines, email, invoices and the rest."}{" "}
        {r?.mode === "onprem"
          ? "Models on this server cost nothing per call, so you see tokens and model (GPU) time; paid outside models show their cost."
          : "Costs are what the model provider charged."}{" "}
        Days are in {r?.timezone ?? "UTC"}.
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
      {lim?.alerts.map((a) => (
        <p key={a.id} className={`note warn us-alert ${a.level}`} role="status">
          {a.text} ({fmtDate(a.createdAt)})
        </p>
      ))}

      {r?.trial && (
        <div className="card us-trial">
          <b>Trial spending cap: {usd(r.trial.capUsd)}</b> (fixed for the trial)
          <meter className="us-meter" min={0} max={r.trial.capUsd} value={r.trial.spentUsd} aria-label="Trial spend" />
          {usd(r.trial.spentUsd)} used, <b>{usd(r.trial.leftUsd)} left</b>
          {r.trial.endsAt && <> · trial ends {fmtDay(r.trial.endsAt)}</>}
        </div>
      )}

      <div className="rt-bar us-bar">
        <fieldset className="rt-seg" aria-label="Range">
          {RANGES.map(([k, label, days]) => (
            <button key={k} type="button" aria-pressed={range === k} onClick={() => pick(k, days)}>
              {label}
            </button>
          ))}
        </fieldset>
        <label>
          From{" "}
          <input
            type="date"
            value={dayInput(from)}
            onChange={(e) => {
              setRange("custom");
              setFrom(new Date(`${e.target.value}T00:00:00`).toISOString());
            }}
          />
        </label>
        <label>
          To{" "}
          <input
            type="date"
            value={dayInput(to)}
            onChange={(e) => {
              setRange("custom");
              setTo(new Date(`${e.target.value}T23:59:59`).toISOString());
            }}
          />
        </label>
        {!own && (
          <>
            <select value={bot} onChange={(e) => setBot(e.target.value)} aria-label="Bot">
              <option value="">All bots</option>
              {r?.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
            <select value={person} onChange={(e) => setPerson(e.target.value)} aria-label="Person">
              <option value="">Everyone</option>
              {r?.people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </>
        )}
        <span className="grow" />
        <a className="btn g" href={`/api/usage/export?${qs()}`} download>
          Export CSV
        </a>
      </div>

      {r && (
        <>
          <div className="us-tiles">
            <div className="card">
              <span className="note">Bot runs</span>
              <b>{n(r.totals.runs)}</b>
            </div>
            <div className="card">
              <span className="note">Model calls</span>
              <b>{n(r.totals.calls)}</b>
            </div>
            <div className="card">
              <span className="note">Tokens</span>
              <b>{n(tokens(r.totals))}</b>
            </div>
            {money ? (
              <div className="card">
                <span className="note">Cost</span>
                <b>{usd(r.totals.costUsd)}</b>
              </div>
            ) : (
              <>
                <div className="card">
                  <span className="note">Model (GPU) time</span>
                  <b>{secs(r.totals.modelSeconds)}</b>
                </div>
                <div className="card">
                  <span className="note">Paid outside models</span>
                  <b>{usd(r.totals.paidCostUsd)}</b>
                </div>
              </>
            )}
          </div>
          <DayChart days={r.byDay} money={money} />
          <div className="us-two">
            <section>
              <h3>By bot</h3>
              <Split
                rows={r.byBot.map((b) => ({
                  key: b.botId ?? "-",
                  name: b.name,
                  value: money ? b.costUsd : tokens(b),
                  label: money ? usd(b.costUsd) : `${n(tokens(b))} tokens`,
                }))}
              />
            </section>
            {!own && (
              <section>
                <h3>By person</h3>
                <Split
                  rows={r.byPerson.map((b) => ({
                    key: b.userId ?? "-",
                    name: b.name,
                    value: money ? b.costUsd : tokens(b),
                    label: money ? usd(b.costUsd) : `${n(tokens(b))} tokens`,
                  }))}
                />
              </section>
            )}
          </div>
          <h3>By model</h3>
          <table>
            <thead>
              <tr>
                <th>Model</th>
                <th>Source</th>
                <th>Calls</th>
                <th>Prompt tokens</th>
                <th>Answer tokens</th>
                <th>Model time</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {r.byModel.map((m) => (
                <tr key={m.sourceKind + m.model}>
                  <td>{m.model}</td>
                  <td>{m.paid ? `${m.sourceKind} (paid)` : `${m.sourceKind} (this server)`}</td>
                  <td>{n(m.calls)}</td>
                  <td>{n(m.promptTokens)}</td>
                  <td>{n(m.completionTokens)}</td>
                  <td>{secs(m.modelSeconds)}</td>
                  <td>{m.paid ? usd(m.costUsd) : "$0 (own server)"}</td>
                </tr>
              ))}
              {!r.byModel.length && (
                <tr>
                  <td colSpan={7} className="note">
                    No model calls in this range.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </>
      )}

      {lim && (
        <section className="us-limits">
          <h2>Spending limits</h2>
          <p className="note">
            Checked before every model call. At 80% admins get a warning here
            {lim.canEdit ? " (and by email if ticked)" : ""}; at 100% bots stop with "paused: budget", routines skip
            with the reason shown, and Ask says the limit is reached until it resets.{" "}
            {money ? "" : "Models on this server cost nothing, so limits only count paid outside models."}
          </p>
          <table>
            <thead>
              <tr>
                <th>For</th>
                <th>Limit</th>
                <th>Used this period</th>
                <th>Resets</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {lim.trial && (
                <tr>
                  <td>Whole workspace (trial)</td>
                  <td>{usd(lim.trial.capUsd)} for the whole trial (fixed)</td>
                  <td>{usd(lim.trial.spentUsd)}</td>
                  <td>—</td>
                  <td />
                </tr>
              )}
              {lim.limits.map((l) => (
                <tr key={l.id} data-limit={l.id}>
                  <td>
                    {SCOPE_WORDS[l.scope]}
                    {l.scope !== "workspace" ? `: ${l.scopeName}` : ""}
                  </td>
                  <td>
                    {usd(l.limitUsd)} {PERIOD_WORDS[l.period]}
                    {l.emailWarning ? " · email at 80%" : ""}
                  </td>
                  <td>
                    {usd(l.spentUsd)}{" "}
                    {l.status !== "ok" && (
                      <span className={`pill ${l.status === "stopped" ? "rd" : "am"}`}>
                        {l.status === "stopped" ? "Reached" : "Over 80%"}
                      </span>
                    )}
                  </td>
                  <td>{fmtDate(l.resetsAt)}</td>
                  <td>
                    {lim.canEdit && (
                      <button type="button" className="btn g sm" onClick={() => removeLimit(l.id)}>
                        Remove
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {!lim.trial && !lim.limits.length && (
                <tr>
                  <td colSpan={5} className="note">
                    No limits set.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
          {lim.canEdit && (
            <div className="card">
              <h3>Set a limit</h3>
              <div className="row">
                <select
                  value={form.scope}
                  aria-label="Limit for"
                  onChange={(e) => setForm({ ...form, scope: e.target.value, scopeId: "" })}
                >
                  {!lim.trial && <option value="workspace">Whole workspace</option>}
                  <option value="bot">A bot</option>
                  <option value="person">A person</option>
                </select>
                {form.scope === "bot" && (
                  <select
                    value={form.scopeId}
                    aria-label="Bot"
                    onChange={(e) => setForm({ ...form, scopeId: e.target.value })}
                  >
                    <option value="">Pick a bot</option>
                    {lim.bots.map((b) => (
                      <option key={b.id} value={b.id}>
                        {b.name}
                      </option>
                    ))}
                  </select>
                )}
                {form.scope === "person" && (
                  <select
                    value={form.scopeId}
                    aria-label="Person"
                    onChange={(e) => setForm({ ...form, scopeId: e.target.value })}
                  >
                    <option value="">Pick a person</option>
                    {lim.people.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                )}
                <label>
                  $
                  <input
                    type="number"
                    min="0.01"
                    step="0.01"
                    value={form.limitUsd}
                    aria-label="Limit in dollars"
                    style={{ width: 90 }}
                    onChange={(e) => setForm({ ...form, limitUsd: e.target.value })}
                  />
                </label>
                <select
                  value={form.period}
                  aria-label="Period"
                  onChange={(e) => setForm({ ...form, period: e.target.value })}
                >
                  <option value="month">per month</option>
                  <option value="day">per day</option>
                </select>
                <label>
                  <input
                    type="checkbox"
                    checked={form.emailWarning}
                    onChange={(e) => setForm({ ...form, emailWarning: e.target.checked })}
                  />{" "}
                  Email admins at 80%
                </label>
                <button
                  type="button"
                  className="btn"
                  disabled={!form.limitUsd || (form.scope !== "workspace" && !form.scopeId)}
                  onClick={saveLimit}
                >
                  Save limit
                </button>
              </div>
            </div>
          )}
        </section>
      )}
    </>
  );
}
