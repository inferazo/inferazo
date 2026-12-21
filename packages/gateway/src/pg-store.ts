import {
  connectors,
  currentSpaceScope,
  type Db,
  gatewayApprovals,
  gatewayCalls,
  gatewayScopes,
  logActivity,
  oauthApps,
  withTenant,
} from "@inferazo/db";
import { and, eq, gte, inArray, sql } from "drizzle-orm";
import type { OAuthApp, OAuthProvider } from "./connectors/oauth";
import type { Approval, CallLog, ConnectorRecord, GatewayStore, Scope } from "./types";
import { binding, unseal } from "./vault";

/** Whether an app limited to these spaces is usable in the current space scope (empty list = every space). */
export function inScope(spaceIds: string[], scope = currentSpaceScope()): boolean {
  if (!spaceIds.length || !scope || scope.spaceIds === null) return true;
  return spaceIds.some((s) => scope.spaceIds?.includes(s));
}

/**
 * The gateway's Postgres store. Every method opens a withTenant() transaction (RLS: only that tenant's rows
 * are visible) and also filters by tenant_id explicitly.
 */
export class PgGatewayStore implements GatewayStore {
  constructor(private readonly db: Db) {}

  private toRecord(r: typeof connectors.$inferSelect): ConnectorRecord {
    return {
      id: r.id,
      tenantId: r.tenantId,
      handle: r.handle,
      kind: r.kind,
      name: r.name,
      config: r.config,
      secretsEnc: r.secretsEnc,
      status: r.status,
      spaceIds: r.spaceIds ?? [],
    };
  }

  /**
   * The tenant's connectors that the current space scope may use (packages/db spaces.ts): a person's request in
   * their current space, a bot run in its space. An app limited to some spaces is left out elsewhere; system tasks
   * (no scope) see all of them.
   */
  async listConnectors(tenantId: string) {
    const rows = await withTenant(this.db, tenantId, (tx) =>
      tx.select().from(connectors).where(eq(connectors.tenantId, tenantId)),
    );
    return rows.map((r) => this.toRecord(r)).filter((r) => inScope(r.spaceIds ?? []));
  }

  async getConnector(tenantId: string, id: string) {
    const [r] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(connectors)
        .where(and(eq(connectors.tenantId, tenantId), eq(connectors.id, id))),
    );
    return r ? this.toRecord(r) : null;
  }

  async saveSecrets(tenantId: string, connectorId: string, secretsEnc: string) {
    await withTenant(this.db, tenantId, (tx) =>
      tx
        .update(connectors)
        .set({ secretsEnc, updatedAt: new Date() })
        .where(and(eq(connectors.tenantId, tenantId), eq(connectors.id, connectorId))),
    );
  }

  async scopesFor(tenantId: string, principals: string[]): Promise<Scope[]> {
    if (principals.length === 0) return [];
    const rows = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(gatewayScopes)
        .where(and(eq(gatewayScopes.tenantId, tenantId), inArray(gatewayScopes.principal, principals))),
    );
    return rows.map((r) => ({
      connectorId: r.connectorId,
      principal: r.principal,
      access: r.access as Scope["access"],
      tools: r.tools,
      approvalTools: r.approvalTools,
      caps: r.caps,
    }));
  }

  async countCalls(tenantId: string, q: { connectorId: string; principal: string; capKey: string; since: Date }) {
    const [r] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select({ n: sql<number>`count(*)::int` })
        .from(gatewayCalls)
        .where(
          and(
            eq(gatewayCalls.tenantId, tenantId),
            eq(gatewayCalls.connectorId, q.connectorId),
            eq(gatewayCalls.principal, q.principal),
            eq(gatewayCalls.capKey, q.capKey),
            eq(gatewayCalls.status, "ok"),
            gte(gatewayCalls.createdAt, q.since),
          ),
        ),
    );
    return r?.n ?? 0;
  }

  async logCall(e: CallLog) {
    await withTenant(this.db, e.tenantId, async (tx) => {
      await tx.insert(gatewayCalls).values({
        id: crypto.randomUUID(),
        tenantId: e.tenantId,
        connectorId: e.connector.id,
        principal: e.principal.key,
        tool: e.tool,
        capKey: e.capKey ?? null,
        status: e.status,
      });
      await logActivity(tx, {
        tenantId: e.tenantId,
        actorId: e.principal.kind === "user" ? (e.principal.userId ?? e.principal.id) : null,
        actorEmail: e.principal.kind === "user" ? (e.principal.email ?? null) : null,
        action: "connector.call",
        targetType: "connector",
        targetId: e.connector.id,
        detail: {
          connector: e.connector.name,
          kind: e.connector.kind,
          tool: e.tool,
          args: e.argsSummary,
          resultBytes: e.resultBytes,
          status: e.status,
          by: e.principal.kind === "bot" ? `bot ${e.principal.label}` : e.principal.label,
          ...(e.reason ? { reason: e.reason } : {}),
          ...(e.approvalId ? { approval: e.approvalId } : {}),
          ms: e.ms,
        },
      });
    });
  }

  async createApproval(a: Omit<Approval, "createdAt" | "status">) {
    await withTenant(this.db, a.tenantId, (tx) =>
      tx.insert(gatewayApprovals).values({
        id: a.id,
        tenantId: a.tenantId,
        connectorId: a.connectorId,
        principal: a.principal,
        tool: a.tool,
        args: a.args,
        argsSummary: a.argsSummary,
      }),
    );
  }

  async getApproval(tenantId: string, id: string): Promise<Approval | null> {
    const [r] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(gatewayApprovals)
        .where(and(eq(gatewayApprovals.tenantId, tenantId), eq(gatewayApprovals.id, id))),
    );
    return r ? { ...r, status: r.status as Approval["status"] } : null;
  }

  async decideApproval(
    tenantId: string,
    id: string,
    d: { status: Approval["status"]; decidedBy: string; resultSummary?: string },
  ) {
    const rows = await withTenant(this.db, tenantId, (tx) =>
      tx
        .update(gatewayApprovals)
        .set({
          status: d.status,
          decidedBy: d.decidedBy,
          decidedAt: new Date(),
          ...(d.resultSummary !== undefined ? { resultSummary: d.resultSummary } : {}),
        })
        .where(
          and(
            eq(gatewayApprovals.tenantId, tenantId),
            eq(gatewayApprovals.id, id),
            d.resultSummary === undefined
              ? eq(gatewayApprovals.status, "pending")
              : sql`${gatewayApprovals.status} = 'approved' and ${gatewayApprovals.resultSummary} is null`,
          ),
        )
        .returning({ id: gatewayApprovals.id }),
    );
    return rows.length > 0;
  }

  /** The tenant's own OAuth app for a provider, secret decrypted (bound to tenant + "oauth:<provider>"). */
  async getOAuthApp(tenantId: string, provider: OAuthProvider, key: Buffer): Promise<OAuthApp | null> {
    const [r] = await withTenant(this.db, tenantId, (tx) =>
      tx
        .select()
        .from(oauthApps)
        .where(and(eq(oauthApps.tenantId, tenantId), eq(oauthApps.provider, provider))),
    );
    if (!r) return null;
    const { secret } = unseal<{ secret: string }>(r.clientSecretEnc, key, binding(tenantId, `oauth:${provider}`));
    return { provider, clientId: r.clientId, clientSecret: secret, directoryId: r.directoryId };
  }
}
