/**
 * Five-field cron (minute hour day-of-month month day-of-week), read in an IANA time zone (default UTC). Supports *, numbers, a-b ranges,
 * comma lists and /steps. Day-of-week 0-7 (0 and 7 = Sunday). Small on purpose: routines need
 * "weekdays 07:00", "Fridays 18:00", "every 15 minutes".
 */
const RANGES: [number, number][] = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 7],
];

function parseField(f: string, [lo, hi]: [number, number]): Set<number> {
  const out = new Set<number>();
  for (const part of f.split(",")) {
    const [rangePart, stepPart] = part.split("/");
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`Bad cron step in "${f}"`);
    let a: number;
    let b: number;
    if (rangePart === "*") [a, b] = [lo, hi];
    else if (rangePart?.includes("-")) {
      const [x, y] = rangePart.split("-").map(Number);
      [a, b] = [x as number, y as number];
    } else {
      a = Number(rangePart);
      b = stepPart === undefined ? a : hi;
    }
    if (!Number.isInteger(a) || !Number.isInteger(b) || a < lo || b > hi || a > b)
      throw new Error(`Cron value out of range in "${f}"`);
    for (let v = a; v <= b; v += step) out.add(v);
  }
  return out;
}

export interface Cron {
  minute: Set<number>;
  hour: Set<number>;
  dom: Set<number>;
  month: Set<number>;
  dow: Set<number>;
  domStar: boolean;
  dowStar: boolean;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error("Cron needs five fields: minute hour day month weekday");
  const [mi, h, d, mo, w] = f.map((x, i) => parseField(x, RANGES[i] as [number, number]));
  const dow = new Set([...(w as Set<number>)].map((x) => (x === 7 ? 0 : x)));
  return {
    minute: mi as Set<number>,
    hour: h as Set<number>,
    dom: d as Set<number>,
    month: mo as Set<number>,
    dow,
    domStar: f[2] === "*",
    dowStar: f[4] === "*",
  };
}

/** Wall-clock parts of an instant in a time zone. Formatters are cached per zone. */
const fmts = new Map<string, Intl.DateTimeFormat>();
export interface WallClock {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}
const WD: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

export function isValidTimeZone(tz: string): boolean {
  if (!tz || tz.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

export function wallClock(t: Date, tz = "UTC"): WallClock {
  if (tz === "UTC") {
    return {
      year: t.getUTCFullYear(),
      month: t.getUTCMonth() + 1,
      day: t.getUTCDate(),
      hour: t.getUTCHours(),
      minute: t.getUTCMinutes(),
      weekday: t.getUTCDay(),
    };
  }
  let f = fmts.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      hourCycle: "h23",
      year: "numeric",
      month: "numeric",
      day: "numeric",
      hour: "numeric",
      minute: "numeric",
      weekday: "short",
    });
    fmts.set(tz, f);
  }
  const p: Record<string, string> = {};
  for (const x of f.formatToParts(t)) p[x.type] = x.value;
  return {
    year: Number(p.year),
    month: Number(p.month),
    day: Number(p.day),
    hour: Number(p.hour) % 24,
    minute: Number(p.minute),
    weekday: WD[p.weekday ?? "Sun"] ?? 0,
  };
}

function dayMatches(c: Cron, w: WallClock): boolean {
  if (!c.month.has(w.month)) return false;
  const domOk = c.dom.has(w.day);
  const dowOk = c.dow.has(w.weekday);
  // Standard cron: if both day fields are restricted, either may match.
  if (c.domStar && c.dowStar) return true;
  if (c.domStar) return dowOk;
  if (c.dowStar) return domOk;
  return domOk || dowOk;
}

/**
 * The first matching minute strictly after `from`, with the cron read as wall-clock time in `tz`.
 * Searches up to a year ahead. Skips whole local days and hours that can't match, so it stays fast.
 * In a DST gap the skipped local times never fire; in an overlap the first occurrence fires.
 */
export function nextCronTime(expr: string, from: Date = new Date(), tz = "UTC"): Date {
  const c = parseCron(expr);
  const t = new Date(from.getTime());
  t.setUTCSeconds(0, 0);
  t.setUTCMinutes(t.getUTCMinutes() + 1);
  const end = from.getTime() + 367 * 86_400_000;
  while (t.getTime() <= end) {
    const w = wallClock(t, tz);
    if (!dayMatches(c, w)) {
      // Land at 23:00 local (not midnight) so a DST change that day can't make us jump past 00:xx.
      t.setUTCMinutes(t.getUTCMinutes() + Math.max(1, (23 - w.hour) * 60 - w.minute));
      continue;
    }
    if (!c.hour.has(w.hour)) {
      t.setUTCMinutes(t.getUTCMinutes() + 60 - w.minute);
      continue;
    }
    if (c.minute.has(w.minute)) return t;
    t.setUTCMinutes(t.getUTCMinutes() + 1);
  }
  throw new Error("Cron never matches within a year");
}

/** Night queue: 20:00-06:00 on the routine's own clock. A night-only routine due by day waits for 20:00. */
export function isNight(t: Date, tz = "UTC"): boolean {
  const h = wallClock(t, tz).hour;
  return h >= 20 || h < 6;
}

export function nextNightStart(t: Date, tz = "UTC"): Date {
  return nextCronTime("0 20 * * *", new Date(t.getTime() - 60_000), tz);
}

/**
 * The instant a wall-clock time ("2026-12-18T09:30") has in a time zone. In a DST gap (a time that never happens
 * there) it gives the first real minute after the gap; in an overlap the earlier of the two.
 */
export function zonedTimeToInstant(local: string, tz = "UTC"): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})[T ](\d{1,2}):(\d{2})$/.exec(local.trim());
  if (!m) throw new Error("Date and time must look like 2026-12-18T09:30");
  const [y, mo, d, h, mi] = m.slice(1).map(Number) as [number, number, number, number, number];
  if (mo < 1 || mo > 12 || d < 1 || d > 31 || h > 23 || mi > 59) throw new Error("That date or time does not exist");
  const asUtc = Date.UTC(y, mo - 1, d, h, mi);
  const check = new Date(asUtc);
  if (check.getUTCDate() !== d || check.getUTCMonth() !== mo - 1) throw new Error("That date does not exist");
  const offsetAt = (t: number) => {
    const w = wallClock(new Date(t), tz);
    return Date.UTC(w.year, w.month - 1, w.day, w.hour, w.minute) - t;
  };
  // Two offsets around the guess cover a DST change on that day; take the earliest that maps back exactly.
  const candidates = [asUtc - offsetAt(asUtc - 86_400_000), asUtc - offsetAt(asUtc + 86_400_000)].sort((a, b) => a - b);
  for (const t of candidates) {
    const w = wallClock(new Date(t), tz);
    if (w.year === y && w.month === mo && w.day === d && w.hour === h && w.minute === mi) return new Date(t);
  }
  // In a gap: the wall clock jumps past this time; fire when it resumes.
  return new Date(Math.max(...candidates));
}

const DAY_FULL = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** "Thursday 17 Dec 2026, 10:22 (Africa/Nairobi)": what a bot is told the time is. */
export function describeInstant(t: Date, tz = "UTC"): string {
  const zone = isValidTimeZone(tz) ? tz : "UTC";
  const w = wallClock(t, zone);
  const p = (n: number) => String(n).padStart(2, "0");
  return `${DAY_FULL[w.weekday]} ${w.day} ${MONTH_SHORT[w.month - 1]} ${w.year}, ${p(w.hour)}:${p(w.minute)} (${zone})`;
}
