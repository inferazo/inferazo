/**
 * Ready-made routines (the Routines page's template gallery). Each card says what the routine does, what it needs
 * (connected mailbox, calendar, drive, documents, a web page, Create), when it runs and what it may do. Using one
 * creates a bot (or adds to an existing bot) and a routine that is PAUSED until a person switches it on.
 *
 * Packs register more templates through PackDef.routines (apps/web/lib/packs.ts); those show with their pack's name
 * and can be used once the pack is switched on.
 *
 * Pure data and helpers only (no server imports), so client pages and unit tests can read it.
 */
import type { ScheduleSpec } from "@inferazo/bots/schedule";
import { PACKS } from "./packs";

/** What a template needs before it can run. */
export type RoutineNeed = "mail" | "calendar" | "files" | "documents" | "web" | "create";

export const NEED_LABELS: Record<RoutineNeed, string> = {
  mail: "A connected mailbox",
  calendar: "A connected calendar",
  files: "A connected drive or folder",
  documents: "Workspace documents",
  web: "A web page to watch",
  create: "Create (pictures and carousels)",
};

/** Connector kinds that satisfy each need ("documents" is built in; "web" and "create" need no connector). */
export const NEED_KINDS: Partial<Record<RoutineNeed, string[]>> = {
  mail: ["imap", "gmail", "outlook_mail"],
  calendar: ["google_calendar", "outlook_calendar"],
  files: ["local_files", "google_drive", "onedrive"],
};

/** What the routine's bot may do, shown as a tag on the card and on each routine row. */
export type RoutineMode = "reads only" | "reads and drafts only";

export interface RoutineTemplate {
  id: string;
  title: string;
  /** One or two sentences: what it does. */
  summary: string;
  category: "Daily" | "Inbox" | "Reports" | "Watch" | "Meetings" | "Money" | "Social" | "Clinic" | "Law" | "Accounting";
  needs: RoutineNeed[];
  trigger: "schedule" | "email.new" | "document.new" | "watch.folder" | "watch.url";
  /** For schedule templates. */
  schedule?: ScheduleSpec;
  /** Trigger settings that are the same for everyone (filters, check interval). */
  config?: Record<string, unknown>;
  deliver: "room" | "email_draft" | "none";
  /** What the routine asks the bot to do each time. */
  instructions: string;
  mode: RoutineMode;
  /** The bot a template creates when no existing bot is picked. */
  bot: { name: string; instructions: string };
  /** Asked when the template is used, e.g. the page to watch (goes into config.url). */
  ask?: { key: "url"; label: string; placeholder: string }[];
  /** Registered by this pack; usable once the pack is switched on. */
  pack?: string;
}

const at = (time: string): ScheduleSpec => ({ kind: "weekdays", time });
const weekly = (day: number, time: string): ScheduleSpec => ({ kind: "weekly", days: [day], time });

const READER = (job: string) =>
  `${job} Use only what you can read through your tools; say plainly when something is missing. Never send, submit, buy or delete anything: draft it and a person decides.`;

/** The core gallery: works for any office. */
export const CORE_TEMPLATES: RoutineTemplate[] = [
  {
    id: "morning-briefing",
    title: "Morning briefing",
    summary: "Each weekday morning: today's meetings, the emails that need an answer, and anything due today.",
    category: "Daily",
    needs: ["mail", "calendar"],
    trigger: "schedule",
    schedule: at("07:30"),
    deliver: "room",
    instructions:
      "Write my morning briefing: today's calendar (times, who, what to prepare), the unread emails from the last day that need an answer (sender, one line each, most urgent first), and anything due today. Keep it under 200 words.",
    mode: "reads only",
    bot: { name: "Briefing", instructions: READER("You write short, plain morning briefings for a busy office.") },
  },
  {
    id: "inbox-triage",
    title: "Inbox triage with draft replies",
    summary:
      "Each new email is sorted (urgent, reply, FYI, ignore) and routine ones get a draft reply to check and send.",
    category: "Inbox",
    needs: ["mail", "documents"],
    trigger: "email.new",
    deliver: "email_draft",
    instructions:
      "Sort this email as urgent, needs a reply, FYI or ignore. If it needs a reply and the answer is in our documents, draft a short, polite reply in our usual tone. If you are not sure, write the draft as a question to the sender instead of guessing.",
    mode: "reads and drafts only",
    bot: {
      name: "Inbox Triage",
      instructions: READER("You sort incoming email and draft replies for a person to check."),
    },
  },
  {
    id: "weekly-report-docs",
    title: "Weekly report from documents",
    summary: "Fridays: a one-page summary of what changed in the workspace's documents this week.",
    category: "Reports",
    needs: ["documents"],
    trigger: "schedule",
    schedule: weekly(5, "16:00"),
    deliver: "room",
    instructions:
      "Write this week's report from the workspace documents: what was added or changed, decisions recorded, open questions and next steps. One page, with the document name next to each point.",
    mode: "reads only",
    bot: {
      name: "Weekly Report",
      instructions: READER("You write clear weekly reports from the office's own documents."),
    },
  },
  {
    id: "topic-watch",
    title: "Topic watch",
    summary: "Watches a news or search page for a topic and tells you what is new, in a few lines.",
    category: "Watch",
    needs: ["web"],
    trigger: "watch.url",
    config: { everyMinutes: 360 },
    deliver: "room",
    instructions:
      "The page changed. Say in up to five bullet points what is new about the topic, with the headline and link for each, and why it may matter to us. Ignore ads and layout changes.",
    mode: "reads only",
    bot: {
      name: "Topic Watch",
      instructions: READER("You watch pages for news on a topic and report only what is new."),
    },
    ask: [{ key: "url", label: "Page to watch (a news or search results page)", placeholder: "https://…" }],
  },
  {
    id: "competitor-watch",
    title: "Competitor watch",
    summary: "Watches a competitor's pricing or news page and reports what changed.",
    category: "Watch",
    needs: ["web"],
    trigger: "watch.url",
    config: { everyMinutes: 720 },
    deliver: "room",
    instructions:
      "The competitor's page changed. Say what changed (prices, plans, products, announcements) in plain words, old versus new where you can, and one line on what it could mean for us.",
    mode: "reads only",
    bot: { name: "Competitor Watch", instructions: READER("You track competitors' public pages and report changes.") },
    ask: [{ key: "url", label: "Competitor page to watch", placeholder: "https://competitor.example/pricing" }],
  },
  {
    id: "meeting-prep",
    title: "Meeting prep from calendar",
    summary: "Each weekday: a short brief for every meeting today, with the last emails and documents about it.",
    category: "Meetings",
    needs: ["calendar", "mail", "documents"],
    trigger: "schedule",
    schedule: at("07:00"),
    deliver: "room",
    instructions:
      "For each meeting on today's calendar: who is coming, the last emails with them, related documents, and three questions or points to raise. Skip internal stand-ups.",
    mode: "reads only",
    bot: { name: "Meeting Prep", instructions: READER("You prepare short meeting briefs.") },
  },
  {
    id: "invoice-follow-up",
    title: "Invoice follow-up",
    summary: "Tuesdays: lists unpaid invoices past their due date and drafts a polite reminder for each.",
    category: "Money",
    needs: ["mail", "documents"],
    trigger: "schedule",
    schedule: weekly(2, "09:00"),
    deliver: "room",
    instructions:
      "Find invoices we sent that are past their due date and not marked paid. List them (client, number, amount, days overdue) and draft a polite reminder email for each as a draft. Do not send.",
    mode: "reads and drafts only",
    bot: { name: "Collections", instructions: READER("You chase unpaid invoices politely.") },
  },
  {
    id: "end-of-day",
    title: "End-of-day summary",
    summary:
      "Weekdays at 17:30: what came in today, what is still waiting for an answer, and tomorrow's first meetings.",
    category: "Daily",
    needs: ["mail", "calendar"],
    trigger: "schedule",
    schedule: at("17:30"),
    deliver: "room",
    instructions:
      "Summarise today: important emails received, those still without an answer, and tomorrow's first three meetings. Under 150 words.",
    mode: "reads only",
    bot: { name: "Briefing", instructions: READER("You write short, plain briefings for a busy office.") },
  },
  {
    id: "unanswered-email",
    title: "Unanswered email check",
    summary: "Weekdays at 15:00: emails older than two days with no reply, with a draft answer for each.",
    category: "Inbox",
    needs: ["mail"],
    trigger: "schedule",
    schedule: at("15:00"),
    deliver: "room",
    instructions:
      "List emails from outside the office that arrived more than two days ago and have no reply. For each, draft a short answer or holding reply as a draft. Do not send.",
    mode: "reads and drafts only",
    bot: {
      name: "Inbox Triage",
      instructions: READER("You sort incoming email and draft replies for a person to check."),
    },
  },
  {
    id: "new-document-summary",
    title: "New document summary",
    summary: "When a document is added, a five-line summary with dates, amounts and names to act on.",
    category: "Reports",
    needs: ["documents"],
    trigger: "document.new",
    deliver: "room",
    instructions:
      "Summarise the new document in five lines: what it is, who it is from or about, dates and deadlines, amounts, and anything someone must do.",
    mode: "reads only",
    bot: { name: "Document Desk", instructions: READER("You summarise new documents for the team.") },
  },
  {
    id: "new-files-intake",
    title: "New files in a shared folder",
    summary: "When a file lands in a watched folder, says what it is and who should look at it.",
    category: "Reports",
    needs: ["files"],
    trigger: "watch.folder",
    deliver: "room",
    instructions:
      "A file was added or changed. Say what it is in one line, the key dates or amounts in it, and who in the team should look at it.",
    mode: "reads only",
    bot: { name: "Document Desk", instructions: READER("You summarise new documents for the team.") },
  },
  {
    id: "weekly-review",
    title: "Weekly review",
    summary: "Fridays at 17:00: the week's meetings and documents, what got done and what carries over.",
    category: "Reports",
    needs: ["calendar", "documents"],
    trigger: "schedule",
    schedule: weekly(5, "17:00"),
    deliver: "room",
    instructions:
      "Write the week's review: meetings held, decisions, documents added, what carries over to next week. Bullet points, under 250 words.",
    mode: "reads only",
    bot: {
      name: "Weekly Report",
      instructions: READER("You write clear weekly reports from the office's own documents."),
    },
  },
  {
    id: "contract-renewals",
    title: "Contract renewal watch",
    summary: "On the 1st of each month: contracts and subscriptions that renew or end in the next 60 days.",
    category: "Money",
    needs: ["documents"],
    trigger: "schedule",
    schedule: { kind: "monthly", day: 1, time: "09:00" },
    deliver: "room",
    instructions:
      "Find contracts, leases and subscriptions in our documents that renew, end or need notice in the next 60 days. Table: name, date, notice period, cost, document.",
    mode: "reads only",
    bot: { name: "Contracts", instructions: READER("You keep track of contract dates.") },
  },
  {
    id: "tomorrow-check",
    title: "Tomorrow's schedule check",
    summary: "Weekdays at 16:00: tomorrow's meetings, clashes, missing rooms or links, and early starts.",
    category: "Meetings",
    needs: ["calendar"],
    trigger: "schedule",
    schedule: at("16:00"),
    deliver: "room",
    instructions:
      "Look at tomorrow's calendar: list the meetings, flag overlaps, meetings without a place or video link, and anything before 08:30.",
    mode: "reads only",
    bot: { name: "Meeting Prep", instructions: READER("You prepare short meeting briefs.") },
  },
  {
    id: "daily-planner",
    title: "Daily planner",
    summary: "Weekdays at 08:00: a plan for the day around your meetings, with focus blocks and to-dos.",
    category: "Daily",
    needs: ["calendar", "mail"],
    trigger: "schedule",
    schedule: at("08:00"),
    deliver: "room",
    instructions:
      "Plan my day: the fixed meetings, two focus blocks in the free time, and the three most important to-dos from my email. Short list.",
    mode: "reads only",
    bot: { name: "Briefing", instructions: READER("You write short, plain briefings for a busy office.") },
  },
  {
    id: "industry-news",
    title: "Industry news digest",
    summary: "Watches an industry news page and sends a short digest when it changes.",
    category: "Watch",
    needs: ["web"],
    trigger: "watch.url",
    config: { everyMinutes: 1440 },
    deliver: "room",
    instructions:
      "The news page changed. Give a digest of the new stories that matter to an office like ours: headline, one line, link. At most six.",
    mode: "reads only",
    bot: {
      name: "Topic Watch",
      instructions: READER("You watch pages for news on a topic and report only what is new."),
    },
    ask: [{ key: "url", label: "News page to watch", placeholder: "https://…" }],
  },
  {
    id: "month-end-checklist",
    title: "Month-end checklist",
    summary: "On the 28th: what is still open before month end (unpaid bills, missing receipts, unsent invoices).",
    category: "Money",
    needs: ["documents", "mail"],
    trigger: "schedule",
    schedule: { kind: "monthly", day: 28, time: "09:00" },
    deliver: "room",
    instructions:
      "Before month end, list what is still open: bills not paid, receipts missing, invoices not yet sent, and reconciliations not done, with where you found each.",
    mode: "reads only",
    bot: { name: "Month End", instructions: READER("You help close the month.") },
  },
  {
    id: "social-carousel",
    title: "Social carousel every Monday",
    summary: "Mondays: a five-slide carousel from last week's news or posts, ready to review before posting.",
    category: "Social",
    needs: ["documents", "create"],
    trigger: "schedule",
    schedule: weekly(1, "09:00"),
    deliver: "room",
    instructions:
      "Make a five-slide social carousel from last week's highlights in our documents: a title slide, three points with one picture each, and a closing slide. Save it for review; do not post.",
    mode: "reads and drafts only",
    bot: { name: "Social", instructions: READER("You make social posts and carousels for review.") },
  },
];

/** Every template: the core gallery plus each pack's (tagged with the pack). */
export function allTemplates(): RoutineTemplate[] {
  return [...CORE_TEMPLATES, ...PACKS.flatMap((p) => (p.routines ?? []).map((t) => ({ ...t, pack: p.id })))];
}

export function templateById(id: string): RoutineTemplate | undefined {
  return allTemplates().find((t) => t.id === id);
}

export interface TemplateAvailability {
  ok: boolean;
  /** Needs that are met / missing, for the card. */
  met: RoutineNeed[];
  missing: RoutineNeed[];
  /** Why it cannot be used yet (pack off, Create not available, a connector missing). */
  reason?: string;
}

/**
 * Whether a template can be used now. `kinds` are the workspace's ready connector kinds, `packs` the switched-on
 * packs, `createReady` whether Create exists in this install.
 */
export function availability(
  t: RoutineTemplate,
  env: { kinds: string[]; packs: string[]; createReady: boolean; packName?: (id: string) => string },
): TemplateAvailability {
  const met: RoutineNeed[] = [];
  const missing: RoutineNeed[] = [];
  for (const n of t.needs) {
    const kinds = NEED_KINDS[n];
    const ok = kinds ? kinds.some((k) => env.kinds.includes(k)) : n === "create" ? env.createReady : true;
    (ok ? met : missing).push(n);
  }
  let reason: string | undefined;
  if (t.pack && !env.packs.includes(t.pack)) reason = `Switch on the ${env.packName?.(t.pack) ?? t.pack} pack first`;
  else if (missing.includes("create")) reason = "Needs Create, which is not on this server yet";
  // The trigger itself must have its connector; other needs only make the answer poorer, so they warn.
  else if (t.trigger === "email.new" && missing.includes("mail")) reason = "Connect a mailbox first (Connectors)";
  else if (t.trigger === "watch.folder" && missing.includes("files"))
    reason = "Connect a drive or folder first (Connectors)";
  return { ok: !reason, met, missing, reason };
}

const INSIDE_SCOPES = new Set(["routines", "docs", "tasks"]);

/** The mode tag of a routine: what its bot can do with what it reaches. Sends and deletes always wait for a person. */
export function routineMode(bot: { scopes: Record<string, string> }, routine: { deliver: string }): RoutineMode {
  // Asking for routines, writing Library files/Docs and moving cards on the task board stay inside the workspace
  // (every new bot has them), so they do not make a bot a drafter.
  const writes = Object.entries(bot.scopes ?? {}).some(([k, v]) => v === "read_write" && !INSIDE_SCOPES.has(k));
  return writes || routine.deliver === "email_draft" ? "reads and drafts only" : "reads only";
}
