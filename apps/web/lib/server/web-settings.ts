import { loadConfig } from "@inferazo/core";
import { chats, logActivity, type tenantSettings, withTenant } from "@inferazo/db";
import type { ChatResult } from "@inferazo/models";
import { and, eq } from "drizzle-orm";
import type { TenantContext } from "./context";
import { db } from "./services";

type Settings = typeof tenantSettings.$inferSelect;

export const WEB_OFF = "Your workspace admin has turned off web search.";
export const WEB_UNAVAILABLE = "Web search isn't set up on this server yet (no search service).";

/** The SearXNG to ask: on-prem the admin's own (Settings), else SEARXNG_URL; null when there is none. */
export function webSearchUrl(s: Pick<Settings, "webSearchUrl">): string | null {
  const own = loadConfig().mode === "onprem" ? s.webSearchUrl : null;
  return own || process.env.SEARXNG_URL || null;
}

/** Whether the Web toggle and Deep research show in Ask: SearXNG, or a hosted search service set up here. */
export function webSearchState(s: Settings, providers = 0) {
  const url = webSearchUrl(s);
  return { allowed: s.allowWebSearch, available: !!url || providers > 0 };
}

/** Deep research stopped part way: what it spent is still logged; a chat it had just started is removed. */
export async function logWebActivity(
  ctx: TenantContext,
  settings: Settings,
  chatId: string,
  mode: string,
  use: string,
  action: "research.stopped",
  question: string,
  calls: ChatResult[],
  detail: Record<string, unknown>,
  newChat = false,
) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "chat",
      targetId: chatId,
      detail: { ...detail, model_calls: calls.length },
      promptText: settings.logPromptText ? question : null,
    });
    for (const r of calls) {
      await logActivity(tx, {
        tenantId: ctx.tenantId,
        actorId: ctx.userId,
        actorEmail: ctx.email,
        action: "model.call",
        targetType: "chat",
        targetId: chatId,
        detail: { use, mode, provider: r.provider ?? null },
        model: r.model,
        promptTokens: r.usage.promptTokens,
        completionTokens: r.usage.completionTokens,
        costUsd: r.usage.costUsd ?? 0,
      });
    }
    if (newChat) await tx.delete(chats).where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chatId)));
  });
}
