import { baseBody, type OpenAICompatibleOptions, postChatCompletion } from "./openai-compatible";
import type { ChatProvider, ChatRequest, ChatResult } from "./types";

/**
 * OpenRouter provider routing that keeps prompts away from providers that store or train on them.
 * Per OpenRouter's provider-routing docs (read 16 Dec 2026):
 *   data_collection: "deny" -> only providers that don't collect user data
 *   zdr: true               -> only Zero Data Retention endpoints
 * Both can only tighten routing, never loosen it. They are set last, so nothing a caller passes
 * in `extra` can remove or weaken them.
 */
export const ZDR_PROVIDER_ROUTING = Object.freeze({ data_collection: "deny", zdr: true });

export interface OpenRouterOptions extends Omit<OpenAICompatibleOptions, "baseUrl"> {
  apiKey: string;
  baseUrl?: string;
  defaultModel: string;
  /** App attribution headers are optional; we send none by default (no analytics). */
}

export function buildOpenRouterBody(req: ChatRequest, model: string): Record<string, unknown> {
  const body = baseBody(req, model);
  if (req.noThinking) {
    // OpenRouter's own switch (reasoning tokens docs): the local-server field is not passed on.
    delete body.chat_template_kwargs;
    body.reasoning = { enabled: false };
  }
  const callerProvider =
    typeof body.provider === "object" && body.provider !== null ? (body.provider as Record<string, unknown>) : {};
  body.provider = { ...callerProvider, ...ZDR_PROVIDER_ROUTING };
  return body;
}

export function createOpenRouterProvider(opts: OpenRouterOptions): ChatProvider {
  const baseUrl = opts.baseUrl ?? "https://openrouter.ai/api/v1";
  return {
    kind: "openrouter",
    defaultModel: opts.defaultModel,
    async chat(req: ChatRequest): Promise<ChatResult> {
      const model = req.model ?? opts.defaultModel;
      return postChatCompletion({ ...opts, baseUrl }, buildOpenRouterBody(req, model), req);
    },
  };
}
