/**
 * vault.list_items: which vault items (API keys, secrets, contacts; packages/gateway/src/vault-items.ts) this bot may
 * use, by name, with their notes and field names. Never a value: the bot writes {{vault:Name}} (or
 * {{vault:Name.email}} for one field of a contact) in another tool's arguments and the gateway fills the value in
 * right before that tool runs, then takes it back out of the result.
 *
 * Offered as connector "vault" (on by default for new bots, DEFAULT_BOT_SCOPES). On-prem only: on Inferazo Cloud
 * the list is always empty.
 */
import type { CallContext } from "@inferazo/gateway";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import type { ToolDef } from "./types";

export const VAULT_CONNECTOR = "vault";
export const VAULT_LABEL = "Vault items (API keys, secrets, contacts; never their values)";

export const VAULT_TOOLS: ToolDef[] = [
  {
    name: `${VAULT_CONNECTOR}.list_items`,
    connector: VAULT_CONNECTOR,
    effect: "read",
    description:
      "List the vault items you may use: API keys, secrets (such as an account number) and contacts (name, email, " +
      "phone, address). You never see a value. To use one, write {{vault:Item name}} in another tool's arguments " +
      "(for one field of a contact: {{vault:Item name.email}}); it is filled in when that tool runs, and only with " +
      "the connectors the item allows.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
];

export interface VaultLister {
  list(ctx: CallContext): Promise<{ name: string; kind: string; note: string | null; fields: string[] }[]>;
}

export class VaultGateway implements McpGateway {
  constructor(
    private readonly inner: McpGateway,
    private readonly vault: VaultLister,
  ) {}

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== VAULT_CONNECTOR);
    return [...VAULT_TOOLS, ...rest];
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${VAULT_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    if (name !== `${VAULT_CONNECTOR}.list_items`) return { content: `Unknown tool ${name}`, isError: true };
    const items = await this.vault.list({
      tenantId: ctx.tenantId,
      principal: { key: `bot:${ctx.botId}`, kind: "bot", id: ctx.botId, label: "bot" },
    });
    if (!items.length) return { content: "No vault items are shared with this bot." };
    return {
      content: items
        .map((i) => {
          const how =
            i.kind === "contact" || i.kind === "payment"
              ? i.fields.map((f) => `{{vault:${i.name}.${f}}}`).join(", ")
              : `{{vault:${i.name}}}`;
          const kind = i.kind === "api_key" ? "API key" : i.kind === "payment" ? "payment card" : i.kind;
          const care =
            i.kind === "payment" ? " A person approves every use first; never use it without being asked." : "";
          return `- ${i.name} (${kind})${i.note ? `: ${i.note}` : ""}. Use: ${how}.${care}`;
        })
        .join("\n"),
    };
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (name.startsWith(`${VAULT_CONNECTOR}.`)) return "Lists the vault items this bot may use (names only).";
    return (await this.inner.describeCall?.(ctx, name, args)) ?? null;
  }
}
