/**
 * Workflow packs (S.packs): the catalog, in code and versioned. A pack bundles what an office of one kind
 * needs on day one: preset bots, saved prompts, document templates and settings. Installing one applies its
 * settings, stores its prompts, templates and bots as pack_items, and first runs a quick check on this
 * server (the plan: "each pack is tested on your server before it is switched on").
 *
 * Pure data and helpers only (no server imports), so unit tests and client pages can read it.
 */
import { PACK_CREATE_TEMPLATES, type PackTemplateDef } from "@inferazo/create/templates";
import type { RoutineTemplate } from "./routine-templates";

export type PackKind = "core" | "industry";

export interface PackBot {
  name: string;
  job: string;
  schedule: string;
  canReach: string[];
  /** Actions that always wait for a person. */
  needsApproval: string[];
}

export interface PackPrompt {
  name: string;
  text: string;
}

export interface PackTemplate {
  name: string;
  body: string;
}

export interface PackSettings {
  /** Categories Email triage sorts into, set on the triage mailbox's connector. */
  emailCategories?: string[];
  /** Categories the Invoices pack suggests and exports with. */
  invoiceCategories?: string[];
  /** Account code per category for the accounting import file. */
  invoiceAccounts?: Record<string, string>;
  /** Keep question text in the activity log (off for packs that handle patient or client data). */
  logPromptText?: boolean;
  /** File types an agent computer may download that the pack adds (file-types.ts ids), e.g. DICOM for a clinic. */
  computerDownloadTypes?: string[];
}

export interface PackDef {
  id: string;
  version: string;
  name: string;
  kind: PackKind;
  description: string;
  /** Card status line while off, e.g. "connects to your mailbox". */
  offLine: string;
  /** Other packs switched on with this one. */
  includes: string[];
  /** Works without switching on (Document Q&A is Ask itself); the pack only adds its saved prompts. */
  builtIn?: string;
  /** Set when the pack cannot be switched on yet, with the reason. */
  unavailable?: string;
  /** What the quick check runs before the pack is switched on. */
  check: "model" | "invoice_sample";
  bots: PackBot[];
  prompts: PackPrompt[];
  templates: PackTemplate[];
  settings: PackSettings;
  /** Ready-made routines this pack adds to the Routines gallery (apps/web/lib/routine-templates.ts). */
  routines?: Omit<RoutineTemplate, "pack">[];
  /**
   * Site playbooks (SKILL.md text, apps/web/lib/playbooks-catalog.ts), for every bot of the workspace. Real sites
   * ship as drafts ("Draft — not yet verified") until the workspace's own check passes.
   */
  playbooks?: string[];
  /** Ask → Create templates this pack adds (built on the built-in ones: same layouts, their own words). */
  createTemplates?: PackTemplateDef[];
}

/** Email triage's categories when no pack or admin chose others: neutral, for any kind of office. */
export const DEFAULT_EMAIL_CATEGORIES = ["Billing", "New enquiry", "Existing customer", "Support", "Ignore"];

export const CATALOG_VERSION = "2026.12";

import { DEMO_PORTAL, OFFICE_DRAFTS } from "./playbooks-catalog";

const ACCOUNTING_CATEGORIES = [
  "Office supplies",
  "Client hospitality",
  "Utilities",
  "Travel",
  "Software and subscriptions",
  "Professional fees",
  "Rent",
  "Couriers and postage",
];

export const PACKS: PackDef[] = [
  {
    id: "docqa",
    version: "1.0.0",
    name: "Document Q&A with citations",
    kind: "core",
    description:
      "Ask questions over the office's files; every answer cites the passage, and says “not in the documents” when it isn't there.",
    offLine: "Ask over your documents",
    builtIn: "Built into Ask: it already answers from your documents",
    includes: [],
    check: "model",
    bots: [],
    prompts: [
      {
        name: "Summarise with sources",
        text: "Summarise what our documents say about <topic>. Cite every point; say which documents have nothing on it.",
      },
      {
        name: "Find the clause",
        text: "Which clause in <document> covers <subject>? Quote it and give the page.",
      },
    ],
    templates: [],
    settings: {},
  },
  {
    id: "invoices",
    version: "1.0.0",
    name: "Invoice extraction",
    kind: "core",
    description:
      "Invoices and receipts from uploads, a mailbox or a folder: fields read, checked, reviewed by a person and exported for QuickBooks or Xero. Nothing is paid from here.",
    offLine: "Reads invoices from a mailbox or folder",
    includes: [],
    check: "invoice_sample",
    bots: [],
    prompts: [],
    templates: [],
    settings: { invoiceCategories: ACCOUNTING_CATEGORIES.slice(0, 6) },
  },
  {
    id: "scribe",
    version: "1.0.0",
    name: "Clinical notes",
    kind: "core",
    description:
      "Adds the clinical consultation template to Scribe: a SOAP note and a list of medicines and doses for the clinician to check and approve.",
    offLine: "Adds the clinical template to Scribe",
    includes: [],
    check: "model",
    bots: [],
    prompts: [],
    templates: [],
    settings: {},
  },
  {
    id: "email",
    version: "1.0.0",
    name: "Email triage and drafts",
    kind: "core",
    description: "Sorts one shared mailbox and saves draft replies; a person sends every reply.",
    offLine: "Connects to your mailbox",
    includes: [],
    check: "model",
    bots: [],
    prompts: [],
    templates: [],
    settings: { emailCategories: DEFAULT_EMAIL_CATEGORIES },
  },
  {
    id: "demo-portal",
    version: "1.0.0",
    name: "Demo portal playbooks",
    kind: "core",
    description:
      "Three site playbooks for our made-up Northgate office portal (find an invoice, a supplier's phone number, book a room): try agent computers with playbooks that are checked every week.",
    offLine: "Playbooks for the demo portal",
    includes: [],
    check: "model",
    bots: [],
    prompts: [],
    templates: [],
    settings: {},
    playbooks: DEMO_PORTAL,
  },
  {
    id: "marketing",
    version: "1.0.0",
    name: "Marketing",
    kind: "core",
    description:
      "Weekly social posts from your own notes and reports: a carousel template a bot can fill every Monday, and prompts for post copy.",
    offLine: "Weekly carousel, post copy",
    includes: [],
    check: "model",
    bots: [],
    prompts: [
      {
        name: "Post copy for a carousel",
        text: "Write a LinkedIn post (under 120 words, no hashtags beyond two) to go with this carousel. Start with the most useful line, not a greeting:\n<carousel text>",
      },
    ],
    templates: [],
    settings: {},
    createTemplates: PACK_CREATE_TEMPLATES.marketing,
  },
  {
    id: "clinic",
    version: "1.0.0",
    name: "Clinic",
    kind: "industry",
    description:
      "For GP and specialist practices: front-desk mail sorting, patient letters in plain language, referral and SOAP templates. Question text is never kept in the activity log.",
    offLine: "Front desk, letters, referrals",
    includes: ["docqa", "scribe", "email"],
    check: "model",
    bots: [
      {
        name: "Front Desk",
        job: "answers @mentions about opening hours, fees and practice policies from the practice's own documents",
        schedule: "when mentioned in a room",
        canReach: ["Practice policies (read only)"],
        needsApproval: ["send", "submit", "delete"],
      },
      {
        name: "Recall Reminders",
        job: "drafts recall letters for patients due a check-up, from the practice's recall list",
        schedule: "Mondays 08:00",
        canReach: ["Recall list folder (read only)", "mailbox (drafts only)"],
        needsApproval: ["send", "delete"],
      },
    ],
    prompts: [
      {
        name: "Patient letter in plain language",
        text: "Rewrite this note as a letter to the patient in plain language, at a reading age of 12. Keep every dose and date exactly as written:\n<note>",
      },
      {
        name: "Referral letter",
        text: "Draft a referral letter to <specialty> from this consultation note. Include history, examination, medications and the question for the specialist:\n<note>",
      },
    ],
    templates: [
      {
        name: "SOAP note",
        body: "Subjective:\n\nObjective:\n\nAssessment:\n\nPlan:\n\nSafety-netting advice given:\nClinician:            Date:",
      },
      {
        name: "Referral letter",
        body: "Dear Dr <name>,\n\nRe: <patient>, <date of birth>\n\nThank you for seeing this patient with <problem>.\n\nHistory:\nExamination:\nCurrent medications:\nAllergies:\nQuestion:\n\nYours sincerely,",
      },
    ],
    routines: [
      {
        id: "patient-reminder-drafts",
        title: "Patient reminder drafts",
        summary:
          "Mondays: draft recall and appointment reminders for patients due this week, for the front desk to check.",
        category: "Clinic",
        needs: ["files", "mail"],
        trigger: "schedule",
        schedule: { kind: "weekly", days: [1], time: "08:00" },
        deliver: "room",
        instructions:
          "From the recall list, find patients due a check-up or with an appointment this week. Draft a short reminder email for each (no diagnosis or results in the text) as a draft, and list them here.",
        mode: "reads and drafts only",
        bot: {
          name: "Recall Reminders",
          instructions:
            "You draft patient reminder letters in plain language. Never include diagnoses or results. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
      {
        id: "clinic-results-inbox",
        title: "Results inbox sort",
        summary: "Each new email from a lab is flagged for the right clinician, with nothing sent to patients.",
        category: "Clinic",
        needs: ["mail"],
        trigger: "email.new",
        config: { hasAttachment: true },
        deliver: "room",
        instructions:
          "A new email with an attachment arrived. If it is a lab or imaging result, say which patient and which clinician it is for, and whether it looks urgent. Never reply to it.",
        mode: "reads only",
        bot: {
          name: "Front Desk",
          instructions:
            "You help the clinic's front desk sort mail. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
    ],
    settings: {
      emailCategories: ["Appointments", "Prescriptions", "Results", "Billing", "Ignore"],
      logPromptText: false,
      computerDownloadTypes: ["dicom"],
    },
    playbooks: [OFFICE_DRAFTS.formulary, OFFICE_DRAFTS.druglabels],
    createTemplates: PACK_CREATE_TEMPLATES.clinic,
  },
  {
    id: "law",
    version: "1.0.0",
    name: "Law firm",
    kind: "industry",
    description:
      "For small firms: matter-aware mail sorting, court-deadline and research bots, engagement letter and intake templates.",
    offLine: "Matters, deadlines, research",
    includes: ["docqa", "email"],
    check: "model",
    bots: [
      {
        name: "Deadline Watch",
        job: "checks court sites for new filing deadlines in open matters and adds them to the shared calendar",
        schedule: "weekdays 07:00",
        canReach: ["court sites on the allow-list", "calendar (read + add)"],
        needsApproval: ["send", "submit", "delete"],
      },
      {
        name: "Research",
        job: "answers “find out…” requests with sources",
        schedule: "on request",
        canReach: ["web search (SearXNG)", "Firm policies (read only)"],
        needsApproval: ["send", "submit", "buy", "delete"],
      },
    ],
    prompts: [
      {
        name: "Clause summary",
        text: "Summarise the obligations in <clause> of <document> for the client in five bullet points, citing each.",
      },
      {
        name: "Compare two leases",
        text: "Compare notice periods, break clauses, repair duties and rent review in <lease A> and <lease B>. Table, with citations.",
      },
    ],
    templates: [
      {
        name: "Engagement letter",
        body: "Dear <client>,\n\nThank you for instructing <firm> on <matter>.\n\nScope of work:\nWho will act:\nFees and billing:\nComplaints:\n\nPlease sign and return a copy.\n",
      },
      {
        name: "Client intake checklist",
        body: "Client name and contact\nIdentity checked (date, by)\nConflict check (date, result)\nMatter description\nKey dates and limitation\nFunding\n",
      },
    ],
    routines: [
      {
        id: "matter-deadline-check",
        title: "Matter deadline check",
        summary: "Weekdays at 07:00: deadlines, limitation dates and hearings in open matters for the next 14 days.",
        category: "Law",
        needs: ["documents", "calendar"],
        trigger: "schedule",
        schedule: { kind: "weekdays", time: "07:00" },
        deliver: "room",
        instructions:
          "Check open matters for deadlines, limitation dates and hearings in the next 14 days, from our documents and the calendar. Table: matter, what, date, days left, who is responsible. Flag anything missing from the calendar.",
        mode: "reads only",
        bot: {
          name: "Deadline Watch",
          instructions:
            "You keep track of court and matter deadlines. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
      {
        id: "law-weekly-matters",
        title: "Weekly matter status",
        summary: "Fridays: one line per open matter on what happened this week and what is next.",
        category: "Law",
        needs: ["documents", "mail"],
        trigger: "schedule",
        schedule: { kind: "weekly", days: [5], time: "15:00" },
        deliver: "room",
        instructions:
          "For each open matter, one line on what happened this week (documents, emails) and the next step. Mark matters with no activity in 30 days.",
        mode: "reads only",
        bot: {
          name: "Matter Status",
          instructions:
            "You summarise matters for the partners. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
    ],
    settings: {
      emailCategories: ["New client", "Existing matter", "Court", "Billing", "Ignore"],
      logPromptText: false,
    },
    playbooks: [OFFICE_DRAFTS.causelist, OFFICE_DRAFTS.registry],
    createTemplates: PACK_CREATE_TEMPLATES.law,
  },
  {
    id: "accounting",
    version: "1.0.0",
    name: "Accounting practice",
    kind: "industry",
    description:
      "For bookkeepers and accountants: invoice and receipt extraction with expense categories and account codes, client mail sorting, month-end templates.",
    offLine: "Invoices, client mail, month end",
    includes: ["invoices", "docqa", "email"],
    check: "invoice_sample",
    bots: [
      {
        name: "Supplier Admin",
        job: "fills supplier portal forms from approved invoices",
        schedule: "when an invoice is approved",
        canReach: ["2 supplier portals on the allow-list", "Invoices (read only)"],
        needsApproval: ["submit", "send", "buy", "delete"],
      },
      {
        name: "Month-end Checker",
        job: "lists invoices still waiting for review and missing receipts before month end",
        schedule: "last weekday of the month, 16:00",
        canReach: ["Invoices (read only)"],
        needsApproval: ["send", "delete"],
      },
    ],
    prompts: [
      {
        name: "Explain a variance",
        text: "Explain in plain language why <account> is <amount> higher this month than last, using the approved invoices.",
      },
    ],
    templates: [
      {
        name: "Month-end checklist",
        body: "Bank reconciled\nInvoices waiting for review: 0\nReceipts missing\nAccruals posted\nVAT/sales tax return prepared\nReviewed by:            Date:",
      },
      {
        name: "Engagement letter (bookkeeping)",
        body: "Dear <client>,\n\nThis letter sets out the bookkeeping services we will provide from <date>.\n\nServices:\nYour responsibilities:\nFees:\n",
      },
    ],
    routines: [
      {
        id: "overdue-invoice-report",
        title: "Overdue invoice report",
        summary: "Mondays: supplier invoices still waiting for review or payment, oldest first.",
        category: "Accounting",
        needs: ["documents"],
        trigger: "schedule",
        schedule: { kind: "weekly", days: [1], time: "08:00" },
        deliver: "room",
        instructions:
          "List invoices still waiting for review or payment, oldest first: supplier, number, amount, due date, days overdue. End with the total.",
        mode: "reads only",
        bot: {
          name: "Month-end Checker",
          instructions:
            "You keep the books tidy. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
      {
        id: "receipt-chase",
        title: "Missing receipt chase",
        summary: "On the 25th: card payments without a receipt, with a draft request to each client.",
        category: "Accounting",
        needs: ["documents", "mail"],
        trigger: "schedule",
        schedule: { kind: "monthly", day: 25, time: "09:00" },
        deliver: "room",
        instructions:
          "Find payments this month with no matching receipt or invoice. Group them by client and draft one polite email per client asking for the missing receipts. Do not send.",
        mode: "reads and drafts only",
        bot: {
          name: "Month-end Checker",
          instructions:
            "You keep the books tidy. Never send, submit, buy or delete anything: draft it and a person decides.",
        },
      },
    ],
    settings: {
      emailCategories: ["Billing", "New client", "Tax deadlines", "Supplier", "Ignore"],
      invoiceCategories: ACCOUNTING_CATEGORIES,
      invoiceAccounts: {
        "Office supplies": "6100",
        "Client hospitality": "6200",
        Utilities: "6300",
        Travel: "6400",
        "Software and subscriptions": "6500",
        "Professional fees": "6600",
        Rent: "6700",
        "Couriers and postage": "6800",
      },
    },
    playbooks: [OFFICE_DRAFTS.registry, OFFICE_DRAFTS.courier],
  },
];

export function packById(id: string): PackDef | undefined {
  return PACKS.find((p) => p.id === id);
}

/** This pack and every pack it switches on, in install order (dependencies first), without repeats. */
export function installOrder(id: string, seen = new Set<string>()): PackDef[] {
  const p = packById(id);
  if (!p || seen.has(id)) return [];
  seen.add(id);
  return [...p.includes.flatMap((i) => installOrder(i, seen)), p];
}

/** Packs that switch the Invoices pages on. */
export const INVOICE_PACKS = ["invoices", "accounting"];

/**
 * A known invoice for the install check, in the same plain layout the parser returns for a text-layer PDF.
 * Expected fields are checked after extraction.
 */
export const SAMPLE_INVOICE = {
  text: `KILN & CO CATERING
14 Mill Lane, Riverside
Invoice no: KC-2291
Date: 2026-12-09
Due: 2026-12-23
Currency: GBP
Bill to: Harbor Legal
- Lunch platters x 12   180.00
- Coffee service   45.00
- Delivery   35.00
Subtotal: 260.00
Tax 20%: 52.00
Total: 312.00`,
  expect: { invoiceNo: "KC-2291", total: 312, tax: 52 },
};

/**
 * How each pack shows up in the app, for the Packs page: one line saying what it adds and where, the page to go to
 * once it is on, and (industry packs) the one set-up action.
 */
export const PACK_UI: Record<string, { appears: string; go?: [href: string, label: string]; setup?: string }> = {
  docqa: { appears: "Ask with citations: always on", go: ["/ask", "Go to Ask"] },
  invoices: { appears: "Adds the Invoices page", go: ["/packs/invoices", "Go to Invoices"] },
  scribe: { appears: "Adds the Scribe tab in Ask", go: ["/ask/scribe", "Go to Scribe"] },
  email: { appears: "Adds Email triage", go: ["/email", "Go to Email triage"] },
  marketing: { appears: "Adds the Weekly update carousel to Ask → Create", go: ["/ask/create", "Go to Create"] },
  clinic: {
    appears: "Sets the workspace up for a clinic",
    setup: "Set up for a clinic",
    go: ["/ask/scribe", "Go to Scribe"],
  },
  law: {
    appears: "Sets the workspace up for a law firm",
    setup: "Set up for a law firm",
    go: ["/email", "Go to Email triage"],
  },
  "demo-portal": {
    appears: "Adds playbooks in Settings → Bot's computer",
    go: ["/settings/computer", "Go to Bot's computer"],
  },
  accounting: {
    appears: "Sets the workspace up for an accounting practice",
    setup: "Set up for an accounting practice",
    go: ["/packs/invoices", "Go to Invoices"],
  },
};

/** "Turns on Clinical notes and Email triage · 2 bot presets · 3 saved prompts · 2 templates": an industry pack's contents. */
export function whatYouGet(p: PackDef): string[] {
  const n = (k: number, one: string, many: string) => (k === 1 ? `1 ${one}` : `${k} ${many}`);
  const on = p.includes.filter((i) => !packById(i)?.builtIn).map((i) => packById(i)?.name ?? i);
  const out: string[] = [];
  if (on.length) out.push(`Turns on ${on.join(" and ")}`);
  if (p.bots.length)
    out.push(`${n(p.bots.length, "bot preset", "bot presets")}: ${p.bots.map((b) => b.name).join(", ")}`);
  if (p.prompts.length) out.push(n(p.prompts.length, "saved prompt", "saved prompts"));
  if (p.templates.length) out.push(n(p.templates.length, "document template", "document templates"));
  if (p.playbooks?.length)
    out.push(n(p.playbooks.length, "site playbook for agent computers", "site playbooks for agent computers"));
  if (p.createTemplates?.length) out.push(`Create: ${p.createTemplates.map((t) => t.name).join(", ")}`);
  if (Object.keys(p.settings).length) out.push("Settings for this kind of office (listed under Details)");
  return out;
}

/** Asks before switching a pack off; `ask` is the in-page askConfirm in the browser. False means: do nothing. */
export function confirmSwitchOff<T extends boolean | Promise<boolean>>(
  id: string,
  ask: (text: string) => T,
): T | false {
  const text = removeWarning(id);
  return text ? ask(text) : false;
}

/** What happens to data already stored when a pack is removed: shown in the Remove confirmation. */
export function removeWarning(id: string): string {
  const p = packById(id);
  if (!p) return "";
  const parts = [
    `Switch off ${p.name}?`,
    "Its saved prompts, templates and bot presets are deleted, and the settings it applied go back to what they were (unless someone changed them since).",
  ];
  const keeps: Record<string, string> = {
    invoices:
      "Invoices already read, their files and past exports are kept; delete them on the Invoices page if you want them gone.",
    accounting:
      "Invoices already read, their files and past exports are kept; delete them on the Invoices page if you want them gone.",
    scribe: "Notes already written are kept; recordings are still deleted 7 days after they were made.",
    clinic: "Notes and documents already stored are kept.",
    email: "The mailbox connection and drafts already saved in the mailbox are kept; its sorting categories go back.",
    law: "Documents and drafts already stored are kept; the mailbox's sorting categories go back.",
    docqa: "Your documents and chats are kept; Ask keeps working.",
  };
  parts.push(keeps[p.id] ?? "Documents and records already stored are kept.");
  if (p.includes.length) {
    parts.push(`Packs it switched on (${p.includes.map((i) => packById(i)?.name ?? i).join(", ")}) stay on.`);
  }
  return parts.join(" ");
}
