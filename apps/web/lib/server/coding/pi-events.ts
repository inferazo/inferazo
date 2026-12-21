/**
 * pi's `--mode json` output: one JSON event per line (session, agent_start, turn_start, message_start/update/end,
 * tool_execution_start/update/end, turn_end, agent_end, agent_settled). We keep what a person needs to follow
 * the work: one short step per tool call, whether it failed, and the agent's last answer.
 */
export interface Step {
  tool: string;
  summary: string;
  failed?: boolean;
}

export interface PiOutcome {
  steps: Step[];
  reply: string;
  usage: { input: number; output: number };
}

function short(v: unknown, n = 120): string {
  const s = typeof v === "string" ? v : JSON.stringify(v ?? "");
  const one = s.replace(/\s+/g, " ").trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}

export function stepSummary(tool: string, args: Record<string, unknown>): string {
  switch (tool) {
    case "bash":
      return `ran ${short(args.command, 100)}`;
    case "read":
      return `read ${short(args.path)}`;
    case "edit":
      return `edited ${short(args.path)}`;
    case "write":
      return `wrote ${short(args.path)}`;
    case "ls":
      return `listed ${short(args.path ?? ".")}`;
    case "grep":
      return `searched for ${short(args.pattern, 60)}${args.path ? ` in ${short(args.path)}` : ""}`;
    case "find":
      return `found files matching ${short(args.pattern, 60)}`;
    default:
      return `${tool} ${short(args, 80)}`;
  }
}

export function parsePiEvents(stdout: string): PiOutcome {
  const steps: Step[] = [];
  const byId = new Map<string, Step>();
  let reply = "";
  const usage = { input: 0, output: 0 };
  for (const line of stdout.split("\n")) {
    if (!line.trim().startsWith("{")) continue;
    let e: Record<string, any>;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (e.type === "tool_execution_start") {
      const s: Step = {
        tool: String(e.toolName ?? "tool"),
        summary: stepSummary(String(e.toolName), (e.args ?? {}) as Record<string, unknown>),
      };
      steps.push(s);
      if (e.toolCallId) byId.set(String(e.toolCallId), s);
    } else if (e.type === "tool_execution_end") {
      const s = byId.get(String(e.toolCallId));
      if (s && e.isError === true) s.failed = true;
    } else if (e.type === "message_end" && e.message?.role === "assistant") {
      const u = e.message.usage;
      if (u) {
        usage.input += Number(u.input ?? 0) + Number(u.cacheRead ?? 0);
        usage.output += Number(u.output ?? 0);
      }
      const text = (Array.isArray(e.message.content) ? e.message.content : [])
        .filter((c: any) => c?.type === "text")
        .map((c: any) => String(c.text ?? ""))
        .join("\n")
        .trim();
      if (text) reply = text;
    }
  }
  return { steps: steps.slice(0, 200), reply: reply.slice(0, 8000), usage };
}

/** The agent asks for a package by ending its answer with NEED_PACKAGE: <name> lines (see AGENT_RULES). */
export function packageRequests(reply: string): string[] {
  return [...reply.matchAll(/^NEED_PACKAGE:\s*([@A-Za-z0-9._/-]{1,100})\s*$/gm)].map((m) => m[1] as string).slice(0, 5);
}

export const AGENT_RULES = `You work in /work, a copy of the office's repository, inside a sandbox with no internet.
Make the change asked for, keep it small, add or update tests, and run the tests if the project has them.
Do not commit, push or change git settings: a person reviews your diff and the server opens the merge request.
If you cannot finish without installing a package that is not already in the project, stop and end your answer with one line per package: NEED_PACKAGE: <name>
End with a short summary of what you changed.`;
