/**
 * Routine schedules in plain words. The Routines page edits a ScheduleSpec ("weekdays at 10:00") in the person's own
 * time zone; the database keeps the 5-field cron plus the IANA zone, and the list shows describeSchedule()'s sentence
 * ("Weekdays at 10:00 (Africa/Nairobi)") instead of the raw cron. Crons that don't fit a spec stay editable as
 * "custom" and are still described as well as we can.
 */
import { parseCron, wallClock, zonedTimeToInstant } from "./cron";

export type ScheduleSpec =
  | { kind: "every"; minutes: 5 | 10 | 15 | 30 | 60 }
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  | { kind: "weekly"; days: number[]; time: string }
  | { kind: "monthly"; day: number; time: string }
  | { kind: "custom"; cron: string }
  /** Runs once, at a wall-clock date and time ("2026-12-18T09:30") in the routine's zone; stored as run_at, no cron. */
  | { kind: "once"; at: string };

export const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const EVERY = [5, 10, 15, 30, 60] as const;

function hm(time: string): [number, number] {
  const m = /^(\d{1,2}):(\d{2})$/.exec(time.trim());
  if (!m) throw new Error("Time must look like 09:30");
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (h > 23 || mi > 59) throw new Error("Time must be between 00:00 and 23:59");
  return [h, mi];
}

const pad = (n: number) => String(n).padStart(2, "0");

/**
 * The instant a one-off spec fires, read in `tz`. Throws a readable error for a bad or past date
 * (`now` is when the person saves it).
 */
export function onceToInstant(s: { at: string }, tz = "UTC", now = new Date()): Date {
  const t = zonedTimeToInstant(s.at, tz);
  if (t.getTime() <= now.getTime()) throw new Error("Pick a date and time in the future");
  if (t.getTime() > now.getTime() + 366 * 86_400_000) throw new Error("Pick a date within the next year");
  return t;
}

/** The editor's value ("2026-12-18T09:30") for an instant, on the routine's clock. */
export function instantToLocal(t: Date, tz = "UTC"): string {
  const w = wallClock(t, tz);
  return `${w.year}-${pad(w.month)}-${pad(w.day)}T${pad(w.hour)}:${pad(w.minute)}`;
}

/** The cron for a repeating spec. Throws a readable error for a bad time or day (and for "once", which has none). */
export function specToCron(s: ScheduleSpec): string {
  switch (s.kind) {
    case "once":
      throw new Error("A one-off routine has no repeating schedule");
    case "every":
      if (!(EVERY as readonly number[]).includes(s.minutes)) throw new Error("Pick 5, 10, 15, 30 or 60 minutes");
      return s.minutes === 60 ? "0 * * * *" : `*/${s.minutes} * * * *`;
    case "daily": {
      const [h, m] = hm(s.time);
      return `${m} ${h} * * *`;
    }
    case "weekdays": {
      const [h, m] = hm(s.time);
      return `${m} ${h} * * 1-5`;
    }
    case "weekly": {
      const [h, m] = hm(s.time);
      const days = [...new Set(s.days)].sort((a, b) => a - b);
      if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 0 || d > 6))
        throw new Error("Pick at least one day of the week");
      return `${m} ${h} * * ${days.join(",")}`;
    }
    case "monthly": {
      const [h, m] = hm(s.time);
      if (!Number.isInteger(s.day) || s.day < 1 || s.day > 28) throw new Error("Day of the month: 1-28");
      return `${m} ${h} ${s.day} * *`;
    }
    case "custom":
      parseCron(s.cron);
      return s.cron.trim().replace(/\s+/g, " ");
  }
}

/** The spec a cron came from, or { kind: "custom" } when it isn't one of the simple shapes. */
export function cronToSpec(cron: string): ScheduleSpec {
  const c = cron.trim().replace(/\s+/g, " ");
  const f = c.split(" ");
  if (f.length !== 5) return { kind: "custom", cron: c };
  const [mi, h, dom, mon, dow] = f as [string, string, string, string, string];
  const every = /^\*\/(\d+)$/.exec(mi);
  if (every && h === "*" && dom === "*" && mon === "*" && dow === "*") {
    const n = Number(every[1]);
    if ((EVERY as readonly number[]).includes(n)) return { kind: "every", minutes: n as 5 };
  }
  if (mi === "0" && h === "*" && dom === "*" && mon === "*" && dow === "*") return { kind: "every", minutes: 60 };
  if (!/^\d+$/.test(mi) || !/^\d+$/.test(h) || mon !== "*") return { kind: "custom", cron: c };
  const time = `${pad(Number(h))}:${pad(Number(mi))}`;
  if (Number(h) > 23 || Number(mi) > 59) return { kind: "custom", cron: c };
  if (dom === "*" && dow === "*") return { kind: "daily", time };
  if (dom === "*" && (dow === "1-5" || dow === "1,2,3,4,5")) return { kind: "weekdays", time };
  if (dom === "*" && /^[0-7](,[0-7])*$/.test(dow)) {
    const days = [...new Set(dow.split(",").map((d) => Number(d) % 7))].sort((a, b) => a - b);
    return { kind: "weekly", days, time };
  }
  if (dow === "*" && /^\d+$/.test(dom) && Number(dom) >= 1 && Number(dom) <= 28)
    return { kind: "monthly", day: Number(dom), time };
  return { kind: "custom", cron: c };
}

function ordinal(n: number): string {
  const s = n % 100 >= 11 && n % 100 <= 13 ? "th" : ({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10];
  return `${n}${s ?? "th"}`;
}

function listDays(days: number[]): string {
  const names = days.map((d) => `${DAY_NAMES[d]}s`);
  if (names.length <= 1) return names.join("");
  return `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Once, on Friday 18 Dec 2026 at 09:30 (Africa/Nairobi)". */
export function describeOnce(runAt: Date, tz = "UTC"): string {
  const w = wallClock(runAt, tz);
  return `Once, on ${DAY_NAMES[w.weekday]} ${w.day} ${MONTHS[w.month - 1]} ${w.year} at ${pad(w.hour)}:${pad(w.minute)} (${tz})`;
}

/** "Weekdays at 10:00 (Africa/Nairobi)", "Every 15 minutes", "Mondays and Thursdays at 08:30 (UTC)". */
export function describeSchedule(cron: string | null | undefined, tz = "UTC"): string {
  if (!cron) return "Not scheduled";
  const s = cronToSpec(cron);
  const zone = ` (${tz})`;
  switch (s.kind) {
    case "every":
      return s.minutes === 60 ? "Every hour" : `Every ${s.minutes} minutes`;
    case "daily":
      return `Every day at ${s.time}${zone}`;
    case "weekdays":
      return `Weekdays at ${s.time}${zone}`;
    case "weekly":
      return `${listDays(s.days)} at ${s.time}${zone}`;
    case "monthly":
      return `On the ${ordinal(s.day)} of each month at ${s.time}${zone}`;
    case "custom":
      return `Custom schedule "${s.cron}"${zone}`;
    case "once":
      return "Once";
  }
}
