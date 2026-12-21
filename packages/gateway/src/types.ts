/**
 * Shared shapes of the MCP gateway. A tenant registers connectors (MCP servers); principals (bots, or a
 * person's own session) call their tools through the gateway, which applies the principal's scope, caps and
 * approvals, and writes every call to the activity log.
 */

export type Access = "read" | "write";

export interface ToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  /** read tools never change anything; write tools create, change, send or delete. */
  access: Access;
  /** Calls of this tool count against the per-day cap with this key, e.g. "send" for email. */
  cap?: string;
  /** A person approves every call, whatever the caller's scope says (e.g. a desktop submit). */
  alwaysApprove?: boolean;
  /**
   * A person approves this call when it returns a reason (e.g. a terminal command that installs software); null
   * lets it run under the scope's own rules. Checked by the gateway before the call, never after an approval.
   */
  approveIf?: (args: Record<string, unknown>, ctx: CallContext) => Promise<string | null> | string | null;
  /** The call log keeps no text of this tool's results, not even of an error (a terminal command's output). */
  quietResult?: boolean;
  /**
   * For an alwaysApprove tool: the facts of the held call (what it would do, where), read without doing it. With a
   * GatewayJudge the gateway asks the judge first; the call then waits for a person only when the workspace's review
   * settings say so (a held step on a bot's computer: confirmed_action). Without either, a person approves each call.
   */
  review?: (args: Record<string, unknown>, ctx: CallContext) => Promise<Record<string, unknown> | null>;
}

/** The workspace's review settings for held calls (Settings → Permissions); the web app gives one to the Gateway. */
export interface GatewayJudge {
  judge(c: {
    tenantId: string;
    principal: Principal;
    connector: ConnectorRecord;
    tool: string;
    args: Record<string, unknown>;
    /** ToolDef.review's answer, or null when it could not be read. */
    facts: Record<string, unknown> | null;
  }): Promise<{ go: boolean; reason: string | null; summary?: string | null }>;
}

export interface ToolResult {
  content: { type: "text"; text: string }[];
  isError?: boolean;
}

/** Who a connector is serving on this call (only connectors that keep per-caller state use it: saved logins). */
export interface CallContext {
  tenantId: string;
  principal: Principal;
  /**
   * Values a person gave through a secure form (the bots' form.request) that are in this call's arguments. They are
   * kept out of the call log, approvals and error texts; a desktop types them with the recording paused.
   */
  hidden?: string[];
}

/** A running connector for one tenant: our own TypeScript code or a client of an external MCP server. */
export interface ConnectorInstance {
  listTools(): Promise<ToolDef[]>;
  callTool(name: string, args: Record<string, unknown>, ctx?: CallContext): Promise<ToolResult>;
  close?(): Promise<void>;
}

export interface ConnectorRecord {
  id: string;
  tenantId: string;
  handle: string;
  kind: string;
  name: string;
  config: Record<string, unknown>;
  secretsEnc: string | null;
  status: string;
  /** Spaces that may use it; empty or absent = every space. */
  spaceIds?: string[];
}

/** Who is calling: "bot:<id>" (bearer token) or "user:<id>" (a signed-in person's own session). */
export interface Principal {
  key: string;
  kind: "bot" | "user";
  id: string;
  /** Display name (bot name or email) for the activity log. */
  label: string;
  /** Set for user principals; written as the activity log actor. */
  userId?: string;
  email?: string;
}

export interface Scope {
  connectorId: string;
  principal: string;
  access: "read" | "readwrite";
  tools: string[];
  approvalTools: string[];
  caps: Record<string, number>;
}

export interface CallLog {
  tenantId: string;
  connector: ConnectorRecord;
  principal: Principal;
  tool: string;
  argsSummary: string;
  resultBytes: number;
  status: "ok" | "error" | "denied" | "cap_reached" | "approval_required";
  reason?: string;
  capKey?: string;
  approvalId?: string;
  ms: number;
}

export interface Approval {
  id: string;
  tenantId: string;
  connectorId: string;
  principal: string;
  tool: string;
  args: Record<string, unknown>;
  argsSummary: string;
  status: "pending" | "approved" | "rejected" | "failed";
  decidedBy?: string | null;
  resultSummary?: string | null;
  createdAt: Date;
}

/**
 * Persistence the gateway needs. Every method takes the tenant id and must only ever touch that tenant's
 * rows (the Postgres store runs each call inside withTenant(), so RLS backs this up).
 */
export interface GatewayStore {
  listConnectors(tenantId: string): Promise<ConnectorRecord[]>;
  getConnector(tenantId: string, id: string): Promise<ConnectorRecord | null>;
  saveSecrets(tenantId: string, connectorId: string, secretsEnc: string): Promise<void>;
  /** Scopes for any of these principal keys, e.g. ["user:abc", "users"]. */
  scopesFor(tenantId: string, principals: string[]): Promise<Scope[]>;
  /** Successful calls with this cap key by this principal on this connector since `since`. */
  countCalls(
    tenantId: string,
    q: { connectorId: string; principal: string; capKey: string; since: Date },
  ): Promise<number>;
  logCall(entry: CallLog): Promise<void>;
  createApproval(a: Omit<Approval, "createdAt" | "status">): Promise<void>;
  getApproval(tenantId: string, id: string): Promise<Approval | null>;
  /**
   * Moves a pending approval to approved/rejected (returns false if it was no longer pending), or records the
   * outcome (resultSummary given) of one already approved.
   */
  decideApproval(
    tenantId: string,
    id: string,
    d: { status: Approval["status"]; decidedBy: string; resultSummary?: string },
  ): Promise<boolean>;
}

export class GatewayError extends Error {
  constructor(
    message: string,
    readonly code: "not_found" | "denied" | "cap_reached" | "approval_required" | "bad_request" | "unavailable",
    readonly approvalId?: string,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}
