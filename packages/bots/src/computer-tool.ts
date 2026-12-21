/**
 * The computer tool: a bot with a computer does any task that needs a browser or a desktop on it, straight from the
 * chat, the way Grok Bot does (decided 18 Dec 2026; it replaced the "no-connector fallback" do_on_computer).
 *
 * `<computer handle>.use` is listed for each of the workspace's computers (connector kind "computer"), so only bots
 * whose scope includes that computer with read-write see it (Computers enabled for that bot). Its effect is "write":
 * the bot's own approval list and approval mode decide whether a person or the approval model checks the call first,
 * like any other tool. Risky steps inside the session (sending, submitting, buying, deleting) still wait for a person,
 * step by step.
 *
 * The call never blocks the run. The worker asks the web app (internal API, a bearer token derived from APP_SECRET)
 * to start a session; the web app checks again (Computers on here, the bot's scope on the computer, the site rules),
 * starts it and watches it. The tool answers "started" at once and the bot replies with a short "On it" message. The
 * web app then posts at most a few short progress messages into the same chat (written by a model from the step log),
 * an inline card when a step waits for approval or the computer needs a person, and when the session ends a new run
 * of the bot with the result, so the bot answers in the chat with the recording and any downloaded files under it
 * (apps/web/lib/server/computer-chat.ts; the pure parts are in computer-chat.ts here).
 *
 * Connector errors that look like a missing or expired sign-in get a hint that the computer is an option.
 */
import { createHmac } from "node:crypto";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import type { ToolDef } from "./types";

/** The tool's action name: `<computer handle>.use`. */
export const COMPUTER_TOOL = "use";
/** The retired fallback's name: still accepted, so a call approved before the change runs as the new tool. */
export const OLD_FALLBACK_TOOL = "do_on_computer";

export function internalComputerToken(appSecret: string): string {
  return createHmac("sha256", appSecret).update("inferazo:computer-fallback:v1").digest("hex");
}

export interface ComputerStart {
  task: string;
  /** Where to start, when the bot knows (an address); else the computer starts on its home page. */
  site: string | null;
  /** The service by name, when the task is about one (Outlook, Xero). */
  service: string | null;
  /** Why a computer and not a connector: none is connected, or its sign-in expired. Optional. */
  reason: "no_connector" | "expired" | null;
}

export interface ComputerToolDeps {
  /** The workspace's computers: their connector handles and names. */
  computers(tenantId: string): Promise<{ handle: string; name: string }[]>;
  /** Start a session through the web app (which then reports in the chat); answers its id or a readable refusal. */
  start(ctx: GatewayCallContext, b: ComputerStart & { computer: string }): Promise<{ sessionId: string }>;
}

const str = (description: string) => ({ type: "string", description });

export function computerTool(c: { handle: string; name: string }): ToolDef {
  return {
    name: `${c.handle}.${COMPUTER_TOOL}`,
    connector: c.handle,
    effect: "write",
    description:
      `${c.name}: your own computer with a browser. Use it whenever a task needs a web browser or a desktop app and ` +
      "none of your other tools can do it (looking something up on a site, filling in a web form, downloading a file, " +
      "working in a service that has no connector here or whose connector has expired). Give the whole task in plain " +
      "words, and the address to start from when you know it. The computer works for a few minutes on its own: this " +
      "tool only starts it and answers at once. Then reply with one short message saying what you are doing; progress " +
      "and the result are posted in this conversation and you get another turn with the result. Sends, form submits, " +
      "purchases and deletes inside still wait for a person's OK.",
    inputSchema: {
      type: "object",
      properties: {
        task: str("What to do on the computer, in full, as you would tell an assistant"),
        site: str("Optional: the address to start from, e.g. https://outlook.office.com/"),
        service: str("Optional: the service by name, e.g. Outlook"),
        reason: {
          type: "string",
          enum: ["no_connector", "expired"],
          description: "Optional: a connector is missing (no_connector) or its sign-in expired (expired)",
        },
      },
      required: ["task"],
      additionalProperties: false,
    },
  };
}

export function parseComputerTask(args: Record<string, unknown>): ComputerStart {
  const service =
    String(args.service ?? "")
      .trim()
      .slice(0, 80) || null;
  const task = String(args.task ?? "").trim();
  if (!task) throw new Error("say what to do on the computer");
  if (task.length > 1000) throw new Error("keep the task under 1,000 characters");
  let site: string | null = null;
  const raw = String(args.site ?? "").trim();
  if (raw) {
    const withScheme = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
    let u: URL;
    try {
      u = new URL(withScheme);
    } catch {
      throw new Error("the start address is not a web address");
    }
    if (!u.hostname.includes(".") || (u.protocol !== "https:" && u.protocol !== "http:"))
      throw new Error("the start address is not a web address");
    site = u.toString();
  }
  const reason = args.reason === "expired" ? "expired" : args.reason === "no_connector" ? "no_connector" : null;
  return { task, site, service, reason };
}

/** The approval card's words (shown only when the bot's approval settings ask for it). */
export function describeComputerTask(f: ComputerStart): string {
  const where = f.site ? ` (starting at ${new URL(f.site).hostname})` : "";
  const why =
    f.reason === "expired" && f.service
      ? `My ${f.service} connector has expired, so I'd do this on my computer instead`
      : f.reason === "no_connector" && f.service
        ? `I don't have ${/^[aeiou]/i.test(f.service) ? "an" : "a"} ${f.service} connector, so I'd do this on my computer`
        : "I'd use my computer for this";
  return `${why}${where}: ${f.task.slice(0, 400)}. Allow?`;
}

/** What the bot is told right after the session started: reply briefly and do not wait. */
export function startedReply(sessionId: string): string {
  return [
    `Started on your computer (session ${sessionId}). The person can watch it live with the "Bot's computer" button.`,
    "Now reply with ONE short message: what you will do and that it takes a few minutes in the browser, for example \"On it — I'll find the opening hours on the supplier's site. This will take a few minutes in the browser.\"",
    "Do not wait, check on it or start it again: short progress notes and the result are posted in this conversation, and you get a new turn with the result to answer from.",
  ].join(" ");
}

const AUTH_ERROR =
  /(expired|not connected|reconnect|sign in again|unauthori[sz]ed|invalid_grant|\b401\b|token.*(revoked|invalid))/i;

export class ComputerToolGateway implements McpGateway {
  constructor(
    private readonly inner: McpGateway,
    private readonly d: ComputerToolDeps,
  ) {}

  private async computers(tenantId: string) {
    try {
      return await this.d.computers(tenantId);
    } catch {
      return [];
    }
  }

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = await this.inner.listTools(tenantId);
    return [...rest, ...(await this.computers(tenantId)).map(computerTool)];
  }

  private async which(tenantId: string, name: string) {
    const i = name.lastIndexOf(".");
    if (i <= 0) return null;
    const action = name.slice(i + 1);
    if (action !== COMPUTER_TOOL && action !== OLD_FALLBACK_TOOL) return null;
    const handle = name.slice(0, i);
    return (await this.computers(tenantId)).find((c) => c.handle === handle) ?? null;
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (await this.which(ctx.tenantId, name)) return describeComputerTask(parseComputerTask(args));
    return (await this.inner.describeCall?.(ctx, name, args)) ?? null;
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    const c = await this.which(ctx.tenantId, name);
    if (!c) {
      const r = await this.inner.callTool(ctx, name, args);
      if (r.isError && AUTH_ERROR.test(r.content)) {
        const pcs = await this.computers(ctx.tenantId);
        if (pcs.length)
          return {
            ...r,
            content: `${r.content}\n(You can do this on your computer instead: ${pcs[0]!.handle}.${COMPUTER_TOOL}, with reason "expired".)`,
          };
      }
      return r;
    }
    let f: ComputerStart;
    try {
      f = parseComputerTask(args);
    } catch (e) {
      return { content: `Not started: ${(e as Error).message}.`, isError: true };
    }
    try {
      const { sessionId } = await this.d.start(ctx, { ...f, computer: c.handle });
      return { content: startedReply(sessionId) };
    } catch (e) {
      return { content: `The computer could not take this on: ${(e as Error).message}`, isError: true };
    }
  }
}

/** The worker's side of the web app's internal API (apps/web/app/api/internal/computer-fallback). */
export function webComputerDeps(
  base: string,
  appSecret: string,
  computers: ComputerToolDeps["computers"],
  f: typeof fetch = fetch,
): ComputerToolDeps {
  const url = `${base.replace(/\/+$/, "")}/api/internal/computer-fallback`;
  const headers = { authorization: `Bearer ${internalComputerToken(appSecret)}`, "content-type": "application/json" };
  return {
    computers,
    async start(ctx, b) {
      const r = await f(url, {
        method: "POST",
        headers,
        body: JSON.stringify({ tenantId: ctx.tenantId, botId: ctx.botId, runId: ctx.runId, actor: ctx.actor, ...b }),
      });
      const j = (await r.json().catch(() => ({}))) as { sessionId?: string; error?: string };
      if (!r.ok || !j.sessionId) throw new Error(j.error ?? `the web app answered ${r.status}`);
      return { sessionId: j.sessionId };
    },
  };
}
