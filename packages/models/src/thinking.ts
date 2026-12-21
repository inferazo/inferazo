import type { FetchLike } from "./types";

/**
 * "Answer without thinking" on local model servers.
 *
 * Every local server speaks the OpenAI chat completions API, but each has its own switch for a thinking model
 * (Qwen4), and each ignores the others' without an error. What was measured:
 *
 *   Ollama 0.40.21, /v1/chat/completions, qwen4-64k, max_tokens 32, "Reply with the single word OK." (GPU box,
 *   17 Dec 2026):
 *     no switch                                    -> "OK", but ~25 tokens of thinking first
 *     chat_template_kwargs {enable_thinking:false} -> ignored, still thinks
 *     think: false (the native /api/chat field)    -> ignored on /v1, still thinks; content "" when it runs out
 *     reasoning: {enabled: false} (OpenRouter's)   -> ignored, still thinks; content "" when it runs out
 *     reasoning_effort: "none"                     -> "OK", no thinking, 0.3 s
 *   So Ollama gets reasoning_effort: "none". Before this, our pack model check failed there with "ran out of tokens
 *   while thinking" at 32 tokens.
 *
 *   llama.cpp's llama-server and vLLM read chat_template_kwargs {enable_thinking: false} (their documented switch;
 *   covered here by tests against fakes, not run live on 17 Dec). They do not get reasoning_effort: "none": older
 *   vLLM versions reject values other than low/medium/high with a 400.
 *
 * Servers we can't tell apart (LM Studio, a proxy) get the chat-template switch, and two safeguards in the local
 * provider cover the rest: a 400 that follows our switch is retried without it, and a call that still ran out of
 * tokens while thinking is retried once with room to think. Answers are always cleaned of <think> blocks.
 */
export type LocalServerKind = "ollama" | "llamacpp" | "vllm" | "lmstudio" | "unknown";

export interface DetectOptions {
  fetch?: FetchLike;
  apiKey?: string;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

const detected = new Map<string, { kind: LocalServerKind; at: number }>();
const pending = new Map<string, Promise<LocalServerKind>>();
/** A server we could not name is asked again after a minute (it may have been starting); a named one is kept. */
const UNKNOWN_TTL_MS = 60_000;

/** For tests. */
export function forgetDetectedServers(): void {
  detected.clear();
  pending.clear();
  for (const f of forgetHooks) f();
}
const forgetHooks: (() => void)[] = [];
export function onForgetDetectedServers(f: () => void): void {
  forgetHooks.push(f);
}

function trimSlash(u: string): string {
  return u.replace(/\/+$/, "");
}

async function getJson(url: string, o: DetectOptions): Promise<any> {
  const f = o.fetch ?? (globalThis.fetch as FetchLike);
  const res = await f(url, {
    method: "GET",
    headers: { ...(o.apiKey ? { authorization: `Bearer ${o.apiKey}` } : {}), ...(o.headers ?? {}) },
    signal: AbortSignal.timeout(o.timeoutMs ?? 3000),
  });
  if (!res.ok) return null;
  try {
    return JSON.parse(await res.text());
  } catch {
    return null;
  }
}

async function detect(baseUrl: string, o: DetectOptions): Promise<LocalServerKind> {
  const base = trimSlash(baseUrl);
  const root = base.replace(/\/v1$/, "");
  // Ollama: GET /api/version -> {"version": "0.40.21"} (no other server has this path).
  try {
    const v = await getJson(`${root}/api/version`, o);
    if (v && typeof v.version === "string" && !("choices" in v)) return "ollama";
  } catch {
    /* not Ollama, or not reachable: the model list decides */
  }
  // The others name themselves in the model list: llama-server "llamacpp", vLLM "vllm", LM Studio
  // "organization_owner".
  try {
    const m = await getJson(`${base}/models`, o);
    const owners: string[] = Array.isArray(m?.data) ? m.data.map((x: any) => String(x?.owned_by ?? "")) : [];
    if (owners.includes("llamacpp")) return "llamacpp";
    if (owners.includes("vllm")) return "vllm";
    if (owners.includes("organization_owner")) return "lmstudio";
  } catch {
    /* unknown */
  }
  return "unknown";
}

/** Which local server answers at baseUrl. Asked once per address (two small GETs) and remembered. */
export async function detectLocalServer(baseUrl: string, o: DetectOptions = {}): Promise<LocalServerKind> {
  const key = trimSlash(baseUrl);
  const hit = detected.get(key);
  if (hit && (hit.kind !== "unknown" || Date.now() - hit.at < UNKNOWN_TTL_MS)) return hit.kind;
  let p = pending.get(key);
  if (!p) {
    p = detect(key, o)
      .catch(() => "unknown" as const)
      .then((kind) => {
        detected.set(key, { kind, at: Date.now() });
        pending.delete(key);
        return kind;
      });
    pending.set(key, p);
  }
  return p;
}

/** Body fields we add for "no thinking" that a server may refuse (taken off again when it answers 400). */
export const REFUSABLE_NO_THINKING_FIELDS = ["reasoning_effort"] as const;

/** The request body fields that switch thinking off on this kind of server. */
export function noThinkingFields(kind: LocalServerKind): Record<string, unknown> {
  const template = { chat_template_kwargs: { enable_thinking: false } };
  // The chat-template field is sent to Ollama too: it ignores it, and a llama.cpp or vLLM behind an address that
  // looked like Ollama's still gets its switch.
  if (kind === "ollama") return { ...template, reasoning_effort: "none" };
  return template;
}

/** `body` with thinking switched off for this kind of local server. Fields the caller already set are kept. */
export function withNoThinking(body: Record<string, unknown>, kind: LocalServerKind): Record<string, unknown> {
  const add = noThinkingFields(kind);
  const out: Record<string, unknown> = { ...body };
  for (const [k, v] of Object.entries(add)) {
    if (k === "chat_template_kwargs") {
      const mine = typeof out[k] === "object" && out[k] !== null ? (out[k] as Record<string, unknown>) : {};
      out[k] = { ...mine, ...(v as Record<string, unknown>) };
    } else if (out[k] === undefined) out[k] = v;
  }
  return out;
}

/**
 * An answer without the model's thinking. Some servers (or chat templates) leave it in the content:
 *   "<think>…</think>answer", an unclosed "<think>…" (cut off while thinking: no answer at all), or "…</think>answer"
 *   when the opening tag was part of the prompt.
 */
export function stripThinking(text: string): string {
  if (!text?.includes("think>")) return text;
  let s = text.replace(/<think>[\s\S]*?<\/think>\s*/gi, "");
  const close = s.search(/<\/think>/i);
  if (close >= 0 && !/<think>/i.test(s.slice(0, close))) s = s.slice(close).replace(/^<\/think>\s*/i, "");
  const open = s.search(/<think>/i);
  if (open >= 0) s = s.slice(0, open);
  return s === text ? text : s.trim();
}

/**
 * The same clean-up for a streamed answer: pieces go in, answer text without <think> blocks comes out. Text is held
 * back only while it could still be the start of a thinking block at the very beginning of the answer.
 */
export function thinkingFilter(emit: (piece: string) => void): { push(piece: string): void; end(): void } {
  let state: "start" | "thinking" | "answer" = "start";
  let held = "";
  const OPEN = "<think>";
  return {
    push(piece: string) {
      if (state === "answer") return emit(piece);
      held += piece;
      if (state === "start") {
        const lead = held.trimStart();
        if (!lead) return;
        if (lead.toLowerCase().startsWith(OPEN)) {
          state = "thinking";
          held = lead.slice(OPEN.length);
        } else if (OPEN.startsWith(lead.toLowerCase())) {
          return; // "<thi" so far: wait for more
        } else {
          state = "answer";
          const out = held;
          held = "";
          return emit(out);
        }
      }
      if (state === "thinking") {
        const i = held.toLowerCase().indexOf("</think>");
        if (i < 0) {
          held = held.slice(-8); // enough to see a closing tag split across pieces
          return;
        }
        const rest = held.slice(i + 8).replace(/^\s+/, "");
        held = "";
        state = "answer";
        if (rest) emit(rest);
      }
    },
    end() {
      if (state === "start" && held.trim()) emit(held);
      held = "";
    },
  };
}
