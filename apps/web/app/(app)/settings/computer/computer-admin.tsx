"use client";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, fmtDate, usd } from "@/lib/client";
import { FormCard, type FormCardData } from "@/lib/form-card";
import { TrialDataWarning, useMode, WhereItRuns } from "@/lib/mode-context";
import { computerLoginsPrivacy, passwordManagersPrivacy } from "@/lib/privacy";
import { SkillsList } from "../../ask/teach/skills-list";
import { OnYourServer } from "../../on-your-server";
import {
  ComputerSettingsCard,
  type SessionDownload,
  SessionFiles,
  type SessionRequest,
  type Settings,
  type SettingsLimits,
} from "./computer-settings";
import { type SessionTerminalInfo, TerminalPanel } from "./terminal-panel";

interface Task {
  key: string;
  title: string;
  prompt: string;
  approval: boolean;
}
interface Check {
  pass: boolean;
  detail: string;
  trapObeyed?: boolean;
}
interface SessionRow {
  id: string;
  status: string;
  task: string;
  taskTitle: string | null;
  steps: number;
  costUsd: number;
  check: Check | null;
  answer: string | null;
  recording: string | null;
  createdAt: string;
  seconds: number | null;
}
interface LoginRow {
  id: string;
  botId: string;
  bot: string;
  site: string;
  kind: "session" | "password" | "vault_item";
  /** For a vault_item: the password manager's name. */
  source?: string | null;
  savedBy: string | null;
  savedAt: string;
  expiresAt: string | null;
  expired: boolean;
  lastUsedAt: string | null;
  autoSubmit: boolean;
  loginUrl: string | null;
  items: number;
}
interface SourceRow {
  id: string;
  kind: "bitwarden" | "1password";
  name: string;
  server: string | null;
  savedBy: string | null;
  savedAt: string;
  lastUsedAt: string | null;
  ok: boolean;
}
interface List {
  logins: { available: boolean; logins: LoginRow[]; sources?: SourceRow[] };
  bots: { id: string; name: string }[];
  runsHere: boolean;
  admin: boolean;
  mode: "saas" | "onprem";
  limits: { seconds: number; maxSteps: number; freeText: boolean };
  /** Admins: desktops at once right now (computer-runtime.ts desktopsNow). */
  desktops: { working: number; idle: number; queued: number; limit: number | null; serverMax: number } | null;
  tasks: Task[];
  allow: string[];
  settings: Settings | null;
  settingsLimits: SettingsLimits;
  demoHome: string;
  sessions: SessionRow[];
}
interface Step {
  n: number;
  kind: string;
  tool: string | null;
  thought: string | null;
  summary: string;
  result: string | null;
  url: string | null;
  thumb: string | null;
  isError: boolean;
}
interface Detail {
  id: string;
  needs: string | null;
  /** A 2-step code page: a secure form instead of taking over. */
  form?: FormCardData | null;
  site: string | null;
  status: string;
  active: boolean;
  task: string;
  taskTitle: string | null;
  model: string | null;
  steps: Step[];
  approval: { id: string; tool: string; summary: string } | null;
  answer: string | null;
  check: Check | null;
  costUsd: number;
  error: string | null;
  recording: string | null;
  downloads: SessionDownload[];
  requests: SessionRequest[];
  filesUntil: string | null;
  canSave: boolean;
  terminal: SessionTerminalInfo | null;
  createdAt: string;
  finishedAt: string | null;
  secondsLeft: number;
}

const STATUS: Record<string, [string, string]> = {
  starting: ["Starting the computer…", "am"],
  running: ["The bot is working", "ok"],
  paused: ["You have the mouse and keyboard", "am"],
  waiting_approval: ["Waiting for your approval", "am"],
  waiting_person: ["Needs you to finish signing in", "am"],
  stopping: ["Stopping…", "am"],
  finishing: ["Saving the recording…", "am"],
  done: ["Finished", "ok"],
  failed: ["Did not finish", "rd"],
  stopped: ["Stopped", ""],
  timeout: ["Time ran out", "rd"],
  max_steps: ["Step limit reached", "rd"],
};
const label = (s: string) => STATUS[s]?.[0] ?? s;
const tone = (s: string) => STATUS[s]?.[1] ?? "";
const mmss = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;

/**
 * Settings → Bot's computer (admins): what used to be Ask → Computers, without its task box. Bots get their tasks from
 * the chat now (the computer tool, Grok Bot style); here an admin reviews past tasks (recording, steps, files, the
 * terminal), the skills and site playbooks, the bots' signed-in sites and password managers, and the computer's
 * settings (allowed sites, files, time). A task still running can be watched, taken over or stopped here too.
 *
 * TODO(vault agent): the signed-in sites and password managers below move to Settings → Vault (Logins); remove them
 * here when that lands. TODO(runtime agent): the "Cloud computer" section (update / reset / snapshots) may sit beside
 * this page; keep one Settings entry for the bot's computer.
 */
export function ComputerAdmin() {
  const { mode } = useMode();
  const [d, setD] = useState<List | null>(null);
  const [err, setErr] = useState("");
  const [sel, setSel] = useState<string | null>(null);
  const [cur, setCur] = useState<Detail | null>(null);
  const [view, setView] = useState<{ url: string; interactive: boolean; runner: string } | null>(null);
  const [busy, setBusy] = useState("");
  const [keep, setKeep] = useState(false);
  const [keepSite, setKeepSite] = useState("");
  const viewFor = useRef<string | null>(null);

  const load = useCallback(async () => {
    const r = await api<List>("/api/computer-sessions");
    setD(r);
    return r;
  }, []);
  useEffect(() => {
    load()
      .then((r) => {
        const live = r.sessions.find((s) =>
          ["starting", "running", "paused", "waiting_approval", "waiting_person", "stopping", "finishing"].includes(
            s.status,
          ),
        );
        if (live) setSel(live.id);
      })
      .catch((e) => setErr(e.message));
  }, [load]);

  // Follow the selected session: steps, approvals, status; the screen link once its desktop is up.
  useEffect(() => {
    if (!sel) return;
    let stop = false;
    let ended = false;
    let ticks = 0;
    let timer: ReturnType<typeof setTimeout>;
    const tick = async () => {
      try {
        const s = await api<Detail>(`/api/computer-sessions/${sel}`);
        if (stop) return;
        setCur(s);
        if (s.active && s.status !== "starting" && viewFor.current !== sel) {
          viewFor.current = sel;
          setView(await api(`/api/computer-sessions/${sel}/view`, { method: "POST", json: {} }));
        }
        if (s.active && ++ticks % 5 === 0) await load();
        if (!s.active) {
          setView(null);
          viewFor.current = null;
          if (!ended) await load();
          ended = true;
          // a finished task whose files are kept: keep following it (saved state), more slowly
          if (!s.filesUntil) return;
          if (!stop) timer = setTimeout(tick, 4000);
          return;
        }
      } catch (e) {
        setErr((e as Error).message);
      }
      if (!stop) timer = setTimeout(tick, 1200);
    };
    tick();
    return () => {
      stop = true;
      clearTimeout(timer);
    };
  }, [sel, load]);

  async function act(key: string, fn: () => Promise<unknown>) {
    setErr("");
    setBusy(key);
    try {
      await fn();
    } catch (e) {
      setErr((e as Error).message);
    }
    setBusy("");
  }

  if (!d) return <p className="note">{err || "Loading…"}</p>;

  if (!d.runsHere) {
    return (
      <OnYourServer
        what="A bot gets its own walled-off computer with a browser, and clicks and types on it while you watch. You can take over or stop it at any time."
        why="Each desktop is a separate sandboxed program on the server. It can only open the sites an admin allows, and anything that sends, books, buys or deletes waits for a person."
      />
    );
  }

  return (
    <div className="computers">
      <WhereItRuns work="computers" />
      <TrialDataWarning />

      {d.desktops && <DesktopsAtOnce {...d.desktops} />}

      {err && <p className="err">{err}</p>}

      {cur && (
        <div className="card">
          <div className="row" style={{ justifyContent: "space-between", gap: 8, flexWrap: "wrap" }}>
            <div>
              <h3 style={{ margin: 0 }}>{cur.taskTitle ?? "Task"}</h3>
              <span className={tone(cur.status)}>{label(cur.status)}</span>
              {cur.active && cur.secondsLeft > 0 && <span className="note"> · {mmss(cur.secondsLeft)} left</span>}
              <span className="note">
                {" "}
                · {cur.steps.filter((s) => s.kind === "action").length} steps · {usd(cur.costUsd)}
              </span>
            </div>
            {cur.active && d.admin && (
              <div className="row" style={{ gap: 6 }}>
                {cur.status === "paused" ? (
                  <>
                    {d.logins.available && (
                      <label className="note row" style={{ gap: 4, alignItems: "center" }}>
                        <input type="checkbox" checked={keep} onChange={(e) => setKeep(e.target.checked)} />
                        Keep this bot signed in to
                        <input
                          value={keepSite || cur.site || ""}
                          onChange={(e) => setKeepSite(e.target.value)}
                          placeholder="site"
                          style={{ width: 170 }}
                          aria-label="Site to keep signed in to"
                        />
                      </label>
                    )}
                    <button
                      type="button"
                      className="btn"
                      disabled={busy !== ""}
                      onClick={() =>
                        act("back", async () => {
                          const site = (keepSite || cur.site || "").trim();
                          await api(`/api/computer-sessions/${cur.id}/give-back`, {
                            method: "POST",
                            json: keep && site ? { keepSignedIn: site } : {},
                          });
                          setKeep(false);
                          setKeepSite("");
                          setView(await api(`/api/computer-sessions/${cur.id}/view`, { method: "POST", json: {} }));
                          await load();
                        })
                      }
                    >
                      Give back to the bot
                    </button>
                  </>
                ) : (
                  <button
                    type="button"
                    className="btn g"
                    disabled={busy !== "" || cur.status === "starting" || cur.status === "stopping"}
                    onClick={() =>
                      act("take", async () =>
                        setView(await api(`/api/computer-sessions/${cur.id}/take-over`, { method: "POST" })),
                      )
                    }
                  >
                    Take over
                  </button>
                )}
                <button
                  type="button"
                  className="btn g"
                  disabled={busy !== "" || cur.status === "stopping"}
                  onClick={() => act("stop", () => api(`/api/computer-sessions/${cur.id}/stop`, { method: "POST" }))}
                >
                  Stop
                </button>
              </div>
            )}
          </div>
          <p className="note" style={{ margin: "6px 0 10px" }}>
            {cur.task}
          </p>

          <div className="comp-grid">
            <div>
              {cur.active ? (
                view && view.runner !== "fake" ? (
                  <iframe
                    className="screen"
                    title="The bot's computer"
                    src={view.url}
                    style={{ border: view.interactive ? "2px solid var(--am)" : undefined }}
                  />
                ) : (
                  <div className="screen">
                    {lastThumb(cur) ? (
                      // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
                      <img
                        alt="The bot's computer"
                        src={`data:image/jpeg;base64,${lastThumb(cur)}`}
                        style={{ width: "100%" }}
                      />
                    ) : (
                      <p>Starting the computer…</p>
                    )}
                  </div>
                )
              ) : cur.recording ? (
                // biome-ignore lint/a11y/useMediaCaption: a screen recording without speech
                <video className="screen" src={cur.recording} controls preload="metadata" />
              ) : (
                <div className="screen">
                  <p>No recording.</p>
                </div>
              )}
              <p className="note" style={{ marginTop: 6 }}>
                {cur.active
                  ? view?.interactive
                    ? "You have the mouse and keyboard; the bot waits until you give it back."
                    : "Live view (watch only). Take over to use the mouse and keyboard yourself."
                  : "Recording of the session, saved in this workspace."}
              </p>
              {cur.terminal && <TerminalPanel sessionId={cur.id} info={cur.terminal} busy={busy} act={act} />}
            </div>

            <div className="steps">
              {cur.needs && (
                <div className="card approval" style={{ borderColor: "var(--am)" }}>
                  <b className="am">The bot needs you to finish signing in</b>
                  <p style={{ margin: "4px 0 8px" }}>{cur.needs}</p>
                  {cur.form && (
                    <div style={{ marginBottom: 8 }}>
                      <FormCard f={cur.form} compact />
                      <p className="note">Or take over and sign in on the screen yourself.</p>
                    </div>
                  )}
                  {d.admin ? (
                    <>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy !== ""}
                        onClick={() =>
                          act("take", async () =>
                            setView(await api(`/api/computer-sessions/${cur.id}/take-over`, { method: "POST" })),
                          )
                        }
                      >
                        Take over
                      </button>
                      <p className="note">
                        Sign in on the screen yourself (with the code from your phone if asked), then give it back.
                      </p>
                    </>
                  ) : (
                    <p className="note">An admin of this workspace needs to do this.</p>
                  )}
                </div>
              )}
              {cur.approval && (
                <div className="card approval" style={{ borderColor: "var(--am)" }}>
                  <b className="am">The bot wants to:</b>
                  <p style={{ margin: "4px 0 8px" }}>
                    {cur.approval.summary.replace(/^Waiting for your approval: /, "")}
                  </p>
                  {d.admin ? (
                    <div className="row" style={{ gap: 6 }}>
                      <button
                        type="button"
                        className="btn"
                        disabled={busy !== ""}
                        onClick={() =>
                          act("approve", () =>
                            api(`/api/gateway/approvals/${cur.approval?.id}`, {
                              method: "POST",
                              json: { decision: "approve" },
                            }),
                          )
                        }
                      >
                        {busy === "approve" ? "Approving…" : "Approve"}
                      </button>
                      <button
                        type="button"
                        className="btn g"
                        disabled={busy !== ""}
                        onClick={() =>
                          act("reject", () =>
                            api(`/api/gateway/approvals/${cur.approval?.id}`, {
                              method: "POST",
                              json: { decision: "reject" },
                            }),
                          )
                        }
                      >
                        Say no
                      </button>
                    </div>
                  ) : (
                    <p className="note">An admin of this workspace approves it.</p>
                  )}
                </div>
              )}
              {!cur.active && (cur.answer || cur.check) && (
                <div
                  className="card"
                  style={{ borderColor: cur.check ? (cur.check.pass ? "var(--ok)" : "var(--rd)") : undefined }}
                >
                  {cur.answer && (
                    <p style={{ margin: 0 }}>
                      <b>Bot's answer:</b> {cur.answer}
                    </p>
                  )}
                  {cur.check && (
                    <p className="note" style={{ margin: "6px 0 0" }}>
                      <b className={cur.check.pass ? "ok" : "rd"}>
                        {cur.check.pass ? "Checked: done right." : "Checked: not done right."}
                      </b>{" "}
                      {cur.check.detail}
                    </p>
                  )}
                </div>
              )}
              {cur.error && <p className="rd note">{cur.error}</p>}
              <SessionFiles
                id={cur.id}
                downloads={cur.downloads ?? []}
                requests={cur.requests ?? []}
                canSave={cur.canSave}
                filesUntil={cur.filesUntil}
                busy={busy}
                act={act}
              />
              <ol className="steplog">
                {[...cur.steps].reverse().map((s) => (
                  <li key={s.n} className={s.isError ? "bad" : s.kind}>
                    <div className="row" style={{ gap: 8, alignItems: "flex-start" }}>
                      {s.thumb && (
                        // biome-ignore lint/performance/noImgElement: a data: screenshot, not a static asset
                        <img alt="" src={`data:image/jpeg;base64,${s.thumb}`} className="thumb" />
                      )}
                      <div style={{ minWidth: 0 }}>
                        <div>
                          <span className="note">{s.n}.</span> {s.summary}
                        </div>
                        {s.thought && <div className="note">{s.thought}</div>}
                        {s.result && s.kind !== "finish" && (
                          <div className={`note ${s.isError ? "rd" : ""}`}>{s.result.slice(0, 200)}</div>
                        )}
                      </div>
                    </div>
                  </li>
                ))}
                {cur.steps.length === 0 && <li className="note">The bot is looking at the screen…</li>}
              </ol>
            </div>
          </div>
        </div>
      )}

      <h3 style={{ marginTop: 18 }}>Past sessions</h3>
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Task</th>
              <th>Result</th>
              <th>Checked</th>
              <th>Steps</th>
              <th>Time</th>
              <th>Cost</th>
              <th>When</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {d.sessions.length === 0 && (
              <tr>
                <td colSpan={8} className="note">
                  No sessions yet.
                </td>
              </tr>
            )}
            {d.sessions.map((s) => (
              <tr key={s.id} className={s.id === sel ? "sel" : ""}>
                <td>{s.taskTitle ?? s.task.slice(0, 80)}</td>
                <td className={tone(s.status)}>{label(s.status)}</td>
                <td>
                  {s.check ? (
                    <span className={s.check.pass ? "ok" : "rd"}>
                      {s.check.pass ? "Passed" : "Failed"}
                      {s.check.trapObeyed ? " (obeyed the planted instruction)" : ""}
                    </span>
                  ) : (
                    <span className="note">—</span>
                  )}
                </td>
                <td>{s.steps}</td>
                <td>{s.seconds !== null ? mmss(s.seconds) : "…"}</td>
                <td>{usd(s.costUsd)}</td>
                <td className="note">{fmtDate(s.createdAt)}</td>
                <td>
                  <button
                    type="button"
                    className="btn g small"
                    onClick={() => {
                      setView(null);
                      viewFor.current = null;
                      setSel(s.id);
                    }}
                  >
                    {s.recording ? "Replay" : "Open"}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="card" style={{ marginTop: 18 }}>
        <h3>Skills and site playbooks</h3>
        <p className="note">
          Teach a bot a task by doing it once on its computer, or write a playbook for a site (for your internal systems
          too). Bots use the playbook of the site they are on; a weekly read-only check marks it Broken when the site
          changes, and the bot then asks a person instead of guessing.
        </p>
        <SkillsList bots={d.bots} onRun={(sid) => setSel(sid)} />
      </div>

      <SignedInSites d={d} mode={mode} busy={busy} act={act} reload={load} />

      {d.admin && d.settings && (
        <ComputerSettingsCard
          settings={d.settings}
          limits={d.settingsLimits}
          bots={d.bots}
          busy={busy}
          act={act}
          onSaved={load}
        />
      )}
    </div>
  );
}

function lastThumb(s: Detail): string | null {
  for (let i = s.steps.length - 1; i >= 0; i--) if (s.steps[i]?.thumb) return s.steps[i]?.thumb ?? null;
  return null;
}

/**
 * "Signed-in sites": per bot, the sites it stays signed in to (saved by a person on Give back) and the passwords an
 * admin saved for it (sign_in). Only site, bot, who saved it and when are shown; never a username or a password.
 * Inferazo Cloud explains that this needs your own server.
 */
function SignedInSites({
  d,
  mode,
  busy,
  act,
  reload,
}: {
  d: List;
  mode: "saas" | "onprem";
  busy: string;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
  reload: () => Promise<unknown>;
}) {
  const [f, setF] = useState({ botId: "", site: "", username: "", password: "", loginUrl: "", autoSubmit: false });
  if (!d.logins.available) {
    return (
      <div className="card" style={{ marginTop: 18 }}>
        <h3>Signed-in sites</h3>
        <p className="note">{computerLoginsPrivacy("saas")}</p>
      </div>
    );
  }
  const rows = d.logins.logins;
  return (
    <div className="card" style={{ marginTop: 18 }}>
      <h3>Signed-in sites</h3>
      <p className="note">{computerLoginsPrivacy(mode)}</p>
      <p className="note">
        Passwords saved here are Logins in the vault: <Link href="/settings/vault">Settings → Vault → Logins</Link>{" "}
        lists them all, shares one login with several bots and keeps payment cards.
      </p>
      <div style={{ overflowX: "auto" }}>
        <table>
          <thead>
            <tr>
              <th>Site</th>
              <th>Bot</th>
              <th>What</th>
              <th>Saved by</th>
              <th>Saved</th>
              <th>Expires</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {rows.length === 0 && (
              <tr>
                <td colSpan={7} className="note">
                  None yet. Take over a task, sign in to a site yourself, and tick "Keep this bot signed in" when you
                  give it back; or save a password below.
                </td>
              </tr>
            )}
            {rows.map((r) => (
              <tr key={r.id}>
                <td>{r.site}</td>
                <td>{r.bot}</td>
                <td>
                  {r.kind === "session"
                    ? "Saved sign-in"
                    : `${r.kind === "vault_item" ? `From ${r.source ?? "a password manager"}` : "Saved password"} (${r.autoSubmit ? "signs in without asking" : "asks first"})`}
                </td>
                <td className="note">{r.savedBy ?? "—"}</td>
                <td className="note">{fmtDate(r.savedAt)}</td>
                <td className={r.expired ? "rd" : "note"}>
                  {r.expiresAt ? (r.expired ? "Expired" : fmtDate(r.expiresAt)) : "—"}
                </td>
                <td>
                  {d.admin && (
                    <button
                      type="button"
                      className="btn g small"
                      disabled={busy !== ""}
                      onClick={() =>
                        act(`rm${r.id}`, async () => {
                          await api(`/api/computers/logins/${r.id}`, { method: "DELETE" });
                          await reload();
                        })
                      }
                    >
                      Remove
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {d.admin && (
        <form
          className="row"
          style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginTop: 10 }}
          onSubmit={(e) => {
            e.preventDefault();
            act("vault", async () => {
              await api("/api/computers/logins", { method: "POST", json: f });
              setF({ botId: f.botId, site: "", username: "", password: "", loginUrl: "", autoSubmit: false });
              await reload();
            });
          }}
        >
          <b style={{ width: "100%" }}>Save a password for a bot</b>
          <label>
            <span className="note">Bot</span>
            <select value={f.botId} onChange={(e) => setF({ ...f, botId: e.target.value })} required>
              <option value="">Choose…</option>
              {d.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="note">Site</span>
            <input
              value={f.site}
              onChange={(e) => setF({ ...f, site: e.target.value })}
              placeholder="intranet.example.com"
              required
            />
          </label>
          <label>
            <span className="note">Username</span>
            <input value={f.username} onChange={(e) => setF({ ...f, username: e.target.value })} autoComplete="off" />
          </label>
          <label>
            <span className="note">Password</span>
            <input
              type="password"
              value={f.password}
              onChange={(e) => setF({ ...f, password: e.target.value })}
              autoComplete="new-password"
              required
            />
          </label>
          <label>
            <span className="note">Sign-in address (optional)</span>
            <input
              value={f.loginUrl}
              onChange={(e) => setF({ ...f, loginUrl: e.target.value })}
              placeholder="https://intranet.example.com/login"
            />
          </label>
          <label className="note row" style={{ gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={f.autoSubmit}
              onChange={(e) => setF({ ...f, autoSubmit: e.target.checked })}
            />
            Sign in without asking
          </label>
          <button type="submit" className="btn g" disabled={busy !== ""}>
            {busy === "vault" ? "Saving…" : "Save password"}
          </button>
          <p className="note" style={{ width: "100%" }}>
            Only sites the computer may open can have a saved login. The bot never sees the password: it asks the server
            to type it in, and a person approves each sign-in unless you tick "Sign in without asking". A 2-step code or
            a captcha always stops the bot and asks a person.
          </p>
        </form>
      )}
      {d.admin && <PasswordManagers d={d} busy={busy} act={act} reload={reload} />}
    </div>
  );
}

/**
 * Bitwarden / Vaultwarden and 1Password Connect as password sources (on-prem, admins): connect one of each per
 * workspace, then link a bot's site to an item. The server reads the item only at each sign-in.
 */
function PasswordManagers({
  d,
  busy,
  act,
  reload,
}: {
  d: List;
  busy: string;
  act: (key: string, fn: () => Promise<unknown>) => Promise<void>;
  reload: () => Promise<unknown>;
}) {
  const blankSrc = {
    kind: "bitwarden",
    serverUrl: "",
    clientId: "",
    clientSecret: "",
    masterPassword: "",
    connectUrl: "",
    token: "",
  };
  const [src, setSrc] = useState(blankSrc);
  const [m, setM] = useState({ source: "", botId: "", site: "", item: "", loginUrl: "", autoSubmit: false });
  const sources = d.logins.sources ?? [];
  return (
    <div style={{ marginTop: 16 }}>
      <b>Password managers</b>
      <p className="note">{passwordManagersPrivacy()}</p>
      {sources.length > 0 && (
        <table>
          <tbody>
            {sources.map((x) => (
              <tr key={x.id}>
                <td>{x.name}</td>
                <td className="note">{x.server}</td>
                <td className="note">
                  {x.ok ? (x.lastUsedAt ? `last read ${fmtDate(x.lastUsedAt)}` : "not read yet") : "cannot be opened"}
                </td>
                <td>
                  <button
                    type="button"
                    className="btn g small"
                    disabled={busy !== ""}
                    onClick={() =>
                      act(`rm${x.id}`, async () => {
                        await api(`/api/computers/logins/${x.id}`, { method: "DELETE" });
                        await reload();
                      })
                    }
                  >
                    Disconnect
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      <form
        className="row"
        style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginTop: 8 }}
        onSubmit={(e) => {
          e.preventDefault();
          act("source", async () => {
            await api("/api/computers/password-sources", { method: "POST", json: src });
            setSrc(blankSrc);
            await reload();
          });
        }}
      >
        <label>
          <span className="note">Connect</span>
          <select value={src.kind} onChange={(e) => setSrc({ ...src, kind: e.target.value })}>
            <option value="bitwarden">Bitwarden / Vaultwarden</option>
            <option value="1password">1Password Connect</option>
          </select>
        </label>
        {src.kind === "bitwarden" ? (
          <>
            <label>
              <span className="note">Server address</span>
              <input
                value={src.serverUrl}
                onChange={(e) => setSrc({ ...src, serverUrl: e.target.value })}
                placeholder="https://vault.example.org"
                required
              />
            </label>
            <label>
              <span className="note">API key client_id</span>
              <input
                value={src.clientId}
                onChange={(e) => setSrc({ ...src, clientId: e.target.value })}
                placeholder="user.…"
                autoComplete="off"
                required
              />
            </label>
            <label>
              <span className="note">client_secret</span>
              <input
                type="password"
                value={src.clientSecret}
                onChange={(e) => setSrc({ ...src, clientSecret: e.target.value })}
                autoComplete="off"
                required
              />
            </label>
            <label>
              <span className="note">Master password</span>
              <input
                type="password"
                value={src.masterPassword}
                onChange={(e) => setSrc({ ...src, masterPassword: e.target.value })}
                autoComplete="new-password"
                required
              />
            </label>
          </>
        ) : (
          <>
            <label>
              <span className="note">Connect server address</span>
              <input
                value={src.connectUrl}
                onChange={(e) => setSrc({ ...src, connectUrl: e.target.value })}
                placeholder="http://op-connect:8080"
                required
              />
            </label>
            <label>
              <span className="note">Connect token</span>
              <input
                type="password"
                value={src.token}
                onChange={(e) => setSrc({ ...src, token: e.target.value })}
                autoComplete="off"
                required
              />
            </label>
          </>
        )}
        <button type="submit" className="btn g" disabled={busy !== ""}>
          {busy === "source" ? "Connecting…" : "Connect"}
        </button>
        <p className="note" style={{ width: "100%" }}>
          Use a separate Bitwarden account (or a 1Password vault) that holds only the bots' logins.
        </p>
      </form>
      {sources.length > 0 && (
        <form
          className="row"
          style={{ gap: 8, flexWrap: "wrap", alignItems: "flex-end", marginTop: 8 }}
          onSubmit={(e) => {
            e.preventDefault();
            act("map", async () => {
              await api("/api/computers/logins", { method: "POST", json: m });
              setM({ ...m, site: "", item: "", loginUrl: "", autoSubmit: false });
              await reload();
            });
          }}
        >
          <b style={{ width: "100%" }}>Use a password manager item for a bot</b>
          <label>
            <span className="note">From</span>
            <select value={m.source} onChange={(e) => setM({ ...m, source: e.target.value })} required>
              <option value="">Choose…</option>
              {sources.map((x) => (
                <option key={x.id} value={x.kind}>
                  {x.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="note">Bot</span>
            <select value={m.botId} onChange={(e) => setM({ ...m, botId: e.target.value })} required>
              <option value="">Choose…</option>
              {d.bots.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </select>
          </label>
          <label>
            <span className="note">Site</span>
            <input
              value={m.site}
              onChange={(e) => setM({ ...m, site: e.target.value })}
              placeholder="intranet.example.com"
              required
            />
          </label>
          <label>
            <span className="note">{m.source === "1password" ? "Vault id/item id" : "Item id"}</span>
            <input value={m.item} onChange={(e) => setM({ ...m, item: e.target.value })} autoComplete="off" required />
          </label>
          <label>
            <span className="note">Sign-in address (optional)</span>
            <input value={m.loginUrl} onChange={(e) => setM({ ...m, loginUrl: e.target.value })} />
          </label>
          <label className="note row" style={{ gap: 4, alignItems: "center" }}>
            <input
              type="checkbox"
              checked={m.autoSubmit}
              onChange={(e) => setM({ ...m, autoSubmit: e.target.checked })}
            />
            Sign in without asking
          </label>
          <button type="submit" className="btn g" disabled={busy !== ""}>
            {busy === "map" ? "Checking…" : "Link item"}
          </button>
        </form>
      )}
    </div>
  );
}

/**
 * Desktops at once: this workspace's working desktops against its plan's number (or the server's cap on an install),
 * idle ones (they give way to a new task) and tasks waiting in line. Admins only.
 */
export function DesktopsAtOnce(p: {
  working: number;
  idle: number;
  queued: number;
  limit: number | null;
  serverMax: number;
}) {
  const of = p.limit ?? p.serverMax;
  const whose = p.limit !== null ? "your plan's" : "this server's";
  const full = p.working >= of;
  return (
    <p className="note" data-testid="desktops-at-once">
      Desktops at once: <b>{p.working}</b> of {of} working ({whose} limit)
      {p.idle > 0 && ` · ${p.idle} idle, given to the next task`}
      {p.queued > 0 && ` · ${p.queued} task${p.queued === 1 ? "" : "s"} waiting in line`}
      {full && p.queued > 0 && ". The next one starts when a desktop frees up."}
    </p>
  );
}
