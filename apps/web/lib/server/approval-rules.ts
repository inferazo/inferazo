/** Approval rules for the settings page and its API (packages/bots/src/approval-rules.ts holds the logic). */
import { type ApprovalRule, cleanConditions, ruleSentence } from "@inferazo/bots/web";
import { type approvalRules, bots, type Tx } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { toolCatalog } from "./bots";
import { HttpError } from "./http";

export type RuleRow = typeof approvalRules.$inferSelect;

export function ruleView(r: RuleRow) {
  return {
    id: r.id,
    kind: r.kind,
    botId: r.botId,
    text: r.text,
    tool: r.tool,
    conditions: r.conditions,
    status: r.status,
    evidence: r.evidence,
    sentence: ruleSentence({ text: r.text, tool: r.tool, conditions: r.conditions as ApprovalRule["conditions"] }),
    createdAt: r.createdAt,
  };
}

const EFFECTS = ["send", "submit", "buy", "delete", "write", "read"];

/**
 * Validate a rule from the admin form: plain words, a step on the bot's computer (tool "computer": site and action
 * words), or a real tool (or app, or kind of action) with conditions.
 */
export async function cleanRule(
  tx: Tx,
  tenantId: string,
  body: Record<string, unknown>,
): Promise<Pick<RuleRow, "kind" | "text" | "tool" | "conditions" | "botId">> {
  const kind = body.kind;
  if (kind !== "ask" && kind !== "never") throw new HttpError(400, "Choose Ask first or Never ask");
  const text = typeof body.text === "string" ? body.text.replace(/\s+/g, " ").trim() : "";
  const tool = typeof body.tool === "string" ? body.tool.trim() : "";
  if (!text && !tool) throw new HttpError(400, "Write the rule in plain words, or pick an app action");
  if (text && tool) throw new HttpError(400, "A rule is either plain words or an app action, not both");
  if (text && (text.length < 4 || text.length > 300))
    throw new HttpError(400, "Plain-language rules: 4-300 characters");
  if (tool === "computer") {
    // A step on a bot's computer (computer-review.ts): a site, the action's words, or both.
    const raw = (body.conditions && typeof body.conditions === "object" ? body.conditions : {}) as Record<
      string,
      unknown
    >;
    let c: Record<string, unknown>;
    try {
      c = cleanConditions({ site: raw.site, action: raw.action }) as Record<string, unknown>;
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
    if (!c.site && !c.action) throw new HttpError(400, "Give the site, the action, or both");
    if (c.site && !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(String(c.site)))
      throw new HttpError(400, "Write the site as a host name, e.g. x.com");
    const botId = await ruleBot(tx, tenantId, body.botId);
    return { kind, text: null, tool, conditions: c, botId };
  }
  if (tool) {
    const catalog = await toolCatalog(tenantId);
    const ok = tool.startsWith("effect:")
      ? EFFECTS.includes(tool.slice(7))
      : tool.endsWith(".*")
        ? catalog.some((t) => t.connector === tool.slice(0, -2))
        : catalog.some((t) => t.name === tool);
    if (!ok) throw new HttpError(400, `No such tool: ${tool}`);
  }
  let conditions: Record<string, unknown> = {};
  if (tool) {
    try {
      conditions = cleanConditions(body.conditions) as Record<string, unknown>;
    } catch (e) {
      throw new HttpError(400, (e as Error).message);
    }
  }
  const botId = await ruleBot(tx, tenantId, body.botId);
  return { kind, text: text || null, tool: tool || null, conditions, botId };
}

async function ruleBot(tx: Tx, tenantId: string, raw: unknown): Promise<string | null> {
  const botId = typeof raw === "string" && raw ? raw : null;
  if (botId) {
    const [b] = await tx
      .select({ id: bots.id })
      .from(bots)
      .where(and(eq(bots.tenantId, tenantId), eq(bots.id, botId)));
    if (!b) throw new HttpError(404, "No such bot");
  }
  return botId;
}
