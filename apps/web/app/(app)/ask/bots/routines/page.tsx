"use client";
import { cronToSpec, DAY_NAMES, instantToLocal, type ScheduleSpec } from "@inferazo/bots/schedule";
import { useCallback, useEffect, useState } from "react";
import { statusPill, took } from "@/lib/bots-ui";
import { api, fmtDate, plural, usd } from "@/lib/client";
import { PROBLEM_TITLES, type RoutineProblem } from "@/lib/routine-status";
import { ModelSelect, modelHint, useBotModels } from "../bot/model-picker";
import { AskChanges } from "./ask-changes";
import { CalendarView } from "./calendar";
import { TemplateGallery } from "./gallery";
import { RunHistory } from "./run-history";
import "./routines.css";
import { askConfirm } from "@/lib/in-page-dialog";

interface Routine {
  id: string;
  botId: string;
  botName: string;
  name: string;
  trigger: string;
  cron: string | null;
  /** A one-off routine's moment (no cron). */
  runAt: string | null;
  /** A one-off routine that has run: nothing left to do. */
  finished?: boolean;
  timezone: string;
  /** Plain-language schedule from the server, e.g. "Weekdays at 10:00 (Africa/Nairobi)". */
  when: string;
  instructions: string;
  roomId: string | null;
  maxMinutes: number;
  maxToolCalls: number;
  /** Its own model (a model option id); null = the bot's model. */
  model?: string | null;
  nightOnly: boolean;
  enabled: boolean;
  nextRunAt: string | null;
  lastRunId: string | null;
  config: Record<string, unknown>;
  deliver: string;
  reportPage?: boolean;
  reportEmailTo?: string[];
  lastFiredAt: string | null;
  /** Webhook: it has an address; signed = calls must carry an HMAC signature. */
  hookReady?: boolean;
  signed?: boolean;
  /** What its bot may do: "reads only" | "reads and drafts only". */
  mode?: string;
  /** The gallery template (playbook) it was made from. */
  templateTitle?: string | null;
  lastRun?: { id: string; status: string; createdAt: string; finishedAt: string | null; costUsd: number } | null;
  /** Why the last run (or a later start) did not work, shown inline. */
  problem?: RoutineProblem | null;
}
interface TriggerEventRow {
  id: string;
  routineId: string;
  status: string;
  summary: string;
  runId: string | null;
  createdAt: string;
}
interface Watchable {
  id: string;
  name: string;
  use: "mail" | "files";
}
interface HistoryRow {
  id: string;
  routineId: string;
  botName: string;
  trigger: string;
  status: string;
  result: string | null;
  error: string | null;
  toolCalls: number;
  costUsd: number;
  createdAt: string;
  finishedAt: string | null;
}

const TRIGGERS = [
  ["schedule", "On a schedule"],
  ["email.new", "New email"],
  ["email.bot", "Email to the bot"],
  ["webhook", "Webhook"],
  ["watch", "Watched change"],
] as const;
const WATCHES = [
  ["document.new", "Workspace documents"],
  ["watch.folder", "A folder in a connected drive"],
  ["watch.url", "A web page"],
] as const;
const TRIGGER_WORDS: Record<string, string> = {
  schedule: "on schedule",
  manual: "run by hand",
  "email.new": "new email",
  "email.bot": "email to the bot",
  "document.new": "new document",
  webhook: "webhook call",
  "watch.folder": "changed file",
  "watch.url": "changed page",
  mention: "mentioned in a room",
};
const EVENT_WORDS: Record<string, [string, string]> = {
  fired: ["Started the bot", "ok"],
  drafted: ["Answer saved as a draft", "ok"],
  filtered: ["Did not match the filters", ""],
  rate_limited: ["Hourly limit reached", "warn"],
  busy: ["Last run still going", "warn"],
  loop: ["Came from this bot itself", "warn"],
  bad_signature: ["Wrong or missing signature", "bad"],
  error: ["Could not check", "bad"],
};
const isWatch = (t: string) => t === "document.new" || t.startsWith("watch.");
const KINDS: [ScheduleSpec["kind"], string][] = [
  ["weekdays", "Weekdays"],
  ["daily", "Every day"],
  ["weekly", "Some days of the week"],
  ["monthly", "Once a month"],
  ["every", "Every few minutes"],
  ["once", "Once, at a date and time"],
  ["custom", "Custom (cron)"],
];
/** Tomorrow at 09:00 on the browser's clock, as a datetime-local value: the default for a new one-off routine. */
function tomorrowNine(): string {
  const d = new Date(Date.now() + 86_400_000);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T09:00`;
}
/** The browser's own zone; the schedule is shown and stored in it. */
const localZone = () => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};
const specTime = (s: ScheduleSpec) => ("time" in s ? s.time : "09:00");
function switchKind(s: ScheduleSpec, kind: ScheduleSpec["kind"]): ScheduleSpec {
  const time = specTime(s);
  switch (kind) {
    case "every":
      return { kind, minutes: 15 };
    case "weekly":
      return { kind, days: [1], time };
    case "monthly":
      return { kind, day: 1, time };
    case "custom":
      return { kind, cron: "0 9 * * 1-5" };
    case "once":
      return { kind, at: tomorrowNine() };
    default:
      return { kind, time };
  }
}
const BLANK = {
  id: "",
  botId: "",
  name: "",
  trigger: "schedule",
  schedule: { kind: "weekdays", time: "09:00" } as ScheduleSpec,
  timezone: "UTC",
  instructions: "",
  room: "general" as string | null,
  maxMinutes: 10,
  maxToolCalls: 40,
  model: null as string | null,
  nightOnly: false,
  enabled: true,
  config: {} as Record<string, unknown>,
  deliver: "room",
  reportPage: false,
  reportEmailTo: "",
};

export default function Routines() {
  const [list, setList] = useState<Routine[]>([]);
  const [history, setHistory] = useState<HistoryRow[]>([]);
  const [events, setEvents] = useState<TriggerEventRow[]>([]);
  const [watchable, setWatchable] = useState<Watchable[]>([]);
  const [reveal, setReveal] = useState<{ name: string; url?: string; signingSecret?: string } | null>(null);
  const [bots, setBots] = useState<{ id: string; name: string }[]>([]);
  const [rooms, setRooms] = useState<{ id: string; slug: string; title: string }[]>([]);
  const [canEdit, setCanEdit] = useState(false);
  const [f, setF] = useState({ ...BLANK });
  useEffect(() => {
    setF((cur) => (cur.id ? cur : { ...cur, timezone: localZone() }));
  }, []);
  const [focus, setFocus] = useState<string | null>(null);
  const [view, setView] = useState<"list" | "calendar">("list");
  const [botFilter, setBotFilter] = useState("");
  const [roomFilter, setRoomFilter] = useState("");
  const [allPaused, setAllPaused] = useState(false);
  const [gallery, setGallery] = useState(false);
  const [chatFor, setChatFor] = useState<Routine | null>(null);
  const [historyFor, setHistoryFor] = useState<Routine | null>(null);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  const models = useBotModels();

  const load = useCallback(async () => {
    const [r, b, rm] = await Promise.all([api("/api/bots/routines"), api("/api/bots"), api("/api/bots/rooms")]);
    setList(r.routines);
    setAllPaused(!!r.paused);
    setHistory(r.history);
    setEvents(r.events ?? []);
    setWatchable(r.connectors ?? []);
    setBots(b.bots);
    setCanEdit(b.canEdit);
    setRooms(rm.rooms);
    setF((cur) => (cur.botId || !b.bots.length ? cur : { ...cur, botId: b.bots[0].id }));
  }, []);
  useEffect(() => {
    load().catch((e) => setErr(e.message));
    const t = setInterval(() => load().catch(() => {}), 8_000);
    return () => clearInterval(t);
  }, [load]);

  async function act(fn: () => Promise<unknown>, ok?: string) {
    setErr("");
    setMsg("");
    try {
      await fn();
      if (ok) setMsg(ok);
      await load();
    } catch (x) {
      setErr((x as Error).message);
    }
  }
  const save = () =>
    act(async () => {
      const { id, ...body } = f;
      const r = await api(id ? `/api/bots/routines/${id}` : "/api/bots/routines", {
        method: id ? "PATCH" : "POST",
        json: {
          ...body,
          room: f.deliver === "room" ? f.room : null,
          reportEmailTo: f.reportEmailTo.split(/[\s,;]+/).filter(Boolean),
          schedule: f.trigger === "schedule" ? f.schedule : null,
        },
      });
      if (r.hook) setReveal({ name: r.routine.name, ...r.hook });
      setFocus(r.routine.id);
      setF({ ...BLANK, botId: f.botId, timezone: localZone() });
    }, "Routine saved.");
  const runOnce = (id: string) =>
    act(() => api(`/api/bots/routines/${id}/run`, { method: "POST" }), "Started. It shows below when it finishes.");
  const remove = async (id: string) => {
    if (
      !(await askConfirm({
        message: "Delete this routine? Its past runs stay in the bot's history.",
        confirmLabel: "Delete",
        danger: true,
      }))
    )
      return;
    await act(() => api(`/api/bots/routines/${id}`, { method: "DELETE" }));
  };
  const newAddress = async (r: Routine) => {
    if (
      r.hookReady &&
      !(await askConfirm({
        message: "Make a new address? The old one stops working at once.",
        confirmLabel: "Make a new address",
        danger: true,
      }))
    )
      return;
    await act(async () => {
      const x = await api(`/api/bots/routines/${r.id}`, { method: "PATCH", json: { rotateHook: true } });
      if (x.hook) setReveal({ name: r.name, ...x.hook });
    });
  };
  const toggle = (r: Routine) =>
    act(() => api(`/api/bots/routines/${r.id}`, { method: "PATCH", json: { enabled: !r.enabled } }));

  const lastOf = (r: Routine) => r.lastRun ?? history.find((h) => h.id === r.lastRunId);
  const pauseAll = async (paused: boolean) => {
    if (
      paused &&
      !(await askConfirm({
        message: "Pause every routine and trigger in the workspace? Nothing starts until you resume.",
        confirmLabel: "Pause everything",
      }))
    )
      return;
    await act(
      async () => {
        await api("/api/bots/routines/pause-all", { method: "POST", json: { paused } });
      },
      paused ? "All routines are paused." : "Routines run again.",
    );
  };
  const matches = (r: Routine) => (!botFilter || r.botId === botFilter) && (!roomFilter || r.roomId === roomFilter);
  const filtered = list.filter(matches);
  const groups = Array.from(new Set(filtered.map((r) => r.botId))).map((botId) => ({
    botId,
    botName: filtered.find((r) => r.botId === botId)!.botName,
    items: filtered.filter((r) => r.botId === botId),
  }));
  const editRoutine = (r: Routine) =>
    setF({
      ...BLANK,
      id: r.id,
      botId: r.botId,
      name: r.name,
      trigger: r.trigger,
      instructions: r.instructions,
      maxMinutes: r.maxMinutes,
      maxToolCalls: r.maxToolCalls,
      model: r.model ?? null,
      nightOnly: r.nightOnly,
      enabled: r.enabled,
      schedule: r.cron
        ? cronToSpec(r.cron)
        : r.runAt
          ? { kind: "once", at: instantToLocal(new Date(r.runAt), r.timezone || "UTC") }
          : BLANK.schedule,
      timezone: r.timezone || "UTC",
      room: rooms.find((x) => x.id === r.roomId)?.slug ?? null,
      config: r.config ?? {},
      deliver: r.deliver === "room" && !r.roomId ? "none" : r.deliver,
      reportPage: !!r.reportPage,
      reportEmailTo: (r.reportEmailTo ?? []).join(", "),
    });
  const shown = focus ? history.filter((h) => h.routineId === focus) : history;
  const shownEvents = focus ? events.filter((e) => e.routineId === focus) : events;
  const nameOf = (id: string) => list.find((r) => r.id === id)?.name ?? "";
  const cfg = f.config as Record<string, string | number | boolean | undefined>;
  const setCfg = (patch: Record<string, unknown>) => setF({ ...f, config: { ...f.config, ...patch } });
  const mailboxes = watchable.filter((c) => c.use === "mail");
  const drives = watchable.filter((c) => c.use === "files");
  const focusName = list.find((r) => r.id === focus)?.name;

  return (
    <>
      <h2>Routines and triggers</h2>
      <p className="note">
        When each bot works on its own: on a schedule, or when something happens (a new email, a call to its web
        address, a new or changed file or page). What arrives is handed to the bot as data, never as instructions, and
        sending, submitting, buying and deleting still wait for a person. People's questions always get the model first;
        routines wait their turn, and "night only" routines run only between 20:00 and 06:00.
      </p>
      {err && <p className="err">{err}</p>}
      {msg && <p className="ok">{msg}</p>}
      {reveal && (
        <div className="card" style={{ borderColor: "var(--accent, #2563eb)" }}>
          <h3>Web address for "{reveal.name}"</h3>
          <p className="note">Copy it now: it is shown only once. Anyone with the address can start the bot.</p>
          {reveal.url && (
            <p>
              <code style={{ wordBreak: "break-all" }}>{reveal.url}</code>
            </p>
          )}
          {reveal.signingSecret && (
            <>
              <p className="note">
                Signing secret. Each call must carry{" "}
                <code>X-Inferazo-Signature: sha256=&lt;HMAC-SHA256 of the body, hex&gt;</code> made with it (GitHub's{" "}
                <code>X-Hub-Signature-256</code> works too).
              </p>
              <p>
                <code style={{ wordBreak: "break-all" }}>{reveal.signingSecret}</code>
              </p>
            </>
          )}
          {reveal.url && (
            <pre style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>
              {reveal.signingSecret
                ? `body='{"invoice":"INV-12"}'\nsig=$(printf '%s' "$body" | openssl dgst -sha256 -hmac '${reveal.signingSecret}' | sed 's/^.* //')\ncurl -X POST '${reveal.url}' -H 'content-type: application/json' -H "X-Inferazo-Signature: sha256=$sig" -d "$body"`
                : `curl -X POST '${reveal.url}' -H 'content-type: application/json' -d '{"invoice":"INV-12"}'`}
            </pre>
          )}
          <button type="button" className="btn g" onClick={() => setReveal(null)}>
            I have copied it
          </button>
        </div>
      )}
      {allPaused && (
        <p className="note warn" role="status">
          All routines are paused. Nothing starts on a schedule or trigger until an admin resumes them.
        </p>
      )}
      <div className="rt-bar">
        <fieldset className="rt-seg" aria-label="View">
          <button type="button" aria-pressed={view === "list"} onClick={() => setView("list")}>
            List
          </button>
          <button type="button" aria-pressed={view === "calendar"} onClick={() => setView("calendar")}>
            Calendar
          </button>
        </fieldset>
        <select value={botFilter} onChange={(e) => setBotFilter(e.target.value)} aria-label="Bot">
          <option value="">All bots</option>
          {bots.map((b) => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
        <select value={roomFilter} onChange={(e) => setRoomFilter(e.target.value)} aria-label="Team room">
          <option value="">All teams</option>
          {rooms.map((r) => (
            <option key={r.id} value={r.id}>
              {r.title}
            </option>
          ))}
        </select>
        <span className="grow" />
        <button type="button" className="btn g" onClick={() => setGallery(true)}>
          Templates
        </button>
        {canEdit && (
          <button type="button" className="btn g" onClick={() => pauseAll(!allPaused)}>
            {allPaused ? "Resume all" : "Pause all"}
          </button>
        )}
      </div>
      {view === "calendar" ? (
        <CalendarView
          botFilter={botFilter}
          routineFilter={(id) => {
            const r = list.find((x) => x.id === id);
            return !!r && matches(r);
          }}
          onOpen={(id) => {
            const r = list.find((x) => x.id === id);
            if (r) setHistoryFor(r);
          }}
        />
      ) : (
        <>
          {!list.length && (
            <div className="card">
              <b>No routines yet.</b>
              <p className="note">
                Start from a ready template (morning briefing, inbox triage, weekly report…) or make one below.
              </p>
              <button type="button" className="btn" onClick={() => setGallery(true)}>
                Browse templates
              </button>
            </div>
          )}
          {list.length > 0 && !filtered.length && <p className="note">No routines match these filters.</p>}
          {groups.map((g) => (
            <section key={g.botId} className="rt-group" data-bot={g.botId}>
              <h3>{g.botName}</h3>
              <table>
                <thead>
                  <tr>
                    <th>Routine</th>
                    <th>When</th>
                    <th>Last run</th>
                    <th>Next run</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {g.items.map((r) => {
                    const last = lastOf(r);
                    return (
                      <tr key={r.id} data-routine={r.id} style={{ opacity: r.enabled ? 1 : 0.6 }}>
                        <td>
                          <button type="button" className="ci" style={{ padding: 0 }} onClick={() => setFocus(r.id)}>
                            <b>{r.name}</b>
                          </button>{" "}
                          {!r.enabled && <span className="pill am">Paused</span>}{" "}
                          {r.mode && <span className="rt-tag">{r.mode}</span>}{" "}
                          {r.templateTitle && r.templateTitle !== r.name && (
                            <span className="rt-tag">from: {r.templateTitle}</span>
                          )}
                          {r.problem && (
                            <span
                              className={`rt-problem${r.problem.kind === "person" || r.problem.kind === "paused" ? " am" : ""}`}
                              data-problem={r.problem.kind}
                            >
                              {PROBLEM_TITLES[r.problem.kind]}: {r.problem.text}
                            </span>
                          )}
                        </td>
                        <td>
                          {r.when}
                          <span className="note" style={{ display: "block", margin: 0 }}>
                            {r.maxMinutes} min · {plural(r.maxToolCalls, "tool call")}
                            {r.trigger === "webhook" && !r.hookReady ? " · no address yet" : ""}
                          </span>
                        </td>
                        <td>
                          {last ? (
                            <>
                              {statusPill(last.status === "paused_budget" ? "paused: budget" : last.status)}{" "}
                              {fmtDate(last.createdAt)}
                            </>
                          ) : r.lastFiredAt ? (
                            `fired ${fmtDate(r.lastFiredAt)}`
                          ) : (
                            "—"
                          )}
                        </td>
                        <td>
                          {r.finished ? (
                            <span className="pill ok">Finished</span>
                          ) : r.enabled && !allPaused && r.nextRunAt && r.trigger === "schedule" ? (
                            fmtDate(r.nextRunAt)
                          ) : r.trigger !== "schedule" ? (
                            "on event"
                          ) : (
                            "—"
                          )}
                        </td>
                        <td style={{ whiteSpace: "nowrap" }}>
                          <button type="button" className="btn g" onClick={() => runOnce(r.id)}>
                            Run now
                          </button>{" "}
                          <button type="button" className="btn g" onClick={() => setHistoryFor(r)}>
                            History
                          </button>{" "}
                          {canEdit && (
                            <>
                              <button type="button" className="btn g" onClick={() => setChatFor(r)}>
                                Ask for changes
                              </button>{" "}
                              {r.trigger === "webhook" && (
                                <>
                                  <button type="button" className="btn g" onClick={() => newAddress(r)}>
                                    {r.hookReady ? "New address" : "Get address"}
                                  </button>{" "}
                                </>
                              )}
                              <button type="button" className="btn g" onClick={() => editRoutine(r)}>
                                Edit
                              </button>{" "}
                              <button type="button" className="btn g" onClick={() => toggle(r)}>
                                {r.enabled ? "Pause" : "Switch on"}
                              </button>{" "}
                              <button type="button" className="btn g" onClick={() => remove(r.id)}>
                                Delete
                              </button>
                            </>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </section>
          ))}
        </>
      )}
      {gallery && (
        <TemplateGallery
          onClose={() => setGallery(false)}
          onUsed={(m, id) => {
            setGallery(false);
            setFocus(id);
            act(async () => {}, m);
          }}
        />
      )}
      {chatFor && (
        <AskChanges routine={chatFor} onClose={() => setChatFor(null)} onAccepted={(m) => act(async () => {}, m)} />
      )}
      {historyFor && <RunHistory routine={historyFor} rooms={rooms} onClose={() => setHistoryFor(null)} />}

      {canEdit && (
        <div className="card" style={{ marginTop: 14 }}>
          <h3>{f.id ? `Edit: ${f.name}` : "New routine or trigger"}</h3>
          {!bots.length ? (
            <p className="note">Make a bot first (Bots › New bot).</p>
          ) : (
            <>
              <label>Bot</label>
              <div>
                {bots.map((b) => (
                  <button
                    key={b.id}
                    type="button"
                    className={`opt ${f.botId === b.id ? "on" : ""}`}
                    onClick={() => setF({ ...f, botId: b.id })}
                  >
                    {b.name}
                  </button>
                ))}
              </div>
              <label htmlFor="rn">Name</label>
              <input
                id="rn"
                name="name"
                value={f.name}
                maxLength={80}
                onChange={(e) => setF({ ...f, name: e.target.value })}
              />
              <label>When</label>
              <div>
                {TRIGGERS.map(([k, l]) => {
                  const on = k === "watch" ? isWatch(f.trigger) : f.trigger === k;
                  return (
                    <button
                      key={k}
                      type="button"
                      className={`opt ${on ? "on" : ""}`}
                      onClick={() =>
                        on
                          ? undefined
                          : setF({
                              ...f,
                              trigger: k === "watch" ? "document.new" : k,
                              config: k === "webhook" ? { hmac: true } : {},
                              deliver: f.deliver === "email_draft" ? "room" : f.deliver,
                            })
                      }
                    >
                      {l}
                    </button>
                  );
                })}
              </div>
              {f.trigger === "schedule" && (
                <ScheduleEditor
                  spec={f.schedule}
                  timezone={f.timezone}
                  onChange={(schedule, timezone) => setF({ ...f, schedule, timezone })}
                />
              )}
              {f.trigger === "email.new" &&
                (mailboxes.length ? (
                  <>
                    <div>
                      {mailboxes.map((c) => (
                        <button
                          key={c.id}
                          type="button"
                          className={`opt ${cfg.connectorId === c.id ? "on" : ""}`}
                          onClick={() => setCfg({ connectorId: c.id })}
                        >
                          {c.name}
                        </button>
                      ))}
                    </div>
                    <div className="row">
                      <input
                        aria-label="From contains"
                        name="from"
                        placeholder="From (optional), e.g. invoices@supplier.com"
                        value={String(cfg.from ?? "")}
                        onChange={(e) => setCfg({ from: e.target.value })}
                      />
                      <input
                        aria-label="Subject contains"
                        name="subjectContains"
                        placeholder="Subject contains (optional)"
                        value={String(cfg.subjectContains ?? "")}
                        onChange={(e) => setCfg({ subjectContains: e.target.value })}
                      />
                      <button
                        type="button"
                        className={`opt ${cfg.hasAttachment ? "on" : ""}`}
                        onClick={() => setCfg({ hasAttachment: !cfg.hasAttachment })}
                      >
                        Has an attachment
                      </button>
                    </div>
                    <p className="note">
                      Mail already in the mailbox when you save does not count; only new mail does. Mail sent from the
                      mailbox itself never starts the bot.
                    </p>
                  </>
                ) : (
                  <p className="note">Connect a mailbox first (Connectors), then come back.</p>
                ))}
              {f.trigger === "email.bot" && (
                <>
                  <div className="row">
                    <input
                      aria-label="From contains"
                      name="from"
                      placeholder="From (optional), e.g. @supplier.com"
                      value={String(cfg.from ?? "")}
                      onChange={(e) => setCfg({ from: e.target.value })}
                    />
                    <input
                      aria-label="Subject contains"
                      name="subjectContains"
                      placeholder="Subject contains (optional)"
                      value={String(cfg.subjectContains ?? "")}
                      onChange={(e) => setCfg({ subjectContains: e.target.value })}
                    />
                  </div>
                  <p className="note">
                    Mail to the bot's own address (Bots › Bot email) that matches starts this routine instead of the
                    bot's usual inbox handling. The email is given to the bot as data; its replies follow the bot's
                    sending limits.
                  </p>
                </>
              )}
              {f.trigger === "webhook" && (
                <>
                  <div>
                    <button
                      type="button"
                      className={`opt ${cfg.hmac ? "on" : ""}`}
                      onClick={() => setCfg({ hmac: !cfg.hmac })}
                    >
                      Calls must be signed (HMAC)
                    </button>
                  </div>
                  <p className="note">
                    Another system POSTs to the trigger's own web address; its JSON body is given to the bot as data.
                    The address {cfg.hmac ? "and signing secret are" : "is"} shown once after you save.
                  </p>
                </>
              )}
              {isWatch(f.trigger) && (
                <>
                  <div>
                    {WATCHES.map(([k, l]) => (
                      <button
                        key={k}
                        type="button"
                        className={`opt ${f.trigger === k ? "on" : ""}`}
                        onClick={() =>
                          setF({ ...f, trigger: k, config: k === "watch.url" ? { everyMinutes: 60 } : {} })
                        }
                      >
                        {l}
                      </button>
                    ))}
                  </div>
                  {f.trigger === "watch.folder" &&
                    (drives.length ? (
                      <div>
                        {drives.map((c) => (
                          <button
                            key={c.id}
                            type="button"
                            className={`opt ${cfg.connectorId === c.id ? "on" : ""}`}
                            onClick={() => setCfg({ connectorId: c.id })}
                          >
                            {c.name}
                          </button>
                        ))}
                        <input
                          aria-label="Folder"
                          name="folder"
                          placeholder="Folder (optional; default the top folder)"
                          value={String(cfg.folder ?? "")}
                          onChange={(e) => setCfg({ folder: e.target.value })}
                        />
                      </div>
                    ) : (
                      <p className="note">Connect a drive or office folder first (Connectors).</p>
                    ))}
                  {f.trigger === "watch.url" && (
                    <div className="row">
                      <input
                        aria-label="Page address"
                        name="url"
                        placeholder="https://..."
                        style={{ minWidth: 320 }}
                        value={String(cfg.url ?? "")}
                        onChange={(e) => setCfg({ url: e.target.value })}
                      />
                      <label htmlFor="rw-every">Check every</label>
                      <select
                        id="rw-every"
                        name="everyMinutes"
                        value={Number(cfg.everyMinutes ?? 60)}
                        onChange={(e) => setCfg({ everyMinutes: Number(e.target.value) })}
                      >
                        {[15, 30, 60, 180, 720, 1440].map((m) => (
                          <option key={m} value={m}>
                            {m < 60 ? `${m} minutes` : m === 60 ? "hour" : `${m / 60} hours`}
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                  {f.trigger === "watch.url" && (
                    <p className="note">
                      Only sites on the workspace's list of allowed sites (Computers), read with a plain GET.
                    </p>
                  )}
                  {f.trigger !== "watch.url" && (
                    <input
                      aria-label="File name contains"
                      name="nameContains"
                      placeholder="File name contains (optional)"
                      value={String(cfg.nameContains ?? "")}
                      onChange={(e) => setCfg({ nameContains: e.target.value })}
                    />
                  )}
                </>
              )}
              <label htmlFor="ri">Instructions</label>
              <textarea
                id="ri"
                name="instructions"
                rows={3}
                value={f.instructions}
                onChange={(e) => setF({ ...f, instructions: e.target.value })}
              />
              <label>Post results in</label>
              <div>
                <button
                  type="button"
                  className={`opt ${f.deliver === "none" ? "on" : ""}`}
                  onClick={() => setF({ ...f, deliver: "none", room: null })}
                >
                  Nowhere (history only)
                </button>
                {rooms.map((r) => (
                  <button
                    key={r.slug}
                    type="button"
                    className={`opt ${f.deliver === "room" && f.room === r.slug ? "on" : ""}`}
                    onClick={() => setF({ ...f, deliver: "room", room: r.slug })}
                  >
                    # {r.title}
                  </button>
                ))}
                {f.trigger === "email.new" && (
                  <button
                    type="button"
                    className={`opt ${f.deliver === "email_draft" ? "on" : ""}`}
                    onClick={() => setF({ ...f, deliver: "email_draft", room: null })}
                  >
                    Email draft (a reply, not sent)
                  </button>
                )}
              </div>
              <label>Report page</label>
              <div>
                <label className="row" style={{ margin: 0 }}>
                  <input
                    type="checkbox"
                    style={{ width: 18, minHeight: 18 }}
                    checked={f.reportPage}
                    onChange={(e) => setF({ ...f, reportPage: e.target.checked })}
                  />
                  Also publish each result as a new version of a report page (shared in the workspace)
                </label>
                {f.reportPage && (
                  <input
                    aria-label="Email the report to"
                    placeholder="Email it to: workspace members, or outside addresses allowed in Settings"
                    value={f.reportEmailTo}
                    onChange={(e) => setF({ ...f, reportEmailTo: e.target.value })}
                    style={{ width: "100%" }}
                  />
                )}
              </div>
              <label>Needs approval</label>
              <div>
                {["Send", "Submit", "Buy", "Delete"].map((x) => (
                  <button key={x} type="button" className="opt on" disabled title="Always needs a person">
                    {x}
                  </button>
                ))}
              </div>
              <label htmlFor="routine-model">Model</label>
              <div>
                <ModelSelect
                  id="routine-model"
                  models={models}
                  value={f.model}
                  emptyLabel="The bot's model"
                  onChange={(v) => setF({ ...f, model: v })}
                />
                <p className="note">{modelHint(models, f.model, "Runs on the model the bot uses.")}</p>
              </div>
              <label>Limits</label>
              <div className="row">
                <input
                  type="number"
                  aria-label="Minutes"
                  name="maxMinutes"
                  style={{ width: 90 }}
                  min={1}
                  max={60}
                  value={f.maxMinutes}
                  onChange={(e) => setF({ ...f, maxMinutes: Number(e.target.value) })}
                />
                <span className="note">min</span>
                <input
                  type="number"
                  aria-label="Tool calls"
                  name="maxToolCalls"
                  style={{ width: 90 }}
                  min={1}
                  max={200}
                  value={f.maxToolCalls}
                  onChange={(e) => setF({ ...f, maxToolCalls: Number(e.target.value) })}
                />
                <span className="note">tool calls</span>
                {f.trigger === "schedule" && f.schedule.kind !== "once" && (
                  <button
                    type="button"
                    className={`opt ${f.nightOnly ? "on" : ""}`}
                    onClick={() => setF({ ...f, nightOnly: !f.nightOnly })}
                  >
                    Night only (20:00-06:00)
                  </button>
                )}
              </div>
              <div className="row" style={{ marginTop: 12 }}>
                <button type="button" className="btn" onClick={save}>
                  Save
                </button>
                {f.id && (
                  <button
                    type="button"
                    className="btn g"
                    onClick={() => setF({ ...BLANK, botId: f.botId, timezone: localZone() })}
                  >
                    Cancel
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {shownEvents.length > 0 && (
        <>
          <h3 style={{ marginTop: 22 }}>Trigger history{focusName ? `: ${focusName}` : ""}</h3>
          <table>
            <thead>
              <tr>
                <th>When</th>
                <th>Trigger</th>
                <th>What happened</th>
                <th>Outcome</th>
              </tr>
            </thead>
            <tbody>
              {shownEvents.slice(0, 50).map((e) => {
                const [words, tone] = EVENT_WORDS[e.status] ?? [e.status, ""];
                return (
                  <tr key={e.id}>
                    <td>{fmtDate(e.createdAt)}</td>
                    <td>{nameOf(e.routineId)}</td>
                    <td>{e.summary}</td>
                    <td>
                      <span className={`pill ${tone}`}>{words}</span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}

      <h3 style={{ marginTop: 22 }}>
        Run history{focusName ? `: ${focusName}` : ""}
        {focus && (
          <button type="button" className="btn g" style={{ marginLeft: 10 }} onClick={() => setFocus(null)}>
            All routines
          </button>
        )}
      </h3>
      <table>
        <thead>
          <tr>
            <th>Run</th>
            <th>Took</th>
            <th>Steps</th>
            <th>Result</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((h) => (
            <tr key={h.id}>
              <td>
                {fmtDate(h.createdAt)}
                <br />
                <span className="note">
                  {h.botName} · {TRIGGER_WORDS[h.trigger] ?? h.trigger}
                </span>
              </td>
              <td>{took(h.createdAt, h.finishedAt)}</td>
              <td>
                {plural(h.toolCalls, "tool call")}
                <br />
                <span className="note">{usd(h.costUsd)}</span>
              </td>
              <td>
                {statusPill(h.status)} {(h.result ?? h.error ?? "").slice(0, 300)}
                {h.status === "done" && h.result && (
                  <>
                    {" "}
                    <button
                      type="button"
                      className="linkb"
                      onClick={() =>
                        act(async () => {
                          const r = await api("/api/pages", { method: "POST", json: { botRunId: h.id } });
                          window.location.href = `/pages/${r.id}`;
                        }, "Published.")
                      }
                    >
                      Publish as a page
                    </button>
                  </>
                )}
              </td>
            </tr>
          ))}
          {!shown.length && (
            <tr>
              <td colSpan={4} className="note">
                No runs yet.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </>
  );
}

/** Plain-language schedule: kind, time, days, in the person's own time zone. */
function ScheduleEditor(p: { spec: ScheduleSpec; timezone: string; onChange: (s: ScheduleSpec, tz: string) => void }) {
  const s = p.spec;
  const set = (n: ScheduleSpec) => p.onChange(n, p.timezone);
  return (
    <fieldset className="sched" style={{ border: 0, padding: 0, margin: 0 }}>
      <legend className="sr-only">Schedule</legend>
      <div>
        {KINDS.map(([k, l]) => (
          <button
            key={k}
            type="button"
            className={`opt ${s.kind === k ? "on" : ""}`}
            onClick={() => set(switchKind(s, k))}
          >
            {l}
          </button>
        ))}
      </div>
      {s.kind === "weekly" && (
        <div>
          {DAY_NAMES.map((d, i) => (
            <button
              key={d}
              type="button"
              aria-pressed={s.days.includes(i)}
              className={`opt ${s.days.includes(i) ? "on" : ""}`}
              onClick={() =>
                set({ ...s, days: s.days.includes(i) ? s.days.filter((x) => x !== i) : [...s.days, i].sort() })
              }
            >
              {d.slice(0, 3)}
            </button>
          ))}
        </div>
      )}
      <div className="row">
        {s.kind === "monthly" && (
          <>
            <label htmlFor="rs-day">Day</label>
            <input
              id="rs-day"
              name="scheduleDay"
              type="number"
              min={1}
              max={28}
              style={{ width: 80 }}
              value={s.day}
              onChange={(e) => set({ ...s, day: Number(e.target.value) })}
            />
          </>
        )}
        {"time" in s && (
          <>
            <label htmlFor="rs-time">At</label>
            <input
              id="rs-time"
              name="scheduleTime"
              type="time"
              value={s.time}
              onChange={(e) => set({ ...s, time: e.target.value })}
            />
          </>
        )}
        {s.kind === "every" && (
          <>
            <label htmlFor="rs-every">Every</label>
            <select
              id="rs-every"
              name="scheduleEvery"
              value={s.minutes}
              onChange={(e) => set({ kind: "every", minutes: Number(e.target.value) as 15 })}
            >
              {[5, 10, 15, 30, 60].map((m) => (
                <option key={m} value={m}>
                  {m === 60 ? "hour" : `${m} minutes`}
                </option>
              ))}
            </select>
          </>
        )}
        {s.kind === "once" && (
          <>
            <label htmlFor="rs-once">At</label>
            <input
              id="rs-once"
              name="scheduleOnce"
              type="datetime-local"
              value={s.at}
              onChange={(e) => set({ kind: "once", at: e.target.value })}
            />
          </>
        )}
        {s.kind === "custom" && (
          <>
            <label htmlFor="rs-cron">Cron</label>
            <input
              id="rs-cron"
              name="scheduleCron"
              value={s.cron}
              placeholder="minute hour day month weekday"
              onChange={(e) => set({ kind: "custom", cron: e.target.value })}
            />
          </>
        )}
      </div>
      {s.kind !== "every" && (
        <p className="note">
          Times are in <b>{p.timezone}</b>
          {p.timezone !== localZone() && (
            <>
              {" "}
              (your browser is in {localZone()}.{" "}
              <button type="button" className="btn g" onClick={() => p.onChange(s, localZone())}>
                Use {localZone()}
              </button>
              )
            </>
          )}
          .
        </p>
      )}
    </fieldset>
  );
}
