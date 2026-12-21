import { type ChatResult, ModelCallError, ModelNoAnswerError } from "./types";

/**
 * Backup models: a use (Ask, approvals, computers, ...) has an ordered list of models. The first is tried; on a
 * timeout or unreachable server, a 5xx, a rate limit (429) or an empty answer, the next is tried. Anything else
 * (a 400/401/403 the next model would get too, the spend cap, the person pressing Stop) is not a reason to switch.
 */

/** The answer came back with no text at all (not cut off by thinking: that is ModelNoAnswerError). */
export class EmptyAnswerError extends ModelCallError {
  constructor(readonly result: ChatResult) {
    super("The model returned an empty answer");
    this.name = "EmptyAnswerError";
  }
}

/** Why a model was skipped, in a few plain words, for the line under the answer and the activity log. */
export type FallbackReason = "timeout" | "unreachable" | "server_error" | "rate_limited" | "empty_answer";

export function fallbackReason(e: unknown): FallbackReason | null {
  if (e instanceof ModelNoAnswerError || e instanceof EmptyAnswerError) return "empty_answer";
  if (!(e instanceof ModelCallError)) return null;
  if (e.status === 429) return "rate_limited";
  if (e.status !== undefined && e.status >= 500) return "server_error";
  if (e.status !== undefined) return null;
  // No status: the request never got an HTTP answer (refused, reset, DNS) or our timer aborted it.
  return /abort|timed? ?out/i.test(e.message) ? "timeout" : "unreachable";
}

export const FALLBACK_REASON_TEXT: Record<FallbackReason, string> = {
  timeout: "took too long",
  unreachable: "could not be reached",
  server_error: "had a server error",
  rate_limited: "was busy (rate limited)",
  empty_answer: "gave an empty answer",
};

export interface FallbackAttempt {
  model: string;
  source?: string;
  reason: FallbackReason;
}

export interface FallbackOutcome<T> {
  result: ChatResult;
  /** The model that answered. */
  target: T;
  /** Index in the list of the model that answered (0 = the main one). */
  index: number;
  /** Models tried before it, and why each was skipped. */
  skipped: FallbackAttempt[];
}

/**
 * Try each target in order. `call` makes one model call; `describe` names a target for the record. `onSwitch` runs
 * before a backup is tried (a streaming caller clears the text it showed). The last target's failure is thrown as is.
 */
export async function chatWithFallback<T>(
  targets: T[],
  call: (t: T, index: number) => Promise<ChatResult>,
  opts: {
    describe: (t: T) => { model: string; source?: string };
    onSwitch?: (from: FallbackAttempt, next: T) => void;
    signal?: AbortSignal;
  },
): Promise<FallbackOutcome<T>> {
  if (targets.length === 0) throw new ModelCallError("No model is configured for this use");
  const skipped: FallbackAttempt[] = [];
  for (let i = 0; i < targets.length; i++) {
    const t = targets[i] as T;
    try {
      const result = await call(t, i);
      if (!result.text.trim()) throw new EmptyAnswerError(result);
      return { result, target: t, index: i, skipped };
    } catch (e) {
      const reason = fallbackReason(e);
      const last = i === targets.length - 1;
      if (last || reason === null || opts.signal?.aborted) {
        // An empty last answer is still an answer the caller may show (or refuse); hand it back as before.
        if (e instanceof EmptyAnswerError && last) return { result: e.result, target: t, index: i, skipped };
        throw e;
      }
      const attempt = { ...opts.describe(t), reason };
      skipped.push(attempt);
      opts.onSwitch?.(attempt, targets[i + 1] as T);
    }
  }
  throw new ModelCallError("No model answered");
}

/** "Answered by qwen-x (backup: gpt-y took too long)". */
export function fallbackNote(model: string, skipped: FallbackAttempt[]): string | null {
  if (skipped.length === 0) return null;
  const why = skipped.map((s) => `${s.model} ${FALLBACK_REASON_TEXT[s.reason]}`).join("; ");
  return `Answered by the backup model ${model} (${why}).`;
}
