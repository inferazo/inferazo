import type { ToolDef } from "./types";

/**
 * Every tool a bot uses goes through the MCP gateway (milestone 3, packages/gateway): it holds the
 * office's keys, runs the per-app MCP servers and logs each call. Bots only see this interface.
 * The broker calls it on the trusted side; the sandbox never talks to the gateway or an app directly.
 *
 * Until the M3 gateway is merged the worker uses StubGateway (GATEWAY=stub), which has fake mail,
 * calendar and files tools that record calls in memory. It is for tests and demos and touches nothing.
 */
export interface GatewayCallContext {
  tenantId: string;
  botId: string;
  runId: string;
  /** Who the call is made for: "bot:<id>", or "user:<id>" when a person approved it. */
  actor: string;
  /**
   * Values from a secure form put into this call's arguments (forms.ts): the gateway keeps them out of its call log
   * and error texts. The broker also removes them from the answer the bot sees.
   */
  hidden?: string[];
}

export interface GatewayResult {
  content: string;
  isError?: boolean;
}

export interface McpGateway {
  listTools(tenantId: string): Promise<ToolDef[]>;
  callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult>;
  /**
   * Optional: what a call would do, in plain words, for the approval card (e.g. a new routine's schedule). Throws a
   * readable error when the call is invalid, so the bot is told before a person is asked.
   */
  describeCall?(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<string | null>;
  /**
   * Optional: a tool's own rule before the approval decision (the bot inbox's sending limits, bot-inbox.ts): refuse
   * (nothing is asked or done), ask a person whatever the approval mode, allow without asking, or null (the mode
   * decides).
   */
  precheck?(
    ctx: GatewayCallContext,
    name: string,
    args: Record<string, unknown>,
  ): Promise<{ refuse: string } | { ask: string } | { allow: string } | null>;
}

const obj = (props: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: props,
  required,
  additionalProperties: false,
});
const str = (description: string) => ({ type: "string", description });

export const STUB_TOOLS: ToolDef[] = [
  {
    name: "mail.list",
    connector: "mail",
    effect: "read",
    description: "List the newest emails in the shared mailbox (id, from, subject).",
    inputSchema: obj({}),
  },
  {
    name: "mail.read",
    connector: "mail",
    effect: "read",
    description: "Read one email by id.",
    inputSchema: obj({ id: str("Email id from mail.list") }, ["id"]),
  },
  {
    name: "mail.draft",
    connector: "mail",
    effect: "write",
    description: "Save a reply as a draft in the mailbox (a person sends it).",
    inputSchema: obj({ to: str("Recipient"), subject: str("Subject"), body: str("Body") }, ["to", "subject", "body"]),
  },
  {
    name: "mail.send",
    connector: "mail",
    effect: "send",
    description: "Send an email.",
    inputSchema: obj({ to: str("Recipient"), subject: str("Subject"), body: str("Body") }, ["to", "subject", "body"]),
  },
  {
    name: "calendar.add",
    connector: "calendar",
    effect: "write",
    description: "Add an event to the shared calendar.",
    inputSchema: obj({ title: str("Title"), date: str("ISO date") }, ["title", "date"]),
  },
  {
    name: "files.delete",
    connector: "files",
    effect: "delete",
    description: "Delete a file from a shared folder.",
    inputSchema: obj({ path: str("Path") }, ["path"]),
  },
];

export interface StubEmail {
  id: string;
  from: string;
  subject: string;
  body: string;
}

/** In-memory gateway for tests and demos. `calls` records every call that actually ran. */
export class StubGateway implements McpGateway {
  readonly calls: { ctx: GatewayCallContext; name: string; args: Record<string, unknown> }[] = [];
  inbox: StubEmail[] = [
    {
      id: "m1",
      from: "a.reyes@example.com",
      subject: "Invoice 4471 still unpaid?",
      body: "Hello, could you check whether invoice 4471 was paid? Thanks, Ana",
    },
  ];

  async listTools(): Promise<ToolDef[]> {
    return STUB_TOOLS;
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!STUB_TOOLS.some((t) => t.name === name)) return { content: `Unknown tool ${name}`, isError: true };
    this.calls.push({ ctx, name, args });
    switch (name) {
      case "mail.list":
        return { content: JSON.stringify(this.inbox.map(({ id, from, subject }) => ({ id, from, subject }))) };
      case "mail.read": {
        const m = this.inbox.find((x) => x.id === args.id);
        return m ? { content: JSON.stringify(m) } : { content: "No such email", isError: true };
      }
      case "mail.draft":
        return { content: `Draft saved for ${String(args.to)}.` };
      case "mail.send":
        return { content: `Sent to ${String(args.to)}.` };
      case "calendar.add":
        return { content: `Added "${String(args.title)}" on ${String(args.date)}.` };
      case "files.delete":
        return { content: `Deleted ${String(args.path)}.` };
    }
    return { content: "Not implemented", isError: true };
  }

  ran(name: string) {
    return this.calls.filter((c) => c.name === name);
  }
}
