/**
 * The task board's rules that need no database: columns, limits, what a card's fields may be, how a card follows the
 * run working it, the board's filters. Pure (no database, no Node built-ins): the Tasks page's client components
 * import it as @inferazo/bots/tasks; packages/bots/src/tasks.ts (storage, bots' tools) builds on it.
 */
import type { TaskLink } from "@inferazo/db";

export const TASK_STATUSES = ["todo", "doing", "waiting", "done"] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_STATUS_LABEL: Record<TaskStatus, string> = {
  todo: "To do",
  doing: "Doing",
  waiting: "Waiting on a person",
  done: "Done",
};

export const MAX_TASK_TITLE = 200;
export const MAX_TASK_NOTES = 10_000;
export const MAX_TASK_LINKS = 10;
/** How many cards the board loads: every open one up to this, and the newest finished ones. */
export const MAX_OPEN_TASKS = 500;
export const MAX_DONE_TASKS = 100;

/** A sentence a person (or a bot) can read; the web app answers it as a 400. */
export class TaskInputError extends Error {}

export const isStatus = (v: unknown): v is TaskStatus => (TASK_STATUSES as readonly string[]).includes(v as string);

/** "2026-12-31" if it is a real calendar day, else null. */
export function cleanDay(v: unknown): string | null {
  const s = String(v ?? "").trim();
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (!m) return null;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3])
    ? s
    : null;
}

export function cleanEmail(v: unknown): string | null {
  const s = String(v ?? "")
    .trim()
    .toLowerCase();
  return /^[^\s@<>"',;]+@[^\s@<>"',;]+\.[^\s@<>"',;]+$/.test(s) && s.length <= 254 ? s : null;
}

/** What kind of place an address is, from the address alone. */
export function linkKind(href: string): TaskLink["kind"] {
  if (!href.startsWith("/")) return "web";
  if (/^\/ask\/?\?(.*&)?chat=/.test(href)) return "chat";
  if (href.startsWith("/ask/bots/room/") || href.startsWith("/ask/bots/dm/")) return "room";
  if (href.startsWith("/ask/library/docs/")) return "doc";
  if (href.startsWith("/pages/")) return "page";
  if (/^\/tasks\/?\?(.*&)?run=/.test(href)) return "run";
  return "app";
}

/**
 * A link on a card: a path inside the app ("/pages/abc", "/ask?chat=...") or an http(s) address. A full address of
 * this install (`origin`) is kept as its path. Anything else (javascript:, data:, //host) is refused.
 */
export function cleanLink(raw: unknown, origin?: string): TaskLink {
  const r = (raw ?? {}) as { href?: unknown; label?: unknown };
  let href = String(typeof raw === "string" ? raw : (r.href ?? "")).trim();
  if (origin && href.startsWith(`${origin}/`)) href = href.slice(origin.length);
  if (href.length > 2000) throw new TaskInputError("That link is too long");
  if (href.startsWith("/")) {
    if (href.startsWith("//") || /[\s\\]/.test(href))
      throw new TaskInputError("Links are a page in the app or a web address");
  } else {
    let u: URL;
    try {
      u = new URL(href);
    } catch {
      throw new TaskInputError("Links are a page in the app or a web address");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:")
      throw new TaskInputError("Links are a page in the app or a web address");
    href = u.toString();
  }
  const kind = linkKind(href);
  const fallback: Record<string, string> = {
    chat: "Chat",
    room: "Room",
    doc: "Doc",
    page: "Page",
    run: "Run",
    app: "In the app",
  };
  const label =
    String(typeof raw === "string" ? "" : (r.label ?? ""))
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 80) || (kind === "web" ? new URL(href).host : fallback[kind]!);
  return { kind, href, label };
}

export interface TaskFields {
  title?: string;
  notes?: string;
  status?: TaskStatus;
  dueOn?: string | null;
  links?: TaskLink[];
  contactEmail?: string | null;
}

/** The fields of a card from a request or a tool call, checked. Only keys that are present are returned. */
export function cleanTaskFields(raw: Record<string, unknown>, origin?: string): TaskFields {
  const out: TaskFields = {};
  if (raw.title !== undefined) {
    const t = String(raw.title ?? "")
      .replace(/\s+/g, " ")
      .trim();
    if (!t) throw new TaskInputError("Give the task a title");
    if (t.length > MAX_TASK_TITLE) throw new TaskInputError(`Keep the title under ${MAX_TASK_TITLE} characters`);
    out.title = t;
  }
  if (raw.notes !== undefined) {
    const n = String(raw.notes ?? "");
    if (n.length > MAX_TASK_NOTES) throw new TaskInputError(`Keep the notes under ${MAX_TASK_NOTES} characters`);
    out.notes = n;
  }
  if (raw.status !== undefined) {
    if (!isStatus(raw.status)) throw new TaskInputError(`The status is one of: ${TASK_STATUSES.join(", ")}`);
    out.status = raw.status;
  }
  const due = raw.dueOn !== undefined ? raw.dueOn : raw.due;
  if (due !== undefined) {
    if (due === null || due === "") out.dueOn = null;
    else {
      const d = cleanDay(due);
      if (!d) throw new TaskInputError("The due date is a day like 2026-12-31");
      out.dueOn = d;
    }
  }
  if (raw.links !== undefined) {
    if (!Array.isArray(raw.links)) throw new TaskInputError("Links are a list");
    if (raw.links.length > MAX_TASK_LINKS) throw new TaskInputError(`A task holds up to ${MAX_TASK_LINKS} links`);
    out.links = raw.links.map((l) => cleanLink(l, origin));
  }
  if (raw.contactEmail !== undefined) {
    if (raw.contactEmail === null || raw.contactEmail === "") out.contactEmail = null;
    else {
      const e = cleanEmail(raw.contactEmail);
      if (!e) throw new TaskInputError("The contact is an email address");
      out.contactEmail = e;
    }
  }
  return out;
}

/** What a bot is told when a card is handed to it. The card's text is the instruction; the id lets it move the card. */
export function taskInstruction(t: {
  id: string;
  title: string;
  notes: string;
  dueOn: string | null;
  links: TaskLink[];
}): string {
  return [
    "This task on the workspace's task board was given to you. Do it now.",
    `Task: ${t.title}`,
    t.notes.trim() ? `Notes:\n${t.notes.trim().slice(0, 6000)}` : "",
    t.dueOn ? `Due: ${t.dueOn}` : "",
    t.links.length ? `Links: ${t.links.map((l) => `${l.label} (${l.href})`).join("; ")}` : "",
    `Task id: ${t.id}`,
    'When it is finished, call tasks.update with this task id, status "done" and a one-sentence `note` of what you ' +
      'did. If you need a person (a decision, missing information), call tasks.update with status "waiting" and say ' +
      "what you need in `note`. Then answer with the same sentence.",
  ]
    .filter(Boolean)
    .join("\n\n");
}

const RUN_ENDED_BADLY = ["failed", "stopped", "expired"];

/**
 * Where a card goes when its run changed and nobody moved the card since: null = leave it.
 * `seen` is the run status this was last decided for ("moved" = a bot or a person put the card somewhere).
 */
export function settleTask(
  t: { status: string; runSeen: string | null },
  runStatus: string,
): { status?: TaskStatus; runSeen: string } | null {
  if (t.runSeen === runStatus || t.runSeen === "final") return null;
  const ended = runStatus === "done" || RUN_ENDED_BADLY.includes(runStatus);
  if (t.runSeen === "moved") return ended ? { runSeen: "final" } : null;
  // Only a card the run itself left in Doing, or that waited for the run's approval, follows the run.
  const follows = t.status === "doing" || (t.status === "waiting" && t.runSeen === "waiting_approval");
  if (runStatus === "queued" || runStatus === "running")
    return follows && t.status === "waiting" ? { status: "doing", runSeen: runStatus } : null;
  if (runStatus === "waiting_approval") return t.status === "doing" ? { status: "waiting", runSeen: runStatus } : null;
  if (runStatus === "done") return follows ? { status: "done", runSeen: "final" } : { runSeen: "final" };
  if (RUN_ENDED_BADLY.includes(runStatus))
    return follows ? { status: "waiting", runSeen: "final" } : { runSeen: "final" };
  return null;
}

export interface TaskFilter {
  /** "person:<id>", "bot:<id>", "bots" (any bot), "people" (any person), "nobody". */
  owner?: string;
  /** overdue | today | week | none (no due day). `today` is the viewer's day, "2026-12-31". */
  due?: string;
  today?: string;
}

const addDays = (day: string, n: number) =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

/** The board's filters, shared by the page (in the browser) and the list tool. */
export function filterTasks<
  T extends { ownerType: string | null; ownerId: string | null; dueOn: string | null; status: string },
>(list: T[], f: TaskFilter): T[] {
  const today = cleanDay(f.today) ?? new Date().toISOString().slice(0, 10);
  return list.filter((t) => {
    if (f.owner === "nobody" && t.ownerType) return false;
    if (f.owner === "bots" && t.ownerType !== "bot") return false;
    if (f.owner === "people" && t.ownerType !== "person") return false;
    if (f.owner?.includes(":") && `${t.ownerType}:${t.ownerId}` !== f.owner) return false;
    if (f.due === "none") return !t.dueOn;
    if (f.due === "overdue") return !!t.dueOn && t.dueOn < today && t.status !== "done";
    if (f.due === "today") return t.dueOn === today;
    if (f.due === "week") return !!t.dueOn && t.dueOn >= today && t.dueOn <= addDays(today, 6);
    return true;
  });
}

/** "17 Dec, Kimi: text" appended to the notes, cut so the notes stay under their limit. */
export function appendNote(notes: string, who: string, note: string, now = new Date()): string {
  const day = now.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const line = `${day}, ${who}: ${note.replace(/\s+/g, " ").trim().slice(0, 1000)}`;
  const out = notes.trim() ? `${notes.trimEnd()}\n\n${line}` : line;
  return out.length > MAX_TASK_NOTES ? out.slice(out.length - MAX_TASK_NOTES) : out;
}
