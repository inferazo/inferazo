/**
 * The bot runner: pi agent core's loop, run inside the sandbox container. It knows one address, the
 * broker, and one secret, its run token. The model is served by the broker (an OpenAI-compatible
 * endpoint that forwards to the tenant's model with ZDR routing and the spend cap), and every tool
 * call is a POST to the broker, which checks scopes, limits, send caps and approvals and then calls
 * the MCP gateway. Nothing in here can reach an app, a key or the database.
 *
 * Imports only pi and node built-ins, so it bundles into one file for the sandbox image.
 */
import {
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  runAgentLoop,
  runAgentLoopContinue,
} from "@mariozechner/pi-agent-core";
import type { Message, Model } from "@mariozechner/pi-ai";
import { Type } from "typebox";
import { runSkillScript } from "./script-runner";
import type { FinishRequest, ProgressRequest, RunSpec, ToolCallReply } from "./types";

/**
 * The answer to a call made in the same turn after one that waits for approval. Until 21 Dec 2026 it said "Not run: an
 * earlier step is waiting for a person's approval. Stop here.", and after the approval a bot asked for four task cards
 * added one and told the person the other three were "waiting on your approval in the queue": nothing was queued, they
 * were simply not done. Now it says so, and tells the bot to make the call again once it continues.
 */
export const HELD_BACK =
  "Held back, not done: an earlier call in this turn waits for a person's approval, so this one was not run and is NOT waiting for approval. Stop for now. When you continue after the decision, make this call again if it is still needed.";

export interface RunnerOptions {
  brokerUrl: string;
  token: string;
  fetch?: typeof fetch;
  /**
   * Skill scripts run only when the runner is inside the bot sandbox (runner-main.ts sets this). The in-process
   * runner used in development and tests never runs them: that would be the worker's own machine.
   */
  allowScripts?: boolean;
}

/** How often the reply so far is sent to the room while the model writes. */
export const PROGRESS_EVERY_MS = 400;

/** "workspace.search_documents" -> "Using workspace: search documents…", the muted line under a working reply. */
export function activityLine(tool: string): string {
  const [server, action] = tool.includes(".")
    ? [tool.slice(0, tool.indexOf(".")), tool.slice(tool.indexOf(".") + 1)]
    : ["", tool];
  const words = (action ?? "").replace(/[_-]+/g, " ").trim();
  return `Using ${server ? `${server}: ` : ""}${words}…`;
}

/** OpenAI function names allow [a-zA-Z0-9_-]; gateway tools are "connector.action". */
export const fnName = (tool: string) => tool.replace(/[^a-zA-Z0-9_-]/g, "__");

function brokerModel(brokerUrl: string, id: string): Model<"openai-completions"> {
  return {
    id,
    name: id,
    api: "openai-completions",
    provider: "inferazo-broker",
    baseUrl: `${brokerUrl.replace(/\/+$/, "")}/v1`,
    reasoning: false,
    input: ["text"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    contextWindow: 65_536,
    maxTokens: 4096,
    compat: {
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      maxTokensField: "max_tokens",
      supportsStrictMode: false,
    },
  };
}

const text = (m: AgentMessage): string =>
  m.role === "assistant"
    ? m.content
        .filter((c) => c.type === "text")
        .map((c) => (c as { text: string }).text)
        .join("")
    : "";

export async function runBot(opts: RunnerOptions): Promise<FinishRequest> {
  const f = opts.fetch ?? fetch;
  const base = opts.brokerUrl.replace(/\/+$/, "");
  const call = async <T>(path: string, body?: unknown): Promise<T> => {
    const res = await f(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${opts.token}`, "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`broker ${path} returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
    return (await res.json()) as T;
  };

  const spec = await call<RunSpec>("/run/spec");

  // Live progress for the room: at most one request in flight, the newest state wins, failures never stop the run.
  let latest: ProgressRequest | null = null;
  let inFlight: Promise<void> | null = null;
  let lastSent = 0;
  const pump = () => {
    if (inFlight || !latest) return;
    const wait = Math.max(0, PROGRESS_EVERY_MS - (Date.now() - lastSent));
    inFlight = new Promise<void>((r) => setTimeout(r, wait))
      .then(async () => {
        const body = latest;
        latest = null;
        lastSent = Date.now();
        if (body) await call("/run/progress", body).catch(() => {});
      })
      .finally(() => {
        inFlight = null;
        pump();
      });
  };
  const progress = (p: ProgressRequest) => {
    latest = { ...(latest ?? {}), ...p };
    pump();
  };
  const flush = async () => {
    while (inFlight) await inFlight;
  };
  let paused = false;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), spec.maxMinutes * 60_000);

  const tools: AgentTool[] = spec.tools.map((t) => ({
    name: fnName(t.name),
    label: t.name,
    description: `${t.description} (${t.effect === "read" ? "read only" : t.effect})`,
    parameters: Type.Unsafe(t.inputSchema as any),
    executionMode: "sequential",
    async execute(toolCallId, params) {
      if (paused) {
        return {
          content: [{ type: "text", text: HELD_BACK }],
          details: { status: "skipped" },
        };
      }
      const r = await call<ToolCallReply>("/run/tool", {
        toolCallId,
        name: t.name,
        args: (params ?? {}) as Record<string, unknown>,
      });
      if (r.status === "approval_required") paused = true;
      if (r.status === "error") throw new Error(r.content);
      if (r.status === "run_local") {
        const out = opts.allowScripts
          ? await runSkillScript(r.script)
          : "Not run: skill scripts run only inside the bot sandbox, and this server runs bots without one (development).";
        return { content: [{ type: "text", text: out }], details: { status: "ok" } };
      }
      return { content: [{ type: "text", text: r.content }], details: { status: r.status } };
    },
  }));

  const model = brokerModel(base, spec.model);
  const config = {
    model,
    apiKey: opts.token,
    temperature: 0,
    toolExecution: "sequential" as const,
    convertToLlm: (msgs: AgentMessage[]) =>
      msgs.filter((m): m is Message => m.role === "user" || m.role === "assistant" || m.role === "toolResult"),
    // Stop after the turn in which a tool asked for approval; the broker resumes the run later.
    shouldStopAfterTurn: () => paused,
  };
  const context = { systemPrompt: spec.systemPrompt, messages: [...(spec.messages as AgentMessage[])], tools };
  let all: AgentMessage[] = [];
  let error: string | undefined;
  try {
    const emit = (ev: AgentEvent) => {
      if (ev.type === "message_update" && ev.message.role === "assistant") {
        const t = text(ev.message);
        if (t) progress({ text: t });
      } else if (ev.type === "tool_execution_start") {
        const label = spec.tools.find((x) => fnName(x.name) === ev.toolName)?.name ?? ev.toolName;
        progress({ activity: activityLine(label) });
      } else if (ev.type === "tool_execution_end") progress({ activity: null });
    };
    if (spec.input !== undefined) {
      const fresh = await runAgentLoop(
        [{ role: "user", content: spec.input, timestamp: Date.now() }],
        context,
        config,
        emit,
        controller.signal,
      );
      all = [...(spec.messages as AgentMessage[]), ...fresh];
    } else {
      const more = await runAgentLoopContinue(context, config, emit, controller.signal);
      all = [...(spec.messages as AgentMessage[]), ...more];
    }
  } catch (e) {
    error = (e as Error).message;
    all = context.messages;
  } finally {
    clearTimeout(timer);
  }
  const last = [...all].reverse().find((m) => m.role === "assistant");
  if (last && last.role === "assistant" && last.stopReason === "error") error ??= last.errorMessage ?? "model error";
  if (controller.signal.aborted) error ??= `Stopped: time limit (${spec.maxMinutes} min) reached`;
  latest = null;
  await flush();
  const finish: FinishRequest = { messages: all, text: last ? text(last) : "", paused, error };
  await call("/run/finish", finish);
  return finish;
}
