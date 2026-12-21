import type { Citation } from "@inferazo/db";
import type { ChatMessage, ChatResult } from "@inferazo/models";
import { buildAnswerMessages, extractCitations, isRefusal, NOT_IN_DOCUMENTS, type SearchHit } from "@inferazo/rag";

/**
 * Ask's three chat modes, as pure logic over two injected calls (retrieval and the model), so the rules are unit
 * tested without a database:
 *   documents        answers only from the workspace's files, with citations; refuses when they don't cover it.
 *   general          plain chat with the model and the conversation so far; never retrieves.
 *   documents_first  retrieves; a cited document answer when the files cover it (the same test as documents: some
 *                    passage found and the model did not refuse), otherwise a general answer labelled as such.
 *   code             the Code tab: a coding assistant (write, explain, fix pasted code); never retrieves. A code chat
 *                    stays a code chat, and other chats can't switch to it.
 */
export const CHAT_MODES = ["documents", "general", "documents_first", "code"] as const;
export type ChatMode = (typeof CHAT_MODES)[number];
export type AnswerKind = "documents" | "general" | "general_fallback" | "code" | "web" | "research";

export const isChatMode = (v: unknown): v is ChatMode => CHAT_MODES.includes(v as ChatMode);
/** Modes the admin switch "Allow general chat" turns off. */
export const needsGeneral = (m: ChatMode) => m !== "documents";

/** General chats keep this much of the conversation in the prompt: the last 12 messages, at most 16k characters. */
export const GENERAL_HISTORY_MESSAGES = 12;
export const GENERAL_HISTORY_CHARS = 16_000;
export const GENERAL_MAX_TOKENS = 1200;

export const GENERAL_SYSTEM = [
  "You are a helpful assistant for an office team.",
  "In this chat you have no access to the office's documents or files.",
  "Never say or suggest that an answer comes from the workspace's documents, and never add source markers like [1].",
  "If a question needs the office's own records, say you can't see them here and suggest asking in a Documents chat.",
  "Answer clearly and concisely; use markdown (short headings, lists, tables) when it helps.",
].join(" ");

/** The newest messages that fit the budget, oldest first; a reply never starts the window. */
export function boundedHistory(
  history: ChatMessage[],
  maxMessages = GENERAL_HISTORY_MESSAGES,
  maxChars = GENERAL_HISTORY_CHARS,
): ChatMessage[] {
  const out: ChatMessage[] = [];
  let chars = 0;
  for (let i = history.length - 1; i >= 0 && out.length < maxMessages; i--) {
    const m = history[i] as ChatMessage;
    const len = String(m.content).length;
    if (chars + len > maxChars) break;
    chars += len;
    out.unshift(m);
  }
  while (out[0] && out[0].role !== "user") out.shift();
  return out;
}

export function buildGeneralMessages(question: string, history: ChatMessage[]): ChatMessage[] {
  return [{ role: "system", content: GENERAL_SYSTEM }, ...boundedHistory(history), { role: "user", content: question }];
}

/** Code chats send pasted code, so they keep more characters of the conversation than general chats. */
export const CODE_HISTORY_CHARS = 24_000;
export const CODE_MAX_TOKENS = 2000;

export const CODE_SYSTEM = [
  "You are a careful programming assistant for an office team: you write, explain, review and fix code that people paste.",
  "You cannot run code, open files, see their repositories or use the internet; work only from what is in this chat.",
  "Put every piece of code in a fenced markdown code block with its language (```python, ```ts, ```sql ...).",
  "When fixing code, say briefly what was wrong, then give the corrected code in full for short snippets or the changed parts for long ones.",
  "If something is ambiguous, state the assumption you made. Never invent APIs; say when you are unsure a library has a function.",
  "Keep explanations short and plain.",
].join(" ");

export function buildCodeMessages(question: string, history: ChatMessage[]): ChatMessage[] {
  return [
    { role: "system", content: CODE_SYSTEM },
    ...boundedHistory(history, GENERAL_HISTORY_MESSAGES, CODE_HISTORY_CHARS),
    { role: "user", content: question },
  ];
}

export interface AnswerDeps {
  retrieve(question: string): Promise<SearchHit[]>;
  chat(messages: ChatMessage[], opts: { maxTokens: number; temperature: number }): Promise<ChatResult>;
}

export interface Answer {
  content: string;
  kind: AnswerKind;
  citations: Citation[];
  /** Every model call made (Documents first may make two); each is metered and logged. */
  results: ChatResult[];
  sourcesFound: number;
}

export async function answer(
  mode: ChatMode,
  question: string,
  history: ChatMessage[],
  deps: AnswerDeps,
  documentMaxTokens: number,
): Promise<Answer> {
  const results: ChatResult[] = [];
  const general = async (kind: AnswerKind, sourcesFound: number): Promise<Answer> => {
    const r = await deps.chat(buildGeneralMessages(question, history), {
      maxTokens: GENERAL_MAX_TOKENS,
      temperature: 0.3,
    });
    results.push(r);
    return { content: r.text.trim() || "No answer came back. Try again.", kind, citations: [], results, sourcesFound };
  };
  if (mode === "general") return general("general", 0);
  if (mode === "code") {
    const r = await deps.chat(buildCodeMessages(question, history), { maxTokens: CODE_MAX_TOKENS, temperature: 0.2 });
    results.push(r);
    return {
      content: r.text.trim() || "No answer came back. Try again.",
      kind: "code",
      citations: [],
      results,
      sourcesFound: 0,
    };
  }

  const hits = await deps.retrieve(question);
  if (hits.length > 0) {
    const { messages, sources } = buildAnswerMessages(question, hits, history);
    const r = await deps.chat(messages, { maxTokens: documentMaxTokens, temperature: 0 });
    results.push(r);
    const text = r.text.trim() || NOT_IN_DOCUMENTS;
    if (!isRefusal(text)) {
      const citations = extractCitations(text, sources).map((s) => ({
        n: s.n,
        documentId: s.hit.document_id,
        filename: s.hit.filename,
        page: s.hit.page,
        chunkIndex: s.hit.chunk_index,
        snippet: excerptAround(s.hit.text, citedSentences(text, s.n)),
      }));
      return { content: text, kind: "documents", citations, results, sourcesFound: hits.length };
    }
  }
  if (mode === "documents_first") return general("general_fallback", hits.length);
  // Documents only: refuse (with no model call, and no spend, when nothing was found).
  return { content: NOT_IN_DOCUMENTS, kind: "documents", citations: [], results, sourcesFound: hits.length };
}

/** Excerpt length shown under a citation. */
export const EXCERPT_CHARS = 280;

/** The answer's sentences that carry the marker [n]: what the passage is cited for. */
export function citedSentences(answerText: string, n: number): string {
  const marker = `[${n}]`;
  return answerText
    .split(/(?<=[.!?])\s+|\n+/)
    .filter((s) => s.includes(marker))
    .join(" ")
    .replace(/\[\d{1,3}\]/g, " ");
}

const words = (s: string) => s.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const STOP = new Set(
  "the a an and or of to in on for is are was were be it this that with as at by from not no".split(" "),
);

/**
 * A window of the cited passage centred on the part the answer relies on, so the quoted sentence is inside the
 * excerpt instead of cut off after the first 280 characters. Scores each sentence of the passage by the answer's
 * words it contains (numbers count double) and centres on the best one; falls back to the passage's start.
 * Cut on word boundaries, with "…" where text was left out.
 */
export function excerptAround(passage: string, cited: string, max = EXCERPT_CHARS): string {
  const text = passage.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const want = new Set(words(cited).filter((w) => !STOP.has(w) && (w.length > 2 || /\d/.test(w))));
  let bestAt = 0;
  let bestLen = 0;
  let bestScore = 0;
  if (want.size > 0) {
    const re = /[^.!?]+[.!?]*/g;
    for (const m of text.matchAll(re)) {
      let score = 0;
      for (const w of new Set(words(m[0]))) if (want.has(w)) score += /\d/.test(w) ? 2 : 1;
      if (score > bestScore) {
        bestScore = score;
        bestAt = m.index ?? 0;
        bestLen = m[0].length;
      }
    }
  }
  let start = bestScore > 0 ? Math.max(0, Math.round(bestAt + bestLen / 2 - max / 2)) : 0;
  // A sentence that fits starts the excerpt no later than its own start.
  if (bestScore > 0 && bestLen <= max) start = Math.min(start, bestAt);
  start = Math.min(start, text.length - max);
  let end = start + max;
  if (start > 0) {
    const sp = text.indexOf(" ", start);
    start = sp >= 0 && sp < bestAt + 1 ? sp + 1 : start;
  }
  if (end < text.length) {
    const sp = text.lastIndexOf(" ", end);
    end = sp > start ? sp : end;
  }
  return `${start > 0 ? "…" : ""}${text.slice(start, end).trim()}${end < text.length ? "…" : ""}`;
}
