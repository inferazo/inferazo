import { type ChatProvider, type ChatRequest, type ChatResult, ModelNoAnswerError } from "./types";

export class SpendCapReachedError extends Error {
  constructor(
    readonly capUsd: number,
    readonly spentUsd: number,
  ) {
    super(`Spend cap reached: $${spentUsd.toFixed(4)} of $${capUsd.toFixed(2)} used`);
    this.name = "SpendCapReachedError";
  }
}

/**
 * A spending limit (workspace, bot or person; per day or month) that a reservation would pass. Kept as a
 * SpendCapReachedError (same name, same 402 everywhere) with what was hit, so the message can say which limit and
 * when it resets.
 */
export class SpendLimitReachedError extends SpendCapReachedError {
  readonly code = "spend_limit_reached";
  constructor(
    readonly limit: {
      scope: "workspace" | "bot" | "person";
      period: "day" | "month";
      limitUsd: number;
      spentUsd: number;
    },
    message: string,
  ) {
    super(limit.limitUsd, limit.spentUsd);
    this.message = message;
  }
}

/** Who a model call is for: the bot (and its run) or the person. Limits per bot and per person use it. */
export interface SpendWho {
  botId?: string | null;
  userId?: string | null;
  runId?: string | null;
}

/** Where a reservation is also held besides the workspace total: one counter per limit that applied. */
export interface SpendHold {
  limitId: string;
  periodStart: string;
}

export interface Reservation {
  tenantId: string;
  amountUsd: number;
  who?: SpendWho;
  holds?: SpendHold[];
}

export interface UsageRecord {
  tenantId: string;
  providerKind: string;
  model: string;
  provider?: string;
  generationId?: string;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  botId?: string | null;
  userId?: string | null;
  runId?: string | null;
  /** How long the model took (GPU time for a local model). */
  durationMs?: number | null;
}

/**
 * Per-tenant spend accounting. reserve() must atomically check
 *   spent + reserved + estimate <= cap
 * and throw SpendCapReachedError otherwise, so concurrent requests cannot overshoot the cap
 * by more than the error of the estimates.
 */
export interface SpendMeter {
  reserve(tenantId: string, estimateUsd: number, who?: SpendWho): Promise<Reservation>;
  settle(reservation: Reservation, usage: UsageRecord): Promise<void>;
  release(reservation: Reservation): Promise<void>;
  /** Record a call that costs nothing here (a local model): tokens and time for the Usage page. Optional. */
  record?(usage: UsageRecord): Promise<void>;
}

export interface Pricing {
  /** USD per token */
  prompt: number;
  completion: number;
}

export function estimateCostUsd(req: ChatRequest, pricing: Pricing | undefined, fallbackUsd: number): number {
  if (!pricing) return fallbackUsd;
  const chars = req.messages.reduce((n, m) => n + m.content.length, 0);
  // conservative: ~3 chars per token; a 1280x800 screenshot is about 1,300 tokens for Qwen-style vision encoders,
  // counted as 2,500 so the reservation stays above the real cost.
  const images = req.messages.reduce((n, m) => n + (m.images?.length ?? 0), 0);
  const promptTokens = Math.ceil(chars / 3) + images * 2500;
  const completion = req.maxTokens ?? 1024;
  return promptTokens * pricing.prompt + completion * pricing.completion;
}

export interface MeteredChatOptions {
  provider: ChatProvider;
  meter: SpendMeter;
  tenantId: string;
  pricing?: Pricing;
  /** Reserved when no pricing is known. */
  fallbackReserveUsd?: number;
  /** The bot or person the call is for (their spending limits apply). */
  who?: SpendWho;
}

/**
 * Reserve -> call -> settle with the cost the provider returned. If the provider returns no cost
 * (should not happen with OpenRouter), the cost is computed from tokens and pricing, and failing
 * that the reservation itself is charged, so spend is never under-counted.
 */
export async function meteredChat(opts: MeteredChatOptions, req: ChatRequest): Promise<ChatResult> {
  const estimate = estimateCostUsd(req, opts.pricing, opts.fallbackReserveUsd ?? 0.01);
  const reservation = await opts.meter.reserve(opts.tenantId, estimate, opts.who);
  const t0 = Date.now();
  let result: ChatResult;
  let noAnswer: ModelNoAnswerError | undefined;
  try {
    result = await opts.provider.chat(req);
  } catch (e) {
    // No answer, but the tokens were spent and billed: charge them, then report the failure.
    if (e instanceof ModelNoAnswerError) {
      noAnswer = e;
      result = e.result;
    } else {
      await opts.meter.release(reservation);
      throw e;
    }
  }
  let cost = result.usage.costUsd;
  if (cost === null) {
    cost = opts.pricing
      ? result.usage.promptTokens * opts.pricing.prompt + result.usage.completionTokens * opts.pricing.completion
      : estimate;
  }
  await opts.meter.settle(reservation, {
    tenantId: opts.tenantId,
    providerKind: opts.provider.kind,
    model: result.model,
    provider: result.provider,
    generationId: result.id,
    promptTokens: result.usage.promptTokens,
    completionTokens: result.usage.completionTokens,
    costUsd: cost,
    ...opts.who,
    durationMs: Date.now() - t0,
  });
  if (noAnswer) throw noAnswer;
  return { ...result, usage: { ...result.usage, costUsd: cost } };
}

/**
 * One model call with its usage recorded: metered (reserve, call, settle under the caps and limits) when the source
 * costs money, otherwise called directly and recorded at cost 0 with its tokens and time (local models on-prem).
 */
export async function chatWithUsage(opts: MeteredChatOptions & { metered: boolean }, req: ChatRequest) {
  if (opts.metered) return meteredChat(opts, req);
  const t0 = Date.now();
  const result = await opts.provider.chat(req);
  await opts.meter
    .record?.({
      tenantId: opts.tenantId,
      providerKind: opts.provider.kind,
      model: result.model,
      provider: result.provider,
      generationId: result.id,
      promptTokens: result.usage.promptTokens,
      completionTokens: result.usage.completionTokens,
      costUsd: 0,
      ...opts.who,
      durationMs: Date.now() - t0,
    })
    .catch(() => {});
  return result;
}

/** In-memory meter for tests and single-process tools. */
export class MemorySpendMeter implements SpendMeter {
  spent = new Map<string, number>();
  reserved = new Map<string, number>();
  constructor(private readonly caps: Map<string, number>) {}
  async reserve(tenantId: string, estimateUsd: number): Promise<Reservation> {
    const cap = this.caps.get(tenantId);
    const spent = this.spent.get(tenantId) ?? 0;
    const reserved = this.reserved.get(tenantId) ?? 0;
    if (cap !== undefined && (spent >= cap || spent + reserved + estimateUsd > cap)) {
      throw new SpendCapReachedError(cap, spent);
    }
    this.reserved.set(tenantId, reserved + estimateUsd);
    return { tenantId, amountUsd: estimateUsd };
  }
  async settle(r: Reservation, u: UsageRecord): Promise<void> {
    await this.release(r);
    this.spent.set(r.tenantId, (this.spent.get(r.tenantId) ?? 0) + u.costUsd);
  }
  async release(r: Reservation): Promise<void> {
    this.reserved.set(r.tenantId, Math.max(0, (this.reserved.get(r.tenantId) ?? 0) - r.amountUsd));
  }
}
