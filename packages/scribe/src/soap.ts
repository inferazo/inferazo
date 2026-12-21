/**
 * SOAP notes from a consultation transcript. The prompt is the one our clinical-scribe test used for
 * every model (FACTS.md "Offline clinical scribe on 2x P40", 16 Dec 2026; scripts/llm.py SOAP_SYSTEM on
 * the test box), at temperature 0. In that test Qwen4 35B-A3B (our default model) kept 98.5% of key facts
 * and passed 21/21 traps from Cohere Transcribe 2 transcripts, Gemma 4 26B 97.7% and fastest (10 s a note);
 * no model named a medication that was never said. Every note still needs a clinician to read it.
 */
import type { SoapNote } from "@inferazo/db";

export const SOAP_SYSTEM =
  "You are a clinical scribe. You will be given the transcript of an outpatient consultation between a doctor and a patient " +
  "(or a parent). Speaker labels are not available. Write the clinical note in SOAP format with exactly these four headings: " +
  "Subjective, Objective, Assessment, Plan.\n" +
  "Rules: include only information stated in the conversation; do not invent findings, vital signs, test results, medications or doses. " +
  "List current medications, and record any medication the patient has stopped as stopped. Record symptoms the patient denies as denied. " +
  "Record allergies. In the Plan, give each medication with dose, frequency and duration, and the follow-up interval. " +
  "Write concise clinical English with no preamble.";

export const soapUser = (transcript: string) => `Transcript:\n\n${transcript}`;

// 4096: a 13-minute recording plus a template note can pass 2048 even without thinking (17 Dec 2026 trial failure).
export const NOTE_MAX_TOKENS = 4096;

const HEADINGS = ["subjective", "objective", "assessment", "plan"] as const;

/** Split the model's text on the four headings ("Subjective:", "**Subjective**", "## Subjective", "S:"). */
export function parseSoap(text: string): SoapNote {
  const out: SoapNote = { subjective: "", objective: "", assessment: "", plan: "" };
  const re =
    /^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*(subjective|objective|assessment(?:[ \t]*(?:&|and)[ \t]*plan)?|plan|s|o|a|p)[ \t]*(?:\*\*|__)?[ \t]*:?[ \t]*(?:\*\*|__)?[ \t]*(.*)$/gim;
  const marks: { key: (typeof HEADINGS)[number]; start: number; end: number; rest: string }[] = [];
  for (const m of text.matchAll(re)) {
    const raw = (m[1] ?? "").toLowerCase();
    // Single letters count only when followed by a colon, to avoid "A patient ..." lines.
    if (raw.length === 1 && !/^[ \t]*(?:#{1,6}[ \t]*)?(?:\*\*|__)?[ \t]*[soap][ \t]*(?:\*\*|__)?[ \t]*:/i.test(m[0]))
      continue;
    const key = (raw.startsWith("assess") ? "assessment" : HEADINGS.find((h) => h.startsWith(raw[0] ?? "")))!;
    marks.push({ key, start: m.index ?? 0, end: (m.index ?? 0) + m[0].length, rest: m[2] ?? "" });
  }
  if (marks.length === 0) {
    out.subjective = text.trim();
    return out;
  }
  marks.forEach((mk, i) => {
    const next = marks[i + 1]?.start ?? text.length;
    const body = `${mk.rest}${text.slice(mk.end, next)}`.trim();
    out[mk.key] = out[mk.key] ? `${out[mk.key]}\n${body}` : body;
  });
  return out;
}

const DOSE = /(\d+(?:\.\d+)?)\s?(mg|mcg|µg|g|ml|mL|units?|iu|IU|puffs?|tablets?)\b/g;

const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/milligrams?/g, "mg")
    .replace(/micrograms?/g, "mcg")
    .replace(/millilit(?:er|re)s?/g, "ml")
    .replace(/(\d)\s+(mg|mcg|ml)\b/g, "$1$2");

/**
 * Lines for the clinician to check (shown as amber "Check" pills): a dose in the note that the
 * transcript never says, or says only once, and any dose the speaker corrected ("250, sorry, 500").
 */
export function checkNote(note: SoapNote, transcript: string): string[] {
  const t = norm(transcript);
  const flags: string[] = [];
  const seen = new Set<string>();
  const all = `${note.subjective}\n${note.objective}\n${note.assessment}\n${note.plan}`;
  for (const m of all.matchAll(DOSE)) {
    const dose = `${m[1]}${(m[2] ?? "").toLowerCase().replace(/s$/, "")}`;
    if (seen.has(dose)) continue;
    seen.add(dose);
    const n = t.split(dose).length - 1;
    if (n === 0) flags.push(`Please check ${m[0]}: it is in the note, but the recording never says it.`);
    else if (n === 1 && /mg|mcg|ml|µg/.test(dose))
      flags.push(`Please check ${m[0]}: the recording says it only once, so confirm it is the dose you meant.`);
  }
  if (/\b(sorry|i mean|correction|rather)\b[^.]{0,40}\d/.test(t))
    flags.push("Please check the doses and numbers: one was corrected during the consultation.");
  return flags;
}

/** A note as plain text (to paste into another system): its title, then each section under its heading. */
export function noteToText(title: string, sections: { title: string; body: string }[]): string {
  return [title, "", ...sections.flatMap((x) => [x.title, x.body, ""])].join("\n");
}

export function noteToMarkdown(
  title: string,
  sections: { title: string; body: string }[],
  meta: { approvedBy?: string | null; at?: Date | null },
) {
  return [
    `# ${title}`,
    "",
    ...sections.flatMap((x) => [`## ${x.title}`, x.body, ""]),
    meta.approvedBy
      ? `_Approved by ${meta.approvedBy}${meta.at ? ` on ${meta.at.toISOString()}` : ""}._`
      : "_Draft: not approved._",
    "",
  ].join("\n");
}
