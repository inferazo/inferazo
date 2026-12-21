/**
 * The Library: ready-made bots, skills and routines an office installs with one click, and the bot file format
 * offices use to move bots between installs.
 *
 * Three kinds of source:
 *   - Inferazo: this catalog, in code and signed (library-signature.ts). An item whose content no longer matches
 *     the signed digest, or a catalog whose signature does not verify, is shown as unverified and cannot be
 *     installed as an Inferazo item.
 *   - Workspace: a bot someone shared as a template (library_items); others see it once an admin approves it.
 *   - Community: a bot file or skill an admin imported by URL; always labelled unverified.
 *
 * Installing copies the item into the workspace: a new bot (its routines paused), its own skills, nothing else.
 * Connectors are never created by an install: the preview says which apps the bot would need, and an admin allows
 * them per bot on the Apps page.
 */
import { createHash, createPublicKey, verify } from "node:crypto";
import { parseSkillMd } from "./skills";
import { BUILTIN_SKILLS } from "./skills-builtin";

/** Routine templates live in the Routines gallery (apps/web/lib/routine-templates.ts); the Library lists them. */
export type LibraryKind = "bot" | "skill" | "routine";

export interface TemplateSkill {
  name: string;
  description: string;
  /** Whole SKILL.md. */
  body: string;
  files?: { path: string; b64: string; size: number }[];
}

export interface TemplateRoutine {
  name: string;
  /** 5-field cron in the installer's time zone. */
  cron: string;
  instructions: string;
}

/** What a bot template (and a bot file) holds. Never keys, connector ids or people. */
export interface BotTemplate {
  name: string;
  instructions: string;
  /** Effects that wait for a person, on top of send, submit, buy and delete. */
  approvalEffects?: string[];
  sendCapPerDay?: number;
  maxMinutes?: number;
  maxToolCalls?: number;
  avatar?: { color: string; glyph: string } | null;
  /** Built-in skills this bot is meant to use (they are on by default; listed for the preview). */
  builtinSkills?: string[];
  /** Skills that come with the bot (installed as its own). */
  skills?: TemplateSkill[];
  /** Routines that come with it, installed paused. */
  routines?: TemplateRoutine[];
  /** Kinds of app the bot works with (catalog ids, e.g. "mail", "calendar", "files"), for the preview. */
  needs?: string[];
}

export interface LibraryItem {
  /** Stable id: "inferazo:<kind>:<slug>" for the catalog. */
  id: string;
  kind: LibraryKind;
  name: string;
  description: string;
  category: string;
  bot?: BotTemplate;
  skill?: TemplateSkill;
  routine?: TemplateRoutine;
}

const skillMd = (name: string, description: string, steps: string) =>
  `---\nname: ${name}\ndescription: "${description.replace(/"/g, '\\"')}"\nlicense: Apache-2.0\n---\n\n${steps.trim()}\n`;
const tskill = (name: string, description: string, steps: string): TemplateSkill => ({
  name,
  description,
  body: skillMd(name, description, steps),
});

const REFERRAL = tskill(
  "referral-letter",
  "Write a referral letter from a clinician to a specialist with the reason, history, medicines and what is asked. Use when asked to refer a patient.",
  `# Referral letter
1. Gather: patient name and date of birth, referring clinician, specialist or service, reason, relevant history, current medicines and allergies, recent results, urgency.
2. Write: reason for referral in the first sentence; then history, examination and results; then what you are asking the specialist to do.
3. Mark urgency plainly (routine, soon, urgent) and say why.
4. List enclosures (results, imaging reports).
Never invent clinical details; leave [to confirm] where something is missing. A clinician signs every letter.`,
);
const ENGAGEMENT = tskill(
  "engagement-letter",
  "Draft a client engagement letter: scope of work, fees, who does the work, responsibilities, limits and how to end it. Use when taking on a new client or matter.",
  `# Engagement letter
1. Collect: client and contact, matter or service, scope (included and excluded), fee basis and estimate, staff, start date, the firm's standard terms document.
2. Write sections: Scope · Fees and billing · Who will work on it · Your responsibilities · Our responsibilities · Limits (liability as set in the firm's terms) · Ending the engagement · Complaints.
3. Quote the firm's standard terms from the workspace documents; do not write new legal terms.
4. End with how to accept (sign and return).
Mark anything not in the firm's documents as [partner to confirm].`,
);
const MONTH_END = tskill(
  "month-end-close",
  "Run the month-end close checklist: bank reconciliation, unpaid invoices, accruals, payroll, VAT, and a short report of what is left. Use at the end of each month.",
  `# Month-end close
Checklist (mark each done, not done, or not applicable, with a note):
1. Bank accounts reconciled to statements.
2. Sales invoices raised for all work done; overdue invoices listed with days late.
3. Supplier invoices entered; statements checked.
4. Accruals and prepayments listed.
5. Payroll and deductions posted.
6. VAT or sales tax: figures for the return, and its due date.
7. Fixed assets and depreciation.
Report: what is finished, what is open, who owns each open item, and the deadline.`,
);
const TENANT_NOTICE = tskill(
  "tenant-notice",
  "Write a notice to a tenant or landlord (rent change, repairs, access, end of lease) with the dates and references the lease requires. Use for property letters.",
  `# Tenant or landlord notice
1. Find the lease in the documents; note the notice period and how notices must be served.
2. State the property, the lease date, the notice in one sentence, the date it takes effect, and the clause it relies on.
3. Give contact details and what the recipient should do.
Never shorten a notice period the lease sets. Mark legal points [to check with the lawyer].`,
);

export const LIBRARY_CATALOG_VERSION = "2026.12.1";

export const INFERAZO_LIBRARY: LibraryItem[] = [
  {
    id: "inferazo:bot:front-desk",
    kind: "bot",
    name: "Front Desk",
    category: "Clinics",
    description:
      "Answers patient emails, drafts replies and referral letters, and sends a morning summary of the inbox.",
    bot: {
      name: "Front Desk",
      instructions:
        "You help a clinic's front desk. Draft replies to patient emails (appointments, directions, prices from our documents). Never give medical advice: say a clinician will reply. Draft referral letters for a clinician to check. Keep patient details out of anything sent outside.",
      builtinSkills: ["client-email", "complaint-reply", "email-thread-summary"],
      skills: [REFERRAL],
      routines: [
        {
          name: "Morning inbox summary",
          cron: "0 8 * * 1-5",
          instructions:
            "Summarise new patient emails since yesterday: who, what they need, and which need a clinician.",
        },
      ],
      needs: ["mail", "calendar"],
      avatar: { color: "#0e7490", glyph: "FD" },
    },
  },
  {
    id: "inferazo:bot:accounts-assistant",
    kind: "bot",
    name: "Accounts Assistant",
    category: "Finance",
    description:
      "Chases overdue invoices, compares supplier quotes, summarises expenses and runs the month-end checklist.",
    bot: {
      name: "Accounts Assistant",
      instructions:
        "You help the office's accounts. Use the invoices, statements and spreadsheets in the workspace. Draft payment reminders; never send money or change bank details. Flag anything that looks like invoice fraud.",
      builtinSkills: ["invoice-follow-up", "supplier-quote-compare", "expense-summary", "data-to-table"],
      skills: [MONTH_END],
      routines: [
        {
          name: "Overdue invoices every Monday",
          cron: "0 9 * * 1",
          instructions:
            "List invoices more than 14 days overdue with client, amount and days late, and draft the reminders.",
        },
      ],
      needs: ["mail", "files"],
      avatar: { color: "#15803d", glyph: "AA" },
    },
  },
  {
    id: "inferazo:bot:office-manager",
    kind: "bot",
    name: "Office Manager",
    category: "Operations",
    description: "Writes minutes and action lists, prepares onboarding for new staff and sends a Friday status report.",
    bot: {
      name: "Office Manager",
      instructions:
        "You keep the office running: minutes, action items, onboarding plans and weekly status reports. Ask for missing names and dates instead of guessing.",
      builtinSkills: ["meeting-minutes", "action-items", "weekly-status-report", "new-staff-onboarding"],
      routines: [
        {
          name: "Friday status report",
          cron: "0 15 * * 5",
          instructions: "Write this week's status report from the week's room messages, routines and documents.",
        },
      ],
      needs: ["mail", "calendar"],
      avatar: { color: "#7c3aed", glyph: "OM" },
    },
  },
  {
    id: "inferazo:bot:legal-assistant",
    kind: "bot",
    name: "Legal Assistant",
    category: "Law firms",
    description:
      "Summarises contracts, compares versions, drafts engagement letters and formal letters for a lawyer to check.",
    bot: {
      name: "Legal Assistant",
      instructions:
        "You support lawyers. Summarise and compare documents with clause references, and draft letters for a lawyer to check. Never give legal advice to clients and never send anything yourself.",
      builtinSkills: ["contract-summary", "document-compare", "formal-letter"],
      skills: [ENGAGEMENT, TENANT_NOTICE],
      needs: ["files"],
      avatar: { color: "#b45309", glyph: "LA" },
    },
  },
  {
    id: "inferazo:bot:hr-helper",
    kind: "bot",
    name: "HR Helper",
    category: "People",
    description:
      "Answers staff questions from your policies, writes job descriptions and prepares interview questions.",
    bot: {
      name: "HR Helper",
      instructions:
        "You answer staff questions only from the office's own policies and handbook, with citations, and help with hiring documents. Sensitive matters go to HR.",
      builtinSkills: ["policy-qa", "job-description", "interview-questions", "new-staff-onboarding"],
      avatar: { color: "#be185d", glyph: "HR" },
    },
  },
  {
    id: "inferazo:bot:research-assistant",
    kind: "bot",
    name: "Research Assistant",
    category: "Research",
    description: "Writes research briefs, report outlines and slide plans from your documents.",
    bot: {
      name: "Research Assistant",
      instructions:
        "You research questions from the workspace documents and write briefs, report outlines and slide plans. Cite every fact.",
      builtinSkills: ["research-brief", "report-outline", "slides-outline"],
      avatar: { color: "#1d4ed8", glyph: "RA" },
    },
  },
  {
    id: "inferazo:skill:referral-letter",
    kind: "skill",
    name: REFERRAL.name,
    category: "Clinics",
    description: REFERRAL.description,
    skill: REFERRAL,
  },
  {
    id: "inferazo:skill:engagement-letter",
    kind: "skill",
    name: ENGAGEMENT.name,
    category: "Law firms",
    description: ENGAGEMENT.description,
    skill: ENGAGEMENT,
  },
  {
    id: "inferazo:skill:month-end-close",
    kind: "skill",
    name: MONTH_END.name,
    category: "Finance",
    description: MONTH_END.description,
    skill: MONTH_END,
  },
  {
    id: "inferazo:skill:tenant-notice",
    kind: "skill",
    name: TENANT_NOTICE.name,
    category: "Property",
    description: TENANT_NOTICE.description,
    skill: TENANT_NOTICE,
  },
];

// ---------- signatures ----------

/** JSON with sorted keys, so the same content always hashes the same. */
export function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object")
    return `{${Object.keys(v as Record<string, unknown>)
      .filter((k) => (v as Record<string, unknown>)[k] !== undefined)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonical((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  return JSON.stringify(v);
}

export const digestOf = (v: unknown) => `sha256:${createHash("sha256").update(canonical(v)).digest("hex")}`;

export interface LibraryManifest {
  product: "inferazo-library";
  version: string;
  /** item id (and "builtin-skill:<name>") -> digest of its content */
  items: Record<string, string>;
}

export interface SignedManifest {
  manifest: LibraryManifest;
  keyId: string;
  /** base64 Ed25519 over canonical(manifest) */
  signature: string;
}

/** What is signed: every catalog item and every built-in skill. */
export function libraryManifest(
  items: LibraryItem[] = INFERAZO_LIBRARY,
  builtins = BUILTIN_SKILLS,
  version = LIBRARY_CATALOG_VERSION,
): LibraryManifest {
  const out: Record<string, string> = {};
  for (const i of items) out[i.id] = digestOf(i);
  for (const b of builtins) out[`builtin-skill:${b.name}`] = digestOf({ body: b.body, files: b.files });
  return { product: "inferazo-library", version, items: out };
}

/** Ed25519 public keys trusted for the library (PEM). The private key is kept offline by Inferazo. */
export const LIBRARY_KEYS: Record<string, string> = {
  "inferazo-library-2026": `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAWYvCysRLr7diGk63w3WRBpM1yKhUkgjUggMLf+6GDdU=
-----END PUBLIC KEY-----
`,
};

export type LibraryVerdict = { ok: true; verified: Set<string> } | { ok: false; reason: string; verified: Set<string> };

/**
 * Check the signed manifest and which items still match it. An item is verified when the signature is good and
 * its content's digest equals the signed one.
 */
export function verifyLibrary(
  signed: SignedManifest | null,
  items: LibraryItem[] = INFERAZO_LIBRARY,
  builtins = BUILTIN_SKILLS,
  keys: Record<string, string> = LIBRARY_KEYS,
): LibraryVerdict {
  const none = new Set<string>();
  if (!signed?.manifest || typeof signed.signature !== "string")
    return { ok: false, reason: "not signed", verified: none };
  const pem = keys[signed.keyId];
  if (!pem) return { ok: false, reason: `unknown key ${String(signed.keyId).slice(0, 60)}`, verified: none };
  let good = false;
  try {
    const key = createPublicKey(pem);
    good =
      key.asymmetricKeyType === "ed25519" &&
      verify(null, Buffer.from(canonical(signed.manifest)), key, Buffer.from(signed.signature, "base64"));
  } catch {
    good = false;
  }
  if (!good) return { ok: false, reason: "the signature does not match", verified: none };
  const now = libraryManifest(items, builtins, signed.manifest.version);
  const verified = new Set(Object.keys(now.items).filter((k) => signed.manifest.items[k] === now.items[k]));
  return { ok: true, verified };
}

// ---------- bot files ----------

export const BOT_FILE_FORMAT = "inferazo.bot/1";

export interface BotFile {
  format: typeof BOT_FILE_FORMAT;
  exportedAt: string;
  bot: BotTemplate;
}

const str = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : "");
const num = (v: unknown, lo: number, hi: number) =>
  typeof v === "number" && Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.round(v))) : undefined;

/** Check and tidy a bot template from outside (a file, a URL, a shared item). Throws with the reason. */
export function cleanTemplate(raw: unknown): BotTemplate {
  const b = (raw ?? {}) as Record<string, unknown>;
  const name = str(b.name, 80).trim();
  const instructions = str(b.instructions, 20_000).trim();
  if (!name) throw new Error("The bot has no name");
  if (!instructions) throw new Error("The bot has no instructions");
  const skills = (Array.isArray(b.skills) ? b.skills : []).slice(0, 40).map((s: any) => {
    const body = str(s?.body, 64 * 1024);
    const p = parseSkillMd(body);
    return {
      name: p.name,
      description: p.description,
      body,
      files: (Array.isArray(s?.files) ? s.files : [])
        .slice(0, 60)
        .map((f: any) => ({ path: str(f?.path, 300), b64: str(f?.b64, 800_000), size: Number(f?.size) || 0 })),
    };
  });
  const routines = (Array.isArray(b.routines) ? b.routines : []).slice(0, 20).map((r: any) => ({
    name: str(r?.name, 120).trim() || "Routine",
    cron: str(r?.cron, 100).trim(),
    instructions: str(r?.instructions, 8000).trim(),
  }));
  const av = b.avatar as { color?: unknown; glyph?: unknown } | null | undefined;
  return {
    name,
    instructions,
    approvalEffects: (Array.isArray(b.approvalEffects) ? b.approvalEffects : [])
      .map(String)
      .filter((e) => ["write", "send", "submit", "buy", "delete"].includes(e)),
    sendCapPerDay: num(b.sendCapPerDay, 0, 500),
    maxMinutes: num(b.maxMinutes, 1, 60),
    maxToolCalls: num(b.maxToolCalls, 1, 200),
    avatar:
      av && typeof av.color === "string" && /^#[0-9a-f]{6}$/i.test(av.color) && typeof av.glyph === "string"
        ? { color: av.color, glyph: av.glyph.slice(0, 2) }
        : null,
    builtinSkills: (Array.isArray(b.builtinSkills) ? b.builtinSkills : []).map((x) => str(x, 64)).filter(Boolean),
    skills,
    routines,
    needs: (Array.isArray(b.needs) ? b.needs : [])
      .map((x) => str(x, 40))
      .filter(Boolean)
      .slice(0, 20),
  };
}

/**
 * Read a bot file: our own format, or a Claude Code subagent file (Markdown with name/description front matter and
 * the system prompt as the body; documented at docs.claude.com, "Subagents"). Other assistants' exports are not
 * read: their formats are not documented.
 */
export function parseBotFile(text: string): { bot: BotTemplate; from: "inferazo" | "claude_code_agent" } {
  const t = text.replace(/^\uFEFF/, "").trim();
  if (t.startsWith("{")) {
    let j: any;
    try {
      j = JSON.parse(t);
    } catch {
      throw new Error("Not a readable bot file (bad JSON)");
    }
    if (j?.format !== BOT_FILE_FORMAT) throw new Error(`Not an Inferazo bot file (format must be ${BOT_FILE_FORMAT})`);
    return { bot: cleanTemplate(j.bot), from: "inferazo" };
  }
  if (t.startsWith("---")) {
    const m = /^---\n([\s\S]*?)\n---\n?([\s\S]*)$/.exec(t.replace(/\r\n?/g, "\n"));
    if (!m) throw new Error("Not a readable agent file");
    const meta: Record<string, string> = {};
    for (const line of m[1]!.split("\n")) {
      const kv = /^([A-Za-z0-9_-]+):\s*(.*)$/.exec(line);
      if (kv) meta[kv[1]!.toLowerCase()] = kv[2]!.replace(/^["']|["']$/g, "").trim();
    }
    const desc = meta.description ? `${meta.description}\n\n` : "";
    return {
      bot: cleanTemplate({
        name: meta.name?.replace(/[-_]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase()),
        instructions: `${desc}${m[2]!.trim()}`,
      }),
      from: "claude_code_agent",
    };
  }
  throw new Error("Upload an Inferazo bot file (.json) or a Claude Code agent file (.md)");
}
