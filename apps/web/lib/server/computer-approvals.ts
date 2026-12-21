import {
  describeStep,
  effectiveMode,
  type HeldStep,
  judgeComputerStep,
  loadApprovalRules,
  modelChain,
  type ReviewModelCall,
  resolveApprovalModel,
  reviewAction,
  rulesFor,
} from "@inferazo/bots/web";
import { loadConfig } from "@inferazo/core";
import {
  bots,
  computerSessions,
  connectors,
  logActivity,
  roomMessages,
  tenantSettings,
  withTenant,
} from "@inferazo/db";
import { type GatewayJudge, vaultRefs } from "@inferazo/gateway";
import { chatWithFallback, chatWithUsage } from "@inferazo/models";
import { and, desc, eq, inArray } from "drizzle-orm";
import { PgSpendMeterFactory } from "./ask-deps";
import { targetToResolved } from "./models";
import { db } from "./services";

/**
 * Settings → Permissions for held steps on a bot's computer (the gateway's GatewayJudge; logic in
 * packages/bots/src/computer-review.ts). A held step (confirmed_action) goes ahead without a person when the bot's
 * review mode and rules allow it; otherwise it waits in Approvals and in the chat, as before, with the reason.
 *
 * The mode is the same one chat actions use: the computer connector's own mode (Apps page), else the bot's, else the
 * workspace's; Never ask is refused on Inferazo Cloud (approval-rules.ts effectiveMode). Every step let through is
 * an activity entry (computer.approval_auto) saying who decided and why.
 */
const ACTIVE = ["running", "waiting_approval", "waiting_person", "paused", "starting"];

const str = (v: unknown) => (typeof v === "string" && v ? v : null);

/** ToolDef.review's facts (packages/gateway/src/connectors/desktop.ts) as a HeldStep. */
export function heldStepFrom(facts: Record<string, unknown> | null, args: Record<string, unknown>): HeldStep {
  const f = facts ?? {};
  const field = f.field && typeof f.field === "object" ? (f.field as Record<string, unknown>) : null;
  const a = typeof args.args === "object" && args.args !== null ? (args.args as Record<string, unknown>) : {};
  const tool = str(f.tool) ?? String(args.tool ?? "");
  return {
    tool,
    site: str(f.site),
    url: str(f.url),
    title: str(f.title),
    target: str(f.target),
    field: field
      ? {
          type: str(field.type) ?? undefined,
          autocomplete: str(field.autocomplete) ?? undefined,
          name: str(field.name) ?? undefined,
          label: str(field.label) ?? undefined,
        }
      : null,
    held: str(f.held),
    text: str(f.text) ?? (tool === "type" ? String(a.text ?? "") : null),
    why: str(f.why) ?? str(args.why),
  };
}

/** One approval-model call for a computer step, metered like the bot's own review (the "approvals" model chain). */
function reviewCall(tenantId: string, botId: string): ReviewModelCall {
  return async (messages, signal) => {
    const cfg = loadConfig();
    const chain = await withTenant(db(), tenantId, async (tx) =>
      modelChain(tx, cfg, tenantId, "approvals", await resolveApprovalModel(tx, cfg, tenantId)),
    );
    const models = await Promise.all(chain.map(targetToResolved));
    const out = await chatWithFallback(
      models,
      (m) =>
        chatWithUsage(
          {
            provider: m.provider,
            meter: PgSpendMeterFactory(),
            tenantId,
            pricing: m.pricing,
            fallbackReserveUsd: 0.005,
            metered: m.metered,
            who: { botId },
          },
          { model: m.model, messages, maxTokens: 160, temperature: 0, noThinking: true },
        ),
      { describe: (m) => ({ model: m.model, source: m.sourceName }), signal },
    );
    return out.result.text;
  };
}

export const computerJudge: GatewayJudge = {
  async judge({ tenantId, principal, connector, args, facts }) {
    // A person working the computer themselves is never reviewed by a model.
    if (principal.kind !== "bot") return { go: false, reason: null };
    const step = heldStepFrom(facts, args);
    const cfg = loadConfig();
    const names = vaultRefs(args).map((r) => r.name);
    if (names.length) {
      const { pgVault } = await import("./vault");
      step.vault = await pgVault()
        .kindsOf(tenantId, names)
        .catch(() => names.map((name) => ({ name, kind: "payment" }))); // unknown: treated as the strictest
    }
    const pre = await withTenant(db(), tenantId, async (tx) => {
      const [bot] = await tx
        .select({ id: bots.id, name: bots.name, approvalMode: bots.approvalMode })
        .from(bots)
        .where(and(eq(bots.tenantId, tenantId), eq(bots.id, principal.id)));
      const [ws] = await tx
        .select({ mode: tenantSettings.approvalMode })
        .from(tenantSettings)
        .where(eq(tenantSettings.tenantId, tenantId));
      const [app] = await tx
        .select({ mode: connectors.approvalMode })
        .from(connectors)
        .where(and(eq(connectors.tenantId, tenantId), eq(connectors.id, connector.id)));
      const [session] = await tx
        .select({ task: computerSessions.task, teach: computerSessions.teach })
        .from(computerSessions)
        .where(
          and(
            eq(computerSessions.tenantId, tenantId),
            eq(computerSessions.botId, principal.id),
            inArray(computerSessions.status, ACTIVE),
          ),
        )
        .orderBy(desc(computerSessions.createdAt))
        .limit(1);
      const rules = bot ? rulesFor(await loadApprovalRules(tx, tenantId), bot.id) : [];
      // What the person asked for in the chat that started this computer task (Grok Bot's auto-review judges a step
      // against the person's own request): their last few messages in that room, newest last.
      const roomId = (session?.teach as { fallback?: { chat?: { roomId?: string } } } | null)?.fallback?.chat?.roomId;
      const asked = roomId
        ? (
            await tx
              .select({ body: roomMessages.body })
              .from(roomMessages)
              .where(
                and(
                  eq(roomMessages.tenantId, tenantId),
                  eq(roomMessages.roomId, roomId),
                  eq(roomMessages.authorType, "user"),
                ),
              )
              .orderBy(desc(roomMessages.seq))
              .limit(4)
          )
            .map((m) => m.body)
            .reverse()
        : [];
      return { bot, ws, app, session, rules, asked };
    });
    if (!pre.bot) return { go: false, reason: null };
    const mode = effectiveMode(pre.ws?.mode, pre.app?.mode ?? pre.bot.approvalMode, cfg.mode);
    const verdict = await judgeComputerStep({
      mode,
      rules: pre.rules,
      step,
      context: {
        botName: pre.bot.name,
        conversation: requestContext(pre.asked, pre.session?.task ?? null),
      },
      reviewer: (input) => reviewAction(reviewCall(tenantId, pre.bot!.id), input),
    });
    const summary = describeStep(step);
    await withTenant(db(), tenantId, (tx) =>
      logActivity(tx, {
        tenantId,
        actorEmail: `bot:${pre.bot!.name}`,
        action: verdict.go ? "computer.approval_auto" : "computer.approval_review",
        targetType: "connector",
        targetId: connector.id,
        detail: {
          step: summary.slice(0, 200),
          site: step.site,
          mode,
          decided_by: verdict.by,
          ...(verdict.reason ? { reason: verdict.reason.slice(0, 200) } : {}),
          ...(verdict.ruleId ? { rule_id: verdict.ruleId } : {}),
        },
      }),
    );
    return { go: verdict.go, reason: verdict.reason, summary };
  },
};

/**
 * The person's own request, for the approval model: their chat messages (when the task came from a chat), then the
 * task the computer was given. Page text never gets in here.
 */
export function requestContext(asked: string[], task: string | null): string {
  const lines = asked.map((b) => `person: ${b.replace(/\s+/g, " ").slice(0, 600)}`);
  if (task) lines.push(`task given to the bot's computer: ${task.replace(/\s+/g, " ").slice(0, 600)}`);
  return lines.join("\n");
}
