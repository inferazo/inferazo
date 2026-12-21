export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /**
   * Pictures sent with this message (data: URLs or https URLs), for vision models. Sent as OpenAI-style content
   * parts: the text first, then each image. Used by agent computers (screenshots).
   */
  images?: string[];
}

export interface ChatRequest {
  model?: string;
  messages: ChatMessage[];
  maxTokens?: number;
  temperature?: number;
  /**
   * Answer without thinking first. Thinking models (Qwen4) spend a small max_tokens entirely on reasoning and return
   * no content (finish_reason "length"), so short structured calls (checks, labels, JSON) set this. Sent as
   * reasoning: {enabled: false} to OpenRouter and, on a local server, as the switch of the server found there:
   * chat_template_kwargs: {enable_thinking: false} for llama.cpp and vLLM, reasoning_effort: "none" for Ollama
   * (thinking.ts has the measurements).
   */
  noThinking?: boolean;
  /**
   * Stream the answer: called with each new piece of answer text as it arrives (thinking is not passed on). The
   * result is the same as without it.
   */
  onDelta?: (piece: string) => void;
  /** Extra OpenAI-compatible body fields. Providers may refuse to let these override safety fields. */
  extra?: Record<string, unknown>;
  signal?: AbortSignal;
}

export interface ChatUsage {
  promptTokens: number;
  completionTokens: number;
  /** USD, as reported by the provider (OpenRouter's usage.cost). null when the source does not report cost. */
  costUsd: number | null;
}

export interface ChatResult {
  id?: string;
  text: string;
  model: string;
  /** Upstream provider name when the router reports one. */
  provider?: string;
  /** stop | length | tool_calls ... as the server reported it. */
  finishReason?: string;
  usage: ChatUsage;
}

export type ProviderKind = "openrouter" | "local";

/** One interface for every model source: anything that speaks the OpenAI chat completions API. */
export interface ChatProvider {
  readonly kind: ProviderKind;
  readonly defaultModel: string;
  chat(req: ChatRequest): Promise<ChatResult>;
}

export type FetchLike = (input: string, init: RequestInit) => Promise<Response>;

export class ModelCallError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "ModelCallError";
  }
}

/**
 * The model returned no answer text: it used the whole max_tokens budget (usually on thinking) before writing one.
 * Carries the result so metered callers can still charge the tokens that were spent.
 */
export class ModelNoAnswerError extends ModelCallError {
  constructor(readonly result: ChatResult) {
    super(
      result.finishReason === "length"
        ? "The model returned no answer (it ran out of tokens while thinking)"
        : "The model returned an empty answer",
    );
    this.name = "ModelNoAnswerError";
  }
}
