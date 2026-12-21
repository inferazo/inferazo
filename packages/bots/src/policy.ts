import { ALWAYS_APPROVE, type BotPolicy, type Effect, type ToolDef } from "./types";

/** The approval list actually enforced: the bot's own list plus the four effects that always wait. */
export function effectiveApprovalEffects(list: readonly string[]): Effect[] {
  return [...new Set<string>([...ALWAYS_APPROVE, ...list])].filter((e): e is Effect =>
    ["read", "write", "send", "submit", "buy", "delete"].includes(e),
  );
}

/** Tools a bot may see: its connector must be in scope, and non-read tools need read_write. */
export function toolAllowed(policy: Pick<BotPolicy, "scopes">, tool: ToolDef): boolean {
  const scope = policy.scopes[tool.connector];
  if (!scope) return false;
  return tool.effect === "read" || scope === "read_write";
}

export function visibleTools(policy: Pick<BotPolicy, "scopes">, tools: ToolDef[]): ToolDef[] {
  return tools.filter((t) => toolAllowed(policy, t));
}

export function needsApproval(policy: Pick<BotPolicy, "approvalEffects">, tool: ToolDef): boolean {
  return effectiveApprovalEffects(policy.approvalEffects).includes(tool.effect);
}

export type Decision = { kind: "run" } | { kind: "approve" } | { kind: "refuse"; reason: string };

/**
 * Decide what happens to one tool call. Order matters: unknown or out-of-scope tools are refused
 * first, then the per-run tool-call limit, then the send cap (counting sends already done in the
 * last 24 hours plus sends waiting for approval), then approval.
 */
export function decide(
  policy: BotPolicy,
  tool: ToolDef | undefined,
  counts: { toolCallsThisRun: number; sendsLast24h: number; sendsPending: number },
): Decision {
  if (!tool) return { kind: "refuse", reason: "No such tool for this bot." };
  if (!toolAllowed(policy, tool))
    return { kind: "refuse", reason: `This bot is not allowed to use ${tool.name} (${tool.effect}).` };
  if (counts.toolCallsThisRun >= policy.maxToolCalls)
    return { kind: "refuse", reason: `Tool-call limit for this run reached (${policy.maxToolCalls}).` };
  if (tool.effect === "send" && counts.sendsLast24h + counts.sendsPending >= policy.sendCapPerDay)
    return {
      kind: "refuse",
      reason: `Daily send cap reached (${policy.sendCapPerDay} in 24 hours). Nothing was sent.`,
    };
  if (needsApproval(policy, tool)) return { kind: "approve" };
  return { kind: "run" };
}
