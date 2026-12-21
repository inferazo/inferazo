/**
 * Scribe note templates and review aids. Pure (no server imports), so the Scribe page can read it too:
 * import from "@inferazo/scribe/templates".
 *
 * Scribe is a built-in feature for any recording (meeting, call, interview, class). The general templates
 * are always offered; packs add industry ones (Clinical notes adds the clinical consultation template,
 * Law firm the legal client interview); a workspace admin can add custom ones (name + instructions).
 *
 * Review: in the 17 Dec 2026 speech-to-text test (faster-whisper small.en, as in the trial) only 69% of
 * drug names and doses came out right, e.g. "148 over 92" → "148 over 192", "below 260" → "at 260",
 * "codeine" → "codon" in an allergy line. So every draft carries a warning to check it against the
 * recording, the transcript sits beside the note with each sentence playable, numbers (and, for the
 * clinical template, likely drug names) are highlighted, and approving needs "I checked this note".
 */
export type TemplateKind = "general" | "clinical";

export interface NoteTemplate {
  /** Stored on each note. Built-ins are fixed words; custom ones are "custom:<id>". */
  id: string;
  name: string;
  /** Short line under the picker. */
  hint: string;
  kind: TemplateKind;
  /** Packs that add this template (any one switched on is enough); none = always offered. */
  packs?: string[];
  /** The note's headings, in order; empty for a custom template (it follows its own instructions). */
  headings: string[];
  /** Custom templates: the admin's instructions. */
  instructions?: string;
}

export const GENERAL_WARNING = "Draft: check names, numbers and decisions against the recording before you share it.";
export const CLINICAL_WARNING = "Draft: check drug names, doses and numbers against the recording before you save.";
export const GENERAL_CONSENT = "Everyone being recorded agreed to it";
export const CLINICAL_CONSENT = "The patient agreed to be recorded";
export const CHECKED_LABEL = "I checked this note";
export const DEFAULT_TEMPLATE = "meeting";

export const TEMPLATES: NoteTemplate[] = [
  {
    id: "meeting",
    name: "General meeting",
    hint: "Summary, decisions, and action items with owners and dates.",
    kind: "general",
    headings: ["Summary", "Decisions", "Action items"],
  },
  {
    id: "client_call",
    name: "Client call",
    hint: "What the client needs, their objections, and next steps.",
    kind: "general",
    headings: ["Summary", "Needs", "Objections", "Next steps"],
  },
  {
    id: "interview",
    name: "Interview",
    hint: "Questions and answers in brief, and an assessment.",
    kind: "general",
    headings: ["Summary", "Questions and answers", "Assessment"],
  },
  {
    id: "lecture",
    name: "Lecture or training",
    hint: "The key points, in order.",
    kind: "general",
    headings: ["Summary", "Key points"],
  },
  {
    id: "clinical",
    name: "Clinical consultation",
    hint: "A SOAP note and a list of medicines and doses.",
    kind: "clinical",
    packs: ["scribe", "clinic"],
    headings: ["Subjective", "Objective", "Assessment", "Plan", "Medicines and doses"],
  },
  {
    id: "legal_interview",
    name: "Legal client interview",
    hint: "Facts, issues, deadlines and a conflicts check.",
    kind: "general",
    packs: ["law"],
    headings: ["Facts", "Issues", "Deadlines", "Conflicts check", "Next steps"],
  },
];

export interface CustomTemplateRow {
  id: string;
  name: string;
  instructions: string;
}

export function customTemplate(r: CustomTemplateRow): NoteTemplate {
  return {
    id: `custom:${r.id}`,
    name: r.name,
    hint: r.instructions.length > 90 ? `${r.instructions.slice(0, 88)}…` : r.instructions,
    kind: "general",
    headings: [],
    instructions: r.instructions,
  };
}

/** The templates this workspace may pick: general ones, those its switched-on packs add, and its custom ones. */
export function availableTemplates(installedPacks: string[], custom: CustomTemplateRow[] = []): NoteTemplate[] {
  const on = new Set(installedPacks);
  return [...TEMPLATES.filter((t) => !t.packs || t.packs.some((p) => on.has(p))), ...custom.map(customTemplate)];
}

/** Any template by id, for showing an existing note (even if its pack was switched off since). */
export function templateById(id: string | null | undefined, custom: CustomTemplateRow[] = []): NoteTemplate {
  const all = [...TEMPLATES, ...custom.map(customTemplate)];
  return (
    all.find((t) => t.id === id) ??
    (id?.startsWith("custom:") ? { ...TEMPLATES[0]!, id, name: "Custom template (removed)" } : TEMPLATES[0]!)
  );
}

export const warningFor = (t: Pick<NoteTemplate, "kind">) =>
  t.kind === "clinical" ? CLINICAL_WARNING : GENERAL_WARNING;
export const consentFor = (t: Pick<NoteTemplate, "kind">) =>
  t.kind === "clinical" ? CLINICAL_CONSENT : GENERAL_CONSENT;

/** System prompt for the general and custom templates (the clinical one keeps the tested SOAP prompt). */
export function templateSystem(t: NoteTemplate): string {
  const base =
    "You write notes from the transcript of a recording (a meeting, call, interview or class). Speaker labels are not available. " +
    "Rules: include only what was said; do not invent names, numbers, dates, decisions or owners. " +
    "Write concise plain English with no preamble.";
  if (t.instructions)
    return `${base}\nStart each section with a line '## <heading>'.\nThe workspace asks for these notes:\n${t.instructions}`;
  return (
    `${base}\nUse exactly these headings, each on its own line starting with '## ': ${t.headings.join(", ")}. ` +
    "If nothing was said for a heading, write 'None mentioned.' " +
    "For action items and next steps give one per line: what, who (if said) and by when (if said)."
  );
}

export interface NoteSection {
  title: string;
  body: string;
}

/**
 * Split the model's text into sections. Known headings match as "## X", "**X**", "X:" lines; for a custom
 * template (no headings) any markdown heading line starts a section.
 */
export function parseSections(text: string, headings: string[]): NoteSection[] {
  const known = new Map(headings.map((h) => [h.toLowerCase(), h]));
  const lines = text.replace(/\r/g, "").split("\n");
  const out: NoteSection[] = [];
  let cur: NoteSection | null = null;
  const pre: string[] = [];
  for (const line of lines) {
    const m = /^\s*(?:#{1,6}\s*)?(?:\*\*|__)?\s*([^*_#:][^*_:]*?)\s*(?:\*\*|__)?\s*:?\s*(?:\*\*|__)?\s*$/.exec(line);
    const md = /^\s*#{1,6}\s+(.+?)\s*#*\s*$/.exec(line);
    const name = m?.[1]?.trim().toLowerCase();
    const title =
      name && known.has(name)
        ? known.get(name)!
        : headings.length === 0 && md
          ? md[1]!.replace(/[*_]/g, "").trim()
          : null;
    if (title) {
      cur = { title, body: "" };
      out.push(cur);
    } else if (cur) cur.body += `${line}\n`;
    else pre.push(line);
  }
  for (const s of out) s.body = s.body.trim();
  if (out.length === 0) return [{ title: "Notes", body: text.trim() }];
  const lead = pre.join("\n").trim();
  if (lead) out[0]!.body = `${lead}\n${out[0]!.body}`.trim();
  return out;
}

// ---- review aids -------------------------------------------------------------------------------

/** Common medicines plus ones the STT test garbled; the suffixes below catch most others. */
const DRUGS = [
  "acetaminophen",
  "albuterol",
  "amlodipine",
  "amoxicillin",
  "apixaban",
  "aspirin",
  "atorvastatin",
  "azithromycin",
  "bisoprolol",
  "candesartan",
  "cetirizine",
  "ciprofloxacin",
  "clopidogrel",
  "co-amoxiclav",
  "codeine",
  "diazepam",
  "diclofenac",
  "doxycycline",
  "fluoxetine",
  "furosemide",
  "gabapentin",
  "hydrochlorothiazide",
  "hydrocortisone",
  "ibuprofen",
  "insulin",
  "lansoprazole",
  "levothyroxine",
  "lisinopril",
  "losartan",
  "metformin",
  "methotrexate",
  "metoprolol",
  "morphine",
  "naproxen",
  "nitrofurantoin",
  "omeprazole",
  "oxycodone",
  "paracetamol",
  "penicillin",
  "prednisolone",
  "prednisone",
  "ramipril",
  "rivaroxaban",
  "salbutamol",
  "sertraline",
  "simvastatin",
  "tramadol",
  "warfarin",
];
const DRUG_SUFFIX =
  /(cillin|mycin|cycline|floxacin|olol|pril|sartan|statin|dipine|azole|prazole|oxetine|aline|pram|tidine|formin|gliptin|gliflozin|codone|profen|parin|xaban|olone|azepam|thiazide|semide|triptan|lukast|tropium|terol)$/i;

export function isLikelyDrug(word: string): boolean {
  const w = word.toLowerCase();
  return DRUGS.includes(w) || (w.length >= 6 && DRUG_SUFFIX.test(w));
}

const NUMBER =
  /\d+(?:[.,]\d+)?(?:\s*(?:\/|over)\s*\d+(?:[.,]\d+)?)?(?:\s*(?:mg|mcg|µg|g|ml|mL|units?|iu|mmol|mmhg|%|bpm|kg))?/gi;
const NUMBER_WORDS =
  /\b(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|fifteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|half)\b/gi;

export type Piece = { text: string; mark?: "number" | "drug" };

/** Split a transcript line into plain text and marked numbers (and likely drug names, when asked). */
export function highlight(text: string, opts: { drugs?: boolean } = { drugs: true }): Piece[] {
  const marks: { s: number; e: number; mark: "number" | "drug" }[] = [];
  for (const re of [NUMBER, NUMBER_WORDS]) {
    re.lastIndex = 0;
    for (let m = re.exec(text); m; m = re.exec(text))
      marks.push({ s: m.index, e: m.index + m[0].length, mark: "number" });
  }
  if (opts.drugs) {
    const word = /[A-Za-z][A-Za-z-]+/g;
    for (let m = word.exec(text); m; m = word.exec(text))
      if (isLikelyDrug(m[0])) marks.push({ s: m.index, e: m.index + m[0].length, mark: "drug" });
  }
  marks.sort((a, b) => a.s - b.s || b.e - a.e);
  const out: Piece[] = [];
  let at = 0;
  for (const m of marks) {
    if (m.s < at) continue;
    if (m.s > at) out.push({ text: text.slice(at, m.s) });
    out.push({ text: text.slice(m.s, m.e), mark: m.mark });
    at = m.e;
  }
  if (at < text.length) out.push({ text: text.slice(at) });
  return out;
}

/** Medicines and doses for the clinical template: each note line naming a medicine or a dose, once. */
export function medicinesList(lines: string): string {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of lines.split(/\n|(?<=\.)\s+/)) {
    const l = raw.replace(/^[\s*•-]+/, "").trim();
    if (!l) continue;
    const named = (l.match(/[A-Za-z][A-Za-z-]+/g) ?? []).some(isLikelyDrug);
    const dose = /\d+(?:\.\d+)?\s?(mg|mcg|µg|ml|units?|iu|puffs?|tablets?)\b/i.test(l);
    if ((named || dose) && !seen.has(l.toLowerCase())) {
      seen.add(l.toLowerCase());
      out.push(`- ${l}`);
    }
  }
  return out.length ? out.join("\n") : "None mentioned.";
}

/** "1:05" style clock for a segment start. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}
