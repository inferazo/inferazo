import { decide, pickScope, visible } from "./policy";
import { summariseArgs } from "./summary";
import {
  type ConnectorInstance,
  type ConnectorRecord,
  GatewayError,
  type GatewayJudge,
  type GatewayStore,
  type Principal,
  type ToolDef,
  type ToolResult,
} from "./types";
import type { GatewayVault } from "./vault-items";
import { scrubResult } from "./vault-items";

/** Opens a connector for one tenant. The opener decrypts the record's secrets with the tenant-bound key. */
export type ConnectorOpener = (record: ConnectorRecord) => Promise<ConnectorInstance>;

export interface ListedTool {
  /** "<connector handle>__<tool>" — what MCP clients see. */
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  connectorId: string;
  connectorName: string;
  tool: string;
  access: ToolDef["access"];
  approval: boolean;
}

const SEP = "__";
const DAY_MS = 86_400_000;

export function principalKeys(p: Principal): string[] {
  return p.kind === "user" ? [`user:${p.id}`, "users"] : [`bot:${p.id}`];
}

export function qualifiedName(handle: string, tool: string): string {
  return `${handle}${SEP}${tool}`;
}

function resultBytes(r: ToolResult): number {
  return r.content.reduce((n, c) => n + Buffer.byteLength(c.text ?? "", "utf8"), 0);
}

export function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: "text", text }], ...(isError ? { isError: true } : {}) };
}

/**
 * The MCP gateway: one tool namespace per principal, built only from the caller's own tenant's connectors,
 * filtered by the caller's scope. Every call, refused or not, goes to the activity log.
 */
export class Gateway {
  constructor(
    private readonly store: GatewayStore,
    private readonly open: ConnectorOpener,
    private readonly now: () => Date = () => new Date(),
    /** Fills {{vault:Name}} placeholders right before a connector runs (vault-items.ts). Logs and approvals keep
     *  the placeholder; the value is scrubbed out of what comes back. */
    private readonly vault?: GatewayVault,
    /** Settings → Permissions for held calls whose tool can be reviewed (ToolDef.review): see GatewayJudge. */
    private readonly judge?: GatewayJudge,
  ) {}

  private async toolsOf(c: ConnectorRecord): Promise<{ inst: ConnectorInstance; tools: ToolDef[] }> {
    const inst = await this.open(c);
    return { inst, tools: await inst.listTools() };
  }

  async listTools(tenantId: string, principal: Principal): Promise<ListedTool[]> {
    const conns = (await this.store.listConnectors(tenantId)).filter(
      (c) => c.tenantId === tenantId && c.status === "ready",
    );
    const scopes = await this.store.scopesFor(tenantId, principalKeys(principal));
    const out: ListedTool[] = [];
    for (const c of conns) {
      const scope = pickScope(scopes, c.id, principalKeys(principal));
      if (!scope || scope.tools.length === 0) continue;
      let tools: ToolDef[];
      try {
        tools = (await this.toolsOf(c)).tools;
      } catch {
        continue; // an unreachable server drops out of the list; calls to it report the error
      }
      for (const t of tools) {
        if (!visible(scope, t)) continue;
        out.push({
          name: qualifiedName(c.handle, t.name),
          description: `${c.name}: ${t.description}${scope.approvalTools.includes(t.name) || t.alwaysApprove ? (t.review && this.judge ? " (reviewed under the approval settings before it runs)" : " (a person approves each call)") : ""}`,
          inputSchema: t.inputSchema,
          connectorId: c.id,
          connectorName: c.name,
          tool: t.name,
          access: t.access,
          approval: scope.approvalTools.includes(t.name) || t.alwaysApprove === true,
        });
      }
    }
    return out;
  }

  private async resolve(tenantId: string, name: string) {
    const i = name.indexOf(SEP);
    if (i <= 0) throw new GatewayError(`Unknown tool ${name}`, "not_found");
    const handle = name.slice(0, i);
    const tool = name.slice(i + SEP.length);
    // Only this tenant's connectors are ever looked at: another tenant's handle is simply unknown here.
    const conn = (await this.store.listConnectors(tenantId)).find(
      (c) => c.handle === handle && c.tenantId === tenantId,
    );
    if (!conn) throw new GatewayError(`Unknown tool ${name}`, "not_found");
    return { conn, tool };
  }

  async callTool(
    tenantId: string,
    principal: Principal,
    name: string,
    args: Record<string, unknown> = {},
    opts: { hidden?: string[] } = {},
  ): Promise<ToolResult> {
    const { conn, tool } = await this.resolve(tenantId, name);
    return this.run(tenantId, principal, conn, tool, args, { viaApproval: false, hidden: opts.hidden });
  }

  private async run(
    tenantId: string,
    principal: Principal,
    conn: ConnectorRecord,
    toolName: string,
    args: Record<string, unknown>,
    opts: { viaApproval: boolean; approvedBy?: Principal; approvalId?: string; hidden?: string[] },
  ): Promise<ToolResult> {
    const started = Date.now();
    const hidden = (opts.hidden ?? []).filter((v) => v.length > 0);
    const hide = (t: string) => {
      let out = t;
      for (const v of [...hidden].sort((a, b) => b.length - a.length)) out = out.split(v).join("[form value]");
      return out;
    };
    const argsSummary = hide(summariseArgs(args));
    const base = { tenantId, connector: conn, principal, tool: toolName, argsSummary, approvalId: opts.approvalId };
    const deny = async (reason: string, code: GatewayError["code"], capKey?: string) => {
      const status = code === "cap_reached" ? "cap_reached" : "denied";
      await this.store.logCall({ ...base, resultBytes: 0, status, reason, capKey, ms: Date.now() - started });
      throw new GatewayError(reason, code);
    };
    if (conn.status !== "ready") await deny(`${conn.name} is not connected (${conn.status})`, "unavailable");

    const scopes = await this.store.scopesFor(tenantId, principalKeys(principal));
    const scope = pickScope(scopes, conn.id, principalKeys(principal));
    let inst: ConnectorInstance;
    let tools: ToolDef[];
    try {
      ({ inst, tools } = await this.toolsOf(conn));
    } catch (e) {
      await this.store.logCall({
        ...base,
        resultBytes: 0,
        status: "error",
        reason: (e as Error).message,
        ms: Date.now() - started,
      });
      throw new GatewayError(`${conn.name} could not be reached: ${(e as Error).message}`, "unavailable");
    }
    const def = tools.find((t) => t.name === toolName);
    if (!def) return deny(`Unknown tool ${toolName} on ${conn.name}`, "not_found");

    const d = decide(scope, def);
    if (!d.allow) return deny(d.reason, "denied");
    if (d.cap) {
      const used = await this.store.countCalls(tenantId, {
        connectorId: conn.id,
        principal: principal.key,
        capKey: d.cap.key,
        since: new Date(this.now().getTime() - DAY_MS),
      });
      if (used >= d.cap.limit) {
        return deny(`Daily limit reached: ${d.cap.limit} ${d.cap.key} calls in 24 hours`, "cap_reached", d.cap.key);
      }
    }
    const why =
      !d.approval && !opts.viaApproval && def.approveIf ? await def.approveIf(args, { tenantId, principal }) : null;
    // A reviewable held call (a step on a bot's computer) follows the workspace's review mode and rules: the judge
    // lets it go ahead, or says why a person decides. Anything that fails here means a person decides.
    let verdict: { go: boolean; reason: string | null; summary?: string | null } | null = null;
    if (d.approval && !why && !opts.viaApproval && !hidden.length && def.review && this.judge) {
      const ctx = { tenantId, principal };
      const facts = await def.review(args, ctx).catch(() => null);
      verdict = await this.judge
        .judge({ tenantId, principal, connector: conn, tool: toolName, args, facts })
        .catch(() => ({ go: false, reason: "The review could not be done, so a person decides." }));
    }
    const reviewedOk = verdict?.go === true;
    if ((d.approval || why) && !opts.viaApproval && !reviewedOk) {
      // A held call keeps its arguments until a person decides: never with a value from a secure form in them.
      if (hidden.length)
        return deny(
          `${toolName} needs an approval here, so it cannot carry a value from a secure form. Ask an admin to change the approval setting, or a person to do this step.`,
          "denied",
        );
      const id = crypto.randomUUID();
      await this.store.createApproval({
        id,
        tenantId,
        connectorId: conn.id,
        principal: principal.key,
        tool: toolName,
        args,
        argsSummary: why
          ? `${argsSummary} (needs approval: ${why})`.slice(0, 1000)
          : verdict
            ? [verdict.summary, verdict.reason, argsSummary].filter(Boolean).join(" · ").slice(0, 1000)
            : argsSummary,
      });
      await this.store.logCall({
        ...base,
        approvalId: id,
        resultBytes: 0,
        status: "approval_required",
        capKey: d.cap?.key,
        ms: Date.now() - started,
      });
      throw new GatewayError(
        `Waiting for a person to approve ${toolName}${why ? ` (${why})` : ""} (approval ${id})`,
        "approval_required",
        id,
      );
    }

    let result: ToolResult;
    let secrets: { value: string; label: string }[] = [];
    try {
      let callArgs = args;
      if (this.vault) {
        ({ args: callArgs, secrets } = await this.vault.inject(tenantId, principal, conn, toolName, args, {
          approvedByPerson: opts.viaApproval,
        }));
      }
      result = await inst.callTool(toolName, callArgs, { tenantId, principal, ...(hidden.length ? { hidden } : {}) });
    } catch (e) {
      result = textResult(`Error: ${hide((e as Error).message)}`, true);
    }
    if (hidden.length) result = { ...result, content: result.content.map((c) => ({ ...c, text: hide(c.text) })) };
    result = scrubResult(result, secrets);
    await this.store.logCall({
      ...base,
      resultBytes: resultBytes(result),
      status: result.isError ? "error" : "ok",
      reason: result.isError ? (def.quietResult ? "error" : result.content[0]?.text.slice(0, 300)) : undefined,
      capKey: d.cap?.key,
      ms: Date.now() - started,
    });
    return result;
  }

  /** A person approves a held call: it runs once, with the arguments it was held with, as the original caller. */
  async approve(tenantId: string, approvalId: string, decider: Principal, requester: Principal): Promise<ToolResult> {
    const a = await this.store.getApproval(tenantId, approvalId);
    if (!a || a.tenantId !== tenantId) throw new GatewayError("Approval not found", "not_found");
    if (a.principal !== requester.key) throw new GatewayError("Approval does not belong to this caller", "bad_request");
    const claimed = await this.store.decideApproval(tenantId, approvalId, {
      status: "approved",
      decidedBy: decider.key,
    });
    if (!claimed) throw new GatewayError("This approval was already decided", "bad_request");
    const conn = await this.store.getConnector(tenantId, a.connectorId);
    if (!conn || conn.tenantId !== tenantId) throw new GatewayError("Connector not found", "not_found");
    try {
      const r = await this.run(tenantId, requester, conn, a.tool, a.args, {
        viaApproval: true,
        approvedBy: decider,
        approvalId,
      });
      await this.store.decideApproval(tenantId, approvalId, {
        status: r.isError ? "failed" : "approved",
        decidedBy: decider.key,
        resultSummary: (r.content[0]?.text ?? "").slice(0, 300),
      });
      return r;
    } catch (e) {
      await this.store.decideApproval(tenantId, approvalId, {
        status: "failed",
        decidedBy: decider.key,
        resultSummary: (e as Error).message.slice(0, 300),
      });
      throw e;
    }
  }

  async reject(tenantId: string, approvalId: string, decider: Principal): Promise<void> {
    const ok = await this.store.decideApproval(tenantId, approvalId, { status: "rejected", decidedBy: decider.key });
    if (!ok) throw new GatewayError("Approval not found or already decided", "not_found");
  }
}
