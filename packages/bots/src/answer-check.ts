/**
 * Second opinion: a checker model reads a question, the sources the answer was given from (if any) and the answer,
 * and lists problems. The issues are shown under the answer; the answer is never rewritten. Used by Ask
 * (apps/web/lib/server/answer-check.ts) and by bots' replies in rooms (broker.ts).
 */

export interface CheckResult {
  model: string;
  status: "ok" | "issues" | "failed";
  issues: string[];
}

export const CHECK_MAX_TOKENS = 400;
const MAX_ISSUES = 5;

export const CHECK_SYSTEM = `You check another assistant's answer before a person relies on it. You do not rewrite it.
Compare the answer with the question and, when sources are given, with the sources.
List only concrete problems: a claim the sources do not support or contradict, a wrong number, date or name, a part
of the question left unanswered, a source cited for something it does not say, or advice that is unsafe.
Do not list style, tone or length. Do not repeat the answer.
Reply with JSON only: {"issues": ["one short sentence per problem"]}. At most ${MAX_ISSUES}. No problems: {"issues": []}.`;

/** The user message for the checker; text is cut so a long chat cannot blow the checker's context. */
export function checkPrompt(question: string, answer: string, sources: { n: number; text: string }[]): string {
  const src = sources.length
    ? sources.map((s) => `[${s.n}] ${s.text.slice(0, 1500)}`).join("\n\n")
    : "(no sources: a general answer)";
  return `Question:\n"""\n${question.slice(0, 4000)}\n"""\n\nSources:\n"""\n${src.slice(0, 12_000)}\n"""\n\nAnswer to check:\n"""\n${answer.slice(0, 8000)}\n"""`;
}

/** The checker's reply as a result; anything unreadable is "failed" (shown as "could not be checked"). */
export function parseCheck(text: string, model: string): CheckResult {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return { model, status: "failed", issues: [] };
  let j: unknown;
  try {
    j = JSON.parse(m[0]);
  } catch {
    return { model, status: "failed", issues: [] };
  }
  const raw = (j as { issues?: unknown }).issues;
  if (!Array.isArray(raw)) return { model, status: "failed", issues: [] };
  const issues = raw
    .filter((x): x is string => typeof x === "string")
    .map((x) => x.replace(/\s+/g, " ").trim().slice(0, 300))
    .filter(Boolean)
    .slice(0, MAX_ISSUES);
  return { model, status: issues.length ? "issues" : "ok", issues };
}
