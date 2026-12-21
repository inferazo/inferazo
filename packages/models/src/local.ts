import { baseBody, type OpenAICompatibleOptions, postChatCompletion } from "./openai-compatible";
import {
  detectLocalServer,
  type LocalServerKind,
  onForgetDetectedServers,
  REFUSABLE_NO_THINKING_FIELDS,
  withNoThinking,
} from "./thinking";
import { type ChatProvider, type ChatRequest, type ChatResult, ModelCallError, ModelNoAnswerError } from "./types";

/** Any OpenAI-compatible server: vLLM, llama.cpp's llama-server, Ollama (:11434/v1), LM Studio. */
export interface LocalProviderOptions extends OpenAICompatibleOptions {
  defaultModel: string;
  /** Which server this is, when known. Left out, it is found by asking the server once (see thinking.ts). */
  server?: LocalServerKind;
}

/**
 * Tokens added when a no-thinking call still ran out while thinking (a server that honours none of our switches).
 * Qwen4 thinks for 25 to 400 tokens on the short checks that set noThinking; local tokens cost nothing.
 */
export const NO_THINKING_RETRY_ROOM = 2048;

/** Addresses that answered 400 to a no-thinking field: it is not sent there again. */
const refusedAt = new Set<string>();
onForgetDetectedServers(() => refusedAt.clear());

export function createLocalProvider(opts: LocalProviderOptions): ChatProvider {
  return {
    kind: "local",
    defaultModel: opts.defaultModel,
    async chat(req: ChatRequest): Promise<ChatResult> {
      const model = req.model ?? opts.defaultModel;
      let body = baseBody(req, model);
      if (req.noThinking) {
        const kind = opts.server ?? (await detectLocalServer(opts.baseUrl, opts));
        const added = withNoThinking(body, kind);
        if (refusedAt.has(opts.baseUrl))
          for (const k of REFUSABLE_NO_THINKING_FIELDS) if (!(k in body)) delete added[k];
        body = added;
      }
      const call = async (b: Record<string, unknown>): Promise<ChatResult> => {
        const res = await postChatCompletion(opts, b, req);
        // Local servers cost nothing per call; record 0 rather than "unknown".
        return { ...res, usage: { ...res.usage, costUsd: res.usage.costUsd ?? 0 } };
      };
      if (!req.noThinking) return call(body);
      try {
        return await call(body);
      } catch (e) {
        // A server that refuses the field we added (an old version) is asked again without it.
        const ours = REFUSABLE_NO_THINKING_FIELDS.filter((k) => k in body && !(req.extra && k in req.extra));
        if (e instanceof ModelCallError && e.status === 400 && ours.length) {
          refusedAt.add(opts.baseUrl);
          const plain = { ...body };
          for (const k of ours) delete plain[k];
          body = plain;
          try {
            return await call(body);
          } catch (e2) {
            if (!(e2 instanceof ModelNoAnswerError)) throw e2;
            e = e2;
          }
        }
        // The server thought anyway and used every token on it: ask once more with room to think and answer.
        if (e instanceof ModelNoAnswerError && e.result.finishReason === "length" && req.maxTokens !== undefined) {
          return call({ ...body, max_tokens: req.maxTokens + NO_THINKING_RETRY_ROOM });
        }
        throw e;
      }
    },
  };
}
