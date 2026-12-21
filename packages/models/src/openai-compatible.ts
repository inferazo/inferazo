import { stripThinking, thinkingFilter } from "./thinking";
import { type ChatRequest, type ChatResult, type FetchLike, ModelCallError, ModelNoAnswerError } from "./types";

export interface OpenAICompatibleOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: FetchLike;
  headers?: Record<string, string>;
  timeoutMs?: number;
}

export function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

/** Shared POST /chat/completions. `body` is the final request body, already built by the provider. */
export async function postChatCompletion(
  opts: OpenAICompatibleOptions,
  body: Record<string, unknown>,
  req: ChatRequest,
): Promise<ChatResult> {
  const f = opts.fetch ?? (globalThis.fetch as FetchLike);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 120_000);
  req.signal?.addEventListener("abort", () => controller.abort());
  const streaming = typeof req.onDelta === "function";
  const payload = streaming ? { ...body, stream: true, stream_options: { include_usage: true } } : body;
  let res: Response;
  try {
    res = await f(joinUrl(opts.baseUrl, "chat/completions"), {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
        ...(opts.headers ?? {}),
      },
      body: JSON.stringify(payload),
      signal: controller.signal,
    });
  } catch (e) {
    clearTimeout(timer);
    throw new ModelCallError(`Model server unreachable: ${(e as Error).message}`);
  }
  if (streaming && res.ok && res.body && (res.headers.get("content-type") ?? "").includes("text/event-stream")) {
    try {
      return await readStream(res, body, req.onDelta as (p: string) => void);
    } finally {
      clearTimeout(timer);
    }
  }
  clearTimeout(timer);
  const raw = await res.text();
  if (!res.ok) {
    throw new ModelCallError(`Model server returned ${res.status}: ${raw.slice(0, 300)}`, res.status);
  }
  let json: any;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new ModelCallError("Model server returned non-JSON");
  }
  if (json.error) throw new ModelCallError(`Model error: ${JSON.stringify(json.error).slice(0, 300)}`);
  const choice = json.choices?.[0];
  // Thinking that a server left inside the content is never part of the answer.
  const text: string = stripThinking(choice?.message?.content ?? "");
  const usage = json.usage ?? {};
  const cost = typeof usage.cost === "number" ? usage.cost : null;
  const result: ChatResult = {
    id: json.id,
    text,
    model: json.model ?? String(body.model),
    provider: typeof json.provider === "string" ? json.provider : undefined,
    finishReason: typeof choice?.finish_reason === "string" ? choice.finish_reason : undefined,
    usage: {
      promptTokens: Number(usage.prompt_tokens ?? 0),
      completionTokens: Number(usage.completion_tokens ?? 0),
      costUsd: cost,
    },
  };
  // A thinking model that spent max_tokens on reasoning returns content null with finish_reason "length". That is a
  // failure, not an empty answer: say so instead of handing callers "".
  if (!text.trim() && result.finishReason === "length") throw new ModelNoAnswerError(result);
  // A server that ignored stream: true answered in one piece.
  if (streaming && text) req.onDelta?.(text);
  return result;
}

/** An OpenAI-style SSE stream read into the same ChatResult a plain call gives; answer text is passed on as it comes. */
async function readStream(
  res: Response,
  body: Record<string, unknown>,
  onDelta: (p: string) => void,
): Promise<ChatResult> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  let text = "";
  let id: string | undefined;
  let model: string | undefined;
  let provider: string | undefined;
  let finishReason: string | undefined;
  let usage: Record<string, unknown> = {};
  const answer = thinkingFilter((piece) => {
    text += piece;
    onDelta(piece);
  });
  const line = (l: string) => {
    if (!l.startsWith("data:")) return;
    const data = l.slice(5).trim();
    if (!data || data === "[DONE]") return;
    let j: any;
    try {
      j = JSON.parse(data);
    } catch {
      return;
    }
    if (j.error) throw new ModelCallError(`Model error: ${JSON.stringify(j.error).slice(0, 300)}`);
    if (typeof j.id === "string") id = j.id;
    if (typeof j.model === "string") model = j.model;
    if (typeof j.provider === "string") provider = j.provider;
    if (j.usage) usage = j.usage;
    const c = j.choices?.[0];
    if (typeof c?.finish_reason === "string") finishReason = c.finish_reason;
    const piece = c?.delta?.content;
    if (typeof piece === "string" && piece) answer.push(piece);
  };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let i = buf.indexOf("\n");
    while (i >= 0) {
      line(buf.slice(0, i).trim());
      buf = buf.slice(i + 1);
      i = buf.indexOf("\n");
    }
  }
  line(buf.trim());
  answer.end();
  const result: ChatResult = {
    id,
    text,
    model: model ?? String(body.model),
    provider,
    finishReason,
    usage: {
      promptTokens: Number(usage.prompt_tokens ?? 0),
      completionTokens: Number(usage.completion_tokens ?? 0),
      costUsd: typeof usage.cost === "number" ? usage.cost : null,
    },
  };
  if (!text.trim() && finishReason === "length") throw new ModelNoAnswerError(result);
  return result;
}

export function baseBody(req: ChatRequest, model: string): Record<string, unknown> {
  return {
    ...(req.extra ?? {}),
    model,
    messages: req.messages.map((m) =>
      m.images?.length
        ? {
            role: m.role,
            content: [
              { type: "text", text: m.content },
              ...m.images.map((url) => ({ type: "image_url", image_url: { url } })),
            ],
          }
        : { role: m.role, content: m.content },
    ),
    ...(req.maxTokens !== undefined ? { max_tokens: req.maxTokens } : {}),
    ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
    // llama.cpp and vLLM switch Qwen-style thinking off through the chat template; others ignore it. The local
    // provider adds what the server it found needs (see thinking.ts); OpenRouter swaps in its own switch.
    ...(req.noThinking
      ? {
          chat_template_kwargs: {
            ...((req.extra?.chat_template_kwargs as Record<string, unknown> | undefined) ?? {}),
            enable_thinking: false,
          },
        }
      : {}),
    stream: false,
  };
}
