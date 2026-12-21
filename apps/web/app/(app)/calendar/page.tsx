"use client";
import { Bot, ChevronLeft, ChevronRight, NotebookPen, Repeat } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ApprovalCard } from "@/lib/approval-card";
import { api } from "@/lib/client";

interface Waiting {
  id: string;
  status: string;
  tool: string;
  effect: string;
  args: Record<string, unknown>;
  summary: string | null;
  reviewReason: string | null;
  editedArgs: Record<string, unknown> | null;
  botName: string;
  canDecide: boolean;
}
interface Entry {
  kind: "event" | "waiting" | "routine";
  id: string;
  title: string;
  start: string;
  end: string;
  calendar: string | null;
  location: string;
  notes: { meetingId: string; status: string; scribeNoteId: string | null } | null;
  bot: string | null;
  approval: Waiting | null;
}
interface Week {
  from: string;
  to: string;
  calendars: { id: string; name: string }[];
  entries: Entry[];
  errors: string[];
}

/** Local midnight of the Monday of the week holding `d`. */
function mondayOf(d: Date): Date {
  const m = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  m.setDate(m.getDate() - ((m.getDay() + 6) % 7));
  return m;
}
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
const dayKey = (d: Date) => `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
/** An all-day start ("2026-12-18") is that day wherever you are; a timed one is shown in your time. */
function startOf(s: string): { day: string; time: string } {
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    const [y, m, d] = s.split("-").map(Number);
    return { day: dayKey(new Date(y!, m! - 1, d!)), time: "" };
  }
  const t = new Date(s);
  return { day: dayKey(t), time: t.toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit" }) };
}

/**
 * Calendar: one week of the connected calendars this person may read, marked with "Inferazo notes" (their meeting
 * bot's notes of an event), events bots made or wait to make, and bots' scheduled routines. Read-only: a bot's
 * waiting event is decided on its draft card, which goes through approvals.
 */
export default function CalendarPage() {
  const [monday, setMonday] = useState(() => mondayOf(new Date()));
  const [w, setW] = useState<Week | null>(null);
  const [err, setErr] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  const load = useCallback(async () => {
    setErr("");
    try {
      setW(await api<Week>(`/api/calendar?from=${encodeURIComponent(monday.toISOString())}`));
    } catch (e) {
      setErr((e as Error).message);
    }
  }, [monday]);
  useEffect(() => {
    load();
  }, [load]);

  const days = Array.from({ length: 7 }, (_, i) => addDays(monday, i));
  const today = dayKey(new Date());
  const title = `${days[0]!.toLocaleDateString(undefined, { day: "numeric", month: "short" })} – ${days[6]!.toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" })}`;

  return (
    <>
      <div className="row" style={{ justifyContent: "space-between" }}>
        <h1 style={{ margin: 0 }}>Calendar</h1>
        <div className="row">
          <button
            type="button"
            className="btn g"
            aria-label="Previous week"
            onClick={() => setMonday(addDays(monday, -7))}
          >
            <ChevronLeft size={16} aria-hidden />
          </button>
          <button type="button" className="btn g" onClick={() => setMonday(mondayOf(new Date()))}>
            This week
          </button>
          <button type="button" className="btn g" aria-label="Next week" onClick={() => setMonday(addDays(monday, 7))}>
            <ChevronRight size={16} aria-hidden />
          </button>
        </div>
      </div>
      <p className="note">
        {title}
        {w?.calendars.length ? ` · ${w.calendars.map((c) => c.name).join(", ")}, read as you` : ""}. Times are in your
        time zone. Nothing is changed from here.
      </p>
      <p className="note cal-legend">
        <span>
          <NotebookPen size={13} aria-hidden /> Inferazo notes
        </span>
        <span>
          <Bot size={13} aria-hidden /> made by a bot
        </span>
        <span className="cal-waiting">waiting for approval</span>
        <span>
          <Repeat size={13} aria-hidden /> a bot's routine
        </span>
      </p>
      {err && <p className="err">{err}</p>}
      {w?.errors.map((e) => (
        <p key={e} className="err">
          {e}
        </p>
      ))}
      {w && !w.calendars.length && (
        <p className="note">
          No connected calendar you may read. An admin connects Google or Outlook calendars in{" "}
          <Link href="/connectors">Apps</Link>. Bots' routines still show.
        </p>
      )}
      {!w ? (
        !err && <p className="note">Loading…</p>
      ) : (
        <div className="cal-week">
          {days.map((d) => {
            const k = dayKey(d);
            const list = w.entries.filter((e) => startOf(e.start).day === k);
            return (
              <section key={k} className={`cal-day${k === today ? " today" : ""}`} aria-label={d.toDateString()}>
                <h2>
                  {d.toLocaleDateString(undefined, { weekday: "short" })} <b>{d.getDate()}</b>
                </h2>
                {list.length === 0 && <p className="note">Nothing</p>}
                <ul>
                  {list.map((e) => {
                    const s = startOf(e.start);
                    return (
                      <li key={e.id} className={`cal-entry ${e.kind}`}>
                        <button
                          type="button"
                          className="cal-entry-btn"
                          aria-expanded={open === e.id}
                          onClick={() => setOpen(open === e.id ? null : e.id)}
                        >
                          <span className="note">{s.time || "All day"}</span> {e.title}
                          {e.notes && <NotebookPen size={13} aria-label="Inferazo notes" />}
                          {e.kind === "event" && e.bot && <Bot size={13} aria-label={`Made by ${e.bot}`} />}
                          {e.kind === "routine" && <Repeat size={13} aria-label="A bot's routine" />}
                        </button>
                        {open === e.id && (
                          <div className="cal-detail">
                            {e.calendar && <p className="note">{e.calendar}</p>}
                            {e.location && <p className="note">{e.location}</p>}
                            {e.notes && (
                              <p>
                                Inferazo notes:{" "}
                                <Link href="/ask/scribe/meetings">
                                  {e.notes.scribeNoteId ? "notes ready in Meetings" : `meeting bot (${e.notes.status})`}
                                </Link>
                              </p>
                            )}
                            {e.kind === "event" && e.bot && <p className="note">Put there by {e.bot}.</p>}
                            {e.kind === "routine" && (
                              <p className="note">
                                {e.bot} runs this routine. <Link href="/ask/bots/routines">Routines</Link>
                              </p>
                            )}
                            {e.approval && (
                              <>
                                <p className="note">{e.bot} wants to add this event. It waits for a person.</p>
                                <ApprovalCard
                                  a={e.approval}
                                  compact
                                  canDecide={e.approval.canDecide}
                                  onDecide={async (decision, edits) => {
                                    await api(`/api/bots/approvals/${e.approval!.id}`, {
                                      method: "POST",
                                      json: { decision, edits },
                                    });
                                    await load();
                                  }}
                                />
                              </>
                            )}
                          </div>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </section>
            );
          })}
        </div>
      )}
    </>
  );
}
