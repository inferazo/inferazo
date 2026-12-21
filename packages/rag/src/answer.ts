import type { ChatMessage } from "@inferazo/models";
import type { SearchHit } from "./store";

export const NOT_IN_DOCUMENTS = "not in the documents";

export interface Source {
  n: number;
  hit: SearchHit;
}

/** Numbered sources [1]..[k]; the model is asked to cite them and to refuse when they don't answer. */
export function buildAnswerMessages(
  question: string,
  hits: SearchHit[],
  history: ChatMessage[] = [],
): {
  messages: ChatMessage[];
  sources: Source[];
} {
  const sources = hits.map((hit, i) => ({ n: i + 1, hit }));
  const context = sources
    .map(
      (s) =>
        `[${s.n}] ${s.hit.filename}${s.hit.page ? `, page ${s.hit.page}` : ""}\n${s.hit.text.replace(/\n{3,}/g, "\n\n")}`,
    )
    .join("\n\n---\n\n");
  const system = [
    "You answer questions using only the numbered sources from the office's documents.",
    "Cite every fact with its source number in square brackets, like [1] or [2][3].",
    `If the sources do not contain the answer, reply exactly: ${NOT_IN_DOCUMENTS}.`,
    "Never use outside knowledge. Be brief.",
  ].join(" ");
  return {
    sources,
    messages: [
      { role: "system", content: system },
      ...history.slice(-6),
      { role: "user", content: `Sources:\n\n${context}\n\nQuestion: ${question}` },
    ],
  };
}

/** The [n] markers the answer actually used, mapped to sources, in first-use order. */
export function extractCitations(answer: string, sources: Source[]): Source[] {
  const seen = new Set<number>();
  const out: Source[] = [];
  for (const m of answer.matchAll(/\[(\d{1,2})\]/g)) {
    const n = Number(m[1]);
    if (seen.has(n)) continue;
    const s = sources.find((x) => x.n === n);
    if (s) {
      seen.add(n);
      out.push(s);
    }
  }
  return out;
}

export function isRefusal(answer: string): boolean {
  return (
    answer
      .trim()
      .toLowerCase()
      .replace(/[.!]+$/, "") === NOT_IN_DOCUMENTS
  );
}
