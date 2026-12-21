/**
 * Pure helpers for the Mail and Calendar views (shared by the server and the pages; no I/O).
 *
 * Mailbox connectors answer list_messages with flat summaries ({ id, from, subject, date, unread, snippet? }) and no
 * common thread id across Gmail, Outlook and IMAP, so the inbox groups messages into threads by their subject with
 * "Re:", "Fwd:" and the like taken off.
 */

export interface MessageSummary {
  id: string;
  from: string;
  subject: string;
  date: string | null;
  unread: boolean;
  snippet?: string;
}

export interface MailThread {
  key: string;
  subject: string;
  /** Newest first. */
  messages: MessageSummary[];
  /** The newest message's time (ISO), or "" when no message has a readable date. */
  latest: string;
  unread: number;
  /** Distinct senders, newest first. */
  senders: string[];
}

const PREFIX = /^\s*((re|fw|fwd|aw|wg|sv|antw|tr|rif|r)\s*(\[\d+\])?\s*:\s*)+/i;

/** "RE: Fwd:  Invoice 4471 " -> "invoice 4471". An empty subject is its own thread per message. */
export function threadKey(subject: string): string {
  return subject.replace(PREFIX, "").replace(/\s+/g, " ").trim().toLowerCase();
}

/** The subject shown for a thread: the oldest message's, without the reply prefixes. */
export function cleanSubject(subject: string): string {
  return subject.replace(PREFIX, "").replace(/\s+/g, " ").trim() || "(no subject)";
}

export function isoOf(date: string | null | undefined): string {
  if (!date) return "";
  const t = new Date(date);
  return Number.isNaN(t.getTime()) ? "" : t.toISOString();
}

/** `"Ana Reyes" <a.reyes@example.com>` -> "Ana Reyes"; a bare address stays as it is. */
export function senderName(from: string): string {
  const m = /^\s*"?([^"<]*?)"?\s*<[^>]+>\s*$/.exec(from);
  return (m?.[1]?.trim() || from).trim();
}

/** Messages into threads, the thread with the newest message first. */
export function groupThreads(msgs: MessageSummary[]): MailThread[] {
  const byKey = new Map<string, MessageSummary[]>();
  for (const m of msgs) {
    if (!m || typeof m.id !== "string") continue;
    const k = threadKey(String(m.subject ?? "")) || `id:${m.id}`;
    const list = byKey.get(k) ?? [];
    list.push(m);
    byKey.set(k, list);
  }
  const out: MailThread[] = [];
  for (const [key, list] of byKey) {
    const sorted = [...list].sort((a, b) => isoOf(b.date).localeCompare(isoOf(a.date)));
    const senders: string[] = [];
    for (const m of sorted) {
      const s = senderName(String(m.from ?? ""));
      if (s && !senders.includes(s)) senders.push(s);
    }
    out.push({
      key,
      subject: cleanSubject(String(sorted[sorted.length - 1]!.subject ?? "")),
      messages: sorted,
      latest: isoOf(sorted[0]!.date),
      unread: sorted.filter((m) => m.unread).length,
      senders,
    });
  }
  return out.sort((a, b) => b.latest.localeCompare(a.latest));
}

// ---------------------------------------------------------------------------------------------------------------
// Weeks
// ---------------------------------------------------------------------------------------------------------------

const DAY = 86_400_000;

/** The Monday (YYYY-MM-DD, UTC) of the week holding `day` (YYYY-MM-DD) or `now`. A bad day gives this week. */
export function weekStart(day?: string | null, now = new Date()): string {
  let t = now;
  if (day && /^\d{4}-\d{2}-\d{2}$/.test(day)) {
    const d = new Date(`${day}T00:00:00Z`);
    if (!Number.isNaN(d.getTime())) t = d;
  }
  const midnight = Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), t.getUTCDate());
  const back = (new Date(midnight).getUTCDay() + 6) % 7;
  return new Date(midnight - back * DAY).toISOString().slice(0, 10);
}

/** The seven days (YYYY-MM-DD) from a Monday. */
export function weekDays(monday: string): string[] {
  const t = Date.parse(`${monday}T00:00:00Z`);
  return Array.from({ length: 7 }, (_, i) => new Date(t + i * DAY).toISOString().slice(0, 10));
}

export function addDays(day: string, n: number): string {
  return new Date(Date.parse(`${day}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
}

/** The day (YYYY-MM-DD, UTC) an event starts; an all-day event's start is already a day. */
export function dayOf(start: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return start;
  const iso = isoOf(start);
  return iso ? iso.slice(0, 10) : "";
}

/** "09:30" (UTC) for a timed start; "" for an all-day one. */
export function timeOf(start: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(start)) return "";
  const iso = isoOf(start);
  return iso ? iso.slice(11, 16) : "";
}

/** Two starts are the same moment (a bot's create_event args against the calendar's answer). */
export function sameInstant(a: unknown, b: unknown): boolean {
  const x = isoOf(typeof a === "string" ? a : null);
  return !!x && x === isoOf(typeof b === "string" ? b : null);
}
