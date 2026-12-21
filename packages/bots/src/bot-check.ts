import { type AppConfig, log } from "@inferazo/core";
import { type Db, logActivity, tenantSettings, withTenant } from "@inferazo/db";
import {
  type ChatProvider,
  chatWithUsage,
  createLocalProvider,
  createOpenRouterProvider,
  type SpendMeter,
} from "@inferazo/models";
import { eq } from "drizzle-orm";
import { CHECK_MAX_TOKENS, CHECK_SYSTEM, type CheckResult, checkPrompt, parseCheck } from "./answer-check";
import { optionTarget } from "./model-chain";
import { setRoomMessageCheck } from "./service";

/**
 * Second opinion on a bot's final reply in a room: the bot's own checker (bots.checker_model), else the workspace's
 * (tenant_settings.checker_model). The checker must be a model option of the "bots" use, so on-prem a cloud model
 * only checks a bot's reply if OpenRouter is allowed for bots. Runs after the reply is posted; never throws.
 */
export async function checkBotReply(
  deps: { db: Db; config: AppConfig; meter: SpendMeter },
  a: { tenantId: string; botId: string; botName: string; botChecker: string | null; runId: string },
  question: string,
  reply: string,
  messageId: string,
): Promise<CheckResult | null> {
  try {
    const target = await withTenant(deps.db, a.tenantId, async (tx) => {
      let id = a.botChecker;
      if (!id) {
        const [s] = await tx
          .select({ c: tenantSettings.checkerModel })
          .from(tenantSettings)
          .where(eq(tenantSettings.tenantId, a.tenantId));
        id = s?.c ?? null;
      }
      return id ? optionTarget(tx, deps.config, a.tenantId, "bots", id) : null;
    });
    if (!target) return null;
    const provider: ChatProvider =
      target.kind === "openrouter"
        ? createOpenRouterProvider({ apiKey: target.apiKey ?? "", baseUrl: target.baseUrl, defaultModel: target.model })
        : createLocalProvider({ baseUrl: target.baseUrl, apiKey: target.apiKey, defaultModel: target.model });
    const req = {
      messages: [
        { role: "system" as const, content: CHECK_SYSTEM },
        { role: "user" as const, content: checkPrompt(question, reply, []) },
      ],
      maxTokens: CHECK_MAX_TOKENS,
      temperature: 0,
      noThinking: true,
    };
    let check: CheckResult;
    let usage: { model: string; p: number; c: number; cost: number } | null = null;
    try {
      const r = await chatWithUsage(
        { provider, meter: deps.meter, tenantId: a.tenantId, metered: target.metered, who: { botId: a.botId } },
        req,
      );
      usage = { model: r.model, p: r.usage.promptTokens, c: r.usage.completionTokens, cost: r.usage.costUsd ?? 0 };
      check = parseCheck(r.text, target.model);
    } catch (e) {
      log.warn("bot reply check failed", { tenant_id: a.tenantId, error: (e as Error).message });
      check = { model: target.model, status: "failed", issues: [] };
    }
    await withTenant(deps.db, a.tenantId, async (tx) => {
      await setRoomMessageCheck(tx, a.tenantId, messageId, check);
      await logActivity(tx, {
        tenantId: a.tenantId,
        actorEmail: `bot:${a.botName}`,
        action: "answer.check",
        targetType: "bot_run",
        targetId: a.runId,
        detail: { checker: target.model, result: check.status, issues: check.issues.length },
      });
      if (usage)
        await logActivity(tx, {
          tenantId: a.tenantId,
          actorEmail: `bot:${a.botName}`,
          action: "model.call",
          targetType: "bot_run",
          targetId: a.runId,
          model: usage.model,
          promptTokens: usage.p,
          completionTokens: usage.c,
          costUsd: usage.cost,
          detail: { source: target.sourceName, use: "checker" },
        });
    });
    return check;
  } catch (e) {
    log.warn("bot reply check failed", { tenant_id: a.tenantId, error: (e as Error).message });
    return null;
  }
}
