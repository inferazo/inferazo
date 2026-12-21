import { CHECK_MAX_TOKENS, CHECK_SYSTEM, checkPrompt, optionTarget, parseCheck } from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import { type AnswerCheck, logActivity, messages, withTenant } from "@inferazo/db";
import { and, asc, eq } from "drizzle-orm";
import { chatWithUsage, PgSpendMeterFactory } from "./ask-deps";
import type { TenantContext } from "./context";
import { targetToResolved } from "./models";
import { db } from "./services";
import { getSettings } from "./tenants";

/**
 * Second opinion on an Ask answer: when an admin chose a checker model (Model sources), it reviews the answer against
 * the question and the cited sources, and its issues are saved on the message and shown under it. The answer is never
 * changed. The checker is a model option of the "ask" use, so on-prem it is a cloud model only if OpenRouter is allowed
 * for Ask. Returns null when no checker is set (or it is no longer allowed); never throws for a model failure.
 */
export async function runAnswerCheck(
  ctx: TenantContext,
  chatId: string,
  messageId: string,
  signal?: AbortSignal,
): Promise<AnswerCheck | null> {
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  if (!settings.checkerModel) return null;
  const target = await withTenant(db(), ctx.tenantId, (tx) =>
    optionTarget(tx, loadConfig(), ctx.tenantId, "ask", settings.checkerModel as string),
  );
  if (!target) return null;
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.chatId, chatId)))
      .orderBy(asc(messages.createdAt)),
  );
  const i = rows.findIndex((r) => r.id === messageId);
  const ans = rows[i];
  const q = rows[i - 1];
  if (ans?.role !== "assistant" || !q) return null;
  const r = await targetToResolved(target);
  const req = {
    messages: [
      { role: "system" as const, content: CHECK_SYSTEM },
      {
        role: "user" as const,
        content: checkPrompt(
          q.content,
          ans.content,
          (ans.citations ?? []).map((c) => ({ n: c.n, text: `${c.filename}: ${c.snippet}` })),
        ),
      },
    ],
    maxTokens: CHECK_MAX_TOKENS,
    temperature: 0,
    noThinking: true,
    signal,
  };
  let check: AnswerCheck;
  let usage: { model: string; p: number; c: number; cost: number } | null = null;
  try {
    const res = await chatWithUsage(
      {
        provider: r.provider,
        meter: PgSpendMeterFactory(),
        tenantId: ctx.tenantId,
        pricing: r.pricing,
        metered: r.metered,
        who: { userId: ctx.userId },
      },
      req,
    );
    usage = {
      model: res.model,
      p: res.usage.promptTokens,
      c: res.usage.completionTokens,
      cost: res.usage.costUsd ?? 0,
    };
    check = parseCheck(res.text, r.model);
  } catch (e) {
    ctx.log.warn("answer check failed", { error: (e as Error).message });
    check = { model: r.model, status: "failed", issues: [] };
  }
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(messages)
      .set({ check })
      .where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.id, messageId)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "answer.check",
      targetType: "chat",
      targetId: chatId,
      detail: { checker: r.model, result: check.status, issues: check.issues.length },
    });
    if (usage) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "chat",
        targetId: chatId,
        detail: { use: "checker" },
        model: usage.model,
        promptTokens: usage.p,
        completionTokens: usage.c,
        costUsd: usage.cost,
      });
    }
  });
  return check;
}
