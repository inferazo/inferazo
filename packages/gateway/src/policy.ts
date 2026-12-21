import type { Scope, ToolDef } from "./types";

/** Per-day limits applied when a scope lists a capped tool without saying how many. */
export const DEFAULT_CAPS: Record<string, number> = { send: 20, create_event: 50 };

export type Decision =
  | { allow: false; reason: string; code: "denied" }
  | { allow: true; approval: boolean; cap?: { key: string; limit: number } };

/** The most specific scope wins: a person's own row over the "users" row for every member. */
export function pickScope(scopes: Scope[], connectorId: string, principalKeys: string[]): Scope | undefined {
  for (const key of principalKeys) {
    const s = scopes.find((x) => x.connectorId === connectorId && x.principal === key);
    if (s) return s;
  }
  return undefined;
}

export function decide(scope: Scope | undefined, tool: ToolDef): Decision {
  if (!scope) return { allow: false, code: "denied", reason: "This connector is not shared with you" };
  if (!scope.tools.includes(tool.name))
    return { allow: false, code: "denied", reason: `${tool.name} is not on the allow-list` };
  if (tool.access === "write" && scope.access === "read") {
    return {
      allow: false,
      code: "denied",
      reason: `${tool.name} changes data and this connector is read-only for you`,
    };
  }
  const approval = scope.approvalTools.includes(tool.name) || tool.alwaysApprove === true;
  if (!tool.cap) return { allow: true, approval };
  const limit = scope.caps[tool.cap] ?? DEFAULT_CAPS[tool.cap] ?? 0;
  return { allow: true, approval, cap: { key: tool.cap, limit } };
}

/** Whether a tool should appear in tools/list for this scope (refused tools are hidden, not just refused). */
export function visible(scope: Scope | undefined, tool: ToolDef): boolean {
  return decide(scope, tool).allow;
}

/** The scope a new connector starts with for every member: read tools on, drafts on, sending and other writes off. */
export function defaultScope(tools: ToolDef[], draftTools: string[] = []): Omit<Scope, "connectorId" | "principal"> {
  const reads = tools.filter((t) => t.access === "read").map((t) => t.name);
  const drafts = tools.filter((t) => draftTools.includes(t.name)).map((t) => t.name);
  return {
    access: drafts.length ? "readwrite" : "read",
    tools: [...reads, ...drafts],
    approvalTools: [],
    caps: {},
  };
}
