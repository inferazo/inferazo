import type { Approval, CallLog, ConnectorRecord, GatewayStore, Scope } from "./types";

/** In-memory store for tests and for running the gateway without a database. */
export class MemoryStore implements GatewayStore {
  connectors: ConnectorRecord[] = [];
  scopes: (Scope & { tenantId: string })[] = [];
  calls: CallLog[] = [];
  approvals: Approval[] = [];

  async listConnectors(tenantId: string) {
    return this.connectors.filter((c) => c.tenantId === tenantId);
  }
  async getConnector(tenantId: string, id: string) {
    return this.connectors.find((c) => c.tenantId === tenantId && c.id === id) ?? null;
  }
  async saveSecrets(tenantId: string, connectorId: string, secretsEnc: string) {
    const c = await this.getConnector(tenantId, connectorId);
    if (c) c.secretsEnc = secretsEnc;
  }
  async scopesFor(tenantId: string, principals: string[]) {
    return this.scopes.filter((s) => s.tenantId === tenantId && principals.includes(s.principal));
  }
  async countCalls(tenantId: string, q: { connectorId: string; principal: string; capKey: string; since: Date }) {
    return this.calls.filter(
      (c) =>
        c.tenantId === tenantId &&
        c.connector.id === q.connectorId &&
        c.principal.key === q.principal &&
        c.capKey === q.capKey &&
        c.status === "ok",
    ).length;
  }
  async logCall(entry: CallLog) {
    this.calls.push(entry);
  }
  async createApproval(a: Omit<Approval, "createdAt" | "status">) {
    this.approvals.push({ ...a, status: "pending", createdAt: new Date() });
  }
  async getApproval(tenantId: string, id: string) {
    return this.approvals.find((a) => a.tenantId === tenantId && a.id === id) ?? null;
  }
  async decideApproval(
    tenantId: string,
    id: string,
    d: { status: Approval["status"]; decidedBy: string; resultSummary?: string },
  ) {
    const a = await this.getApproval(tenantId, id);
    if (!a) return false;
    if (a.status === "pending" || (a.status === "approved" && d.resultSummary !== undefined && !a.resultSummary)) {
      a.status = d.status;
      a.decidedBy = d.decidedBy;
      if (d.resultSummary !== undefined) a.resultSummary = d.resultSummary;
      return true;
    }
    return false;
  }
}
