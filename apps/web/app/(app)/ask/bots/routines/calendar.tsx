"use client";
import { useEffect, useState } from "react";
import { api } from "@/lib/client";

interface CalRun {
  routineId: string;
  name: string;
  botId: string;
  botName: string;
  at: string;
  paused: boolean;
}

const WD = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate());
const addDays = (d: Date, n: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + n);
/** Monday of d's week, on the browser's clock. */
const monday = (d: Date) => addDays(startOfDay(d), -((d.getDay() + 6) % 7));
const key = (d: Date) => `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
const hhmm = (d: Date) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/** The days a week or month view shows: whole weeks, Monday first. */
export function calendarDays(view: "week" | "month", anchor: Date): { days: Date[]; inMonth: (d: Date) => boolean } {
  if (view === "week") {
    const s = monday(anchor);
    return { days: Array.from({ length: 7 }, (_, i) => addDays(s, i)), inMonth: () => true };
  }
  const first = new Date(anchor.getFullYear(), anchor.getMonth(), 1);
  const last = new Date(anchor.getFullYear(), anchor.getMonth() + 1, 0);
  const s = monday(first);
  const n = Math.ceil(((last.getTime() - s.getTime()) / 86_400_000 + 1) / 7) * 7;
  return {
    days: Array.from({ length: n }, (_, i) => addDays(s, i)),
    inMonth: (d) => d.getMonth() === anchor.getMonth(),
  };
}

/** Upcoming runs on a week or month grid (scheduled routines only; event triggers have no times). */
export function CalendarView(p: {
  botFilter: string;
  routineFilter: (id: string) => boolean;
  onOpen: (id: string) => void;
}) {
  const [view, setView] = useState<"week" | "month">("week");
  const [anchor, setAnchor] = useState(() => new Date());
  const [runs, setRuns] = useState<CalRun[]>([]);
  const [busy, setBusy] = useState<{ routineId: string; name: string }[]>([]);
  const [err, setErr] = useState("");
  const { days, inMonth } = calendarDays(view, anchor);
  const from = days[0]!;
  const to = addDays(days[days.length - 1]!, 1);

  // biome-ignore lint/correctness/useExhaustiveDependencies: refetch when the visible range changes
  useEffect(() => {
    api(`/api/bots/routines/calendar?from=${from.toISOString()}&to=${to.toISOString()}`)
      .then((r) => {
        setRuns(r.runs);
        setBusy(r.busy);
        setErr("");
      })
      .catch((e) => setErr(e.message));
  }, [from.getTime(), to.getTime()]);

  const visible = runs.filter((r) => (!p.botFilter || r.botId === p.botFilter) && p.routineFilter(r.routineId));
  const byDay = new Map<string, CalRun[]>();
  for (const r of visible) {
    const k = key(new Date(r.at));
    byDay.set(k, [...(byDay.get(k) ?? []), r]);
  }
  const today = key(new Date());
  const step = (n: number) =>
    setAnchor(view === "week" ? addDays(anchor, 7 * n) : new Date(anchor.getFullYear(), anchor.getMonth() + n, 1));
  const title =
    view === "week"
      ? `${from.toLocaleDateString([], { day: "numeric", month: "short" })} – ${addDays(to, -1).toLocaleDateString([], { day: "numeric", month: "short", year: "numeric" })}`
      : anchor.toLocaleDateString([], { month: "long", year: "numeric" });

  return (
    <div>
      <div className="rt-bar">
        <fieldset className="rt-seg" aria-label="Calendar range">
          <button type="button" aria-pressed={view === "week"} onClick={() => setView("week")}>
            Week
          </button>
          <button type="button" aria-pressed={view === "month"} onClick={() => setView("month")}>
            Month
          </button>
        </fieldset>
        <button type="button" className="btn g" onClick={() => step(-1)} aria-label="Earlier">
          ‹
        </button>
        <button type="button" className="btn g" onClick={() => setAnchor(new Date())}>
          Today
        </button>
        <button type="button" className="btn g" onClick={() => step(1)} aria-label="Later">
          ›
        </button>
        <b>{title}</b>
      </div>
      {err && <p className="err">{err}</p>}
      {busy.length > 0 && (
        <p className="note">Runs very often, so only the first runs are shown: {busy.map((b) => b.name).join(", ")}.</p>
      )}
      <div className="rt-cal">
        {WD.map((d) => (
          <div key={d} className="wd">
            {d}
          </div>
        ))}
        {days.map((d) => {
          const list = byDay.get(key(d)) ?? [];
          const max = view === "week" ? 12 : 4;
          return (
            <div
              key={key(d)}
              className={`day${inMonth(d) ? "" : " out"}${key(d) === today ? " today" : ""}`}
              data-day={key(d)}
            >
              <b>
                {d.toLocaleDateString([], view === "week" ? { weekday: "short", day: "numeric" } : { day: "numeric" })}
              </b>
              {list.slice(0, max).map((r) => (
                <button
                  type="button"
                  key={r.routineId + r.at}
                  className={`ev ci${r.paused ? " paused" : ""}`}
                  title={`${hhmm(new Date(r.at))} ${r.name} (${r.botName})${r.paused ? ", paused" : ""}`}
                  onClick={() => p.onOpen(r.routineId)}
                  style={{ width: "100%", textAlign: "left", border: 0, font: "inherit", cursor: "pointer" }}
                >
                  {hhmm(new Date(r.at))} {r.name}
                </button>
              ))}
              {list.length > max && <span className="note">+{list.length - max} more</span>}
            </div>
          );
        })}
      </div>
      <p className="note">Greyed and struck out: paused (it would run then if switched on). Times are on your clock.</p>
    </div>
  );
}
