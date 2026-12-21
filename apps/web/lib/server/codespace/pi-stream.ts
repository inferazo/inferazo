import { stepSummary } from "../coding/pi-events";

/**
 * pi's `--mode json` events as they arrive (one JSON object per LF-terminated line), turned into what the workspace
 * shows live: a "thinking" line, each tool call as a step that starts and ends (with its trimmed input and output),
 * the files it touched, token usage and the final answer.
 */
export interface StreamStep {
  id: string;
  tool: string;
  summary: string;
  path: string | null;
  input: string;
  output?: string;
  failed?: boolean;
}

export interface PiStreamHandlers {
  thinking?(text: string): void;
  text?(text: string): void;
  stepStart?(s: StreamStep): void;
  stepEnd?(s: StreamStep): void;
  usage?(u: { input: number; output: number }): void;
}

const MAX_IO = 8000;

function trim(s: string, n = MAX_IO): string {
  return s.length > n ? `${s.slice(0, n / 2)}\n… (${s.length - n} characters cut) …\n${s.slice(-n / 2)}` : s;
}

function resultText(r: unknown): string {
  const c = (r as { content?: unknown })?.content;
  if (Array.isArray(c)) {
    return c
      .filter((x: any) => x?.type === "text")
      .map((x: any) => String(x.text ?? ""))
      .join("\n");
  }
  return typeof r === "string" ? r : JSON.stringify(r ?? "");
}

/** The file a tool call is about, relative to /work. */
export function stepPath(tool: string, args: Record<string, unknown>): string | null {
  if (!["read", "edit", "write"].includes(tool)) return null;
  const p = String(args.path ?? args.file_path ?? "").trim();
  if (!p) return null;
  const rel = p.startsWith("/work/") ? p.slice(6) : p.replace(/^\.\//, "");
  return rel.startsWith("/") || rel.split("/").includes("..") ? null : rel;
}

function inputOf(tool: string, args: Record<string, unknown>): string {
  if (tool === "bash") return String(args.command ?? "");
  if (tool === "write") return trim(String(args.content ?? ""), 4000);
  if (tool === "edit") {
    const edits = Array.isArray(args.edits) ? args.edits : [args];
    return trim(
      edits
        .map(
          (e: any) =>
            `- ${String(e?.oldText ?? e?.old_string ?? "").slice(0, 1500)}\n+ ${String(e?.newText ?? e?.new_string ?? "").slice(0, 1500)}`,
        )
        .join("\n"),
      4000,
    );
  }
  return trim(JSON.stringify(args), 2000);
}

export class PiStream {
  private buf = "";
  private steps = new Map<string, StreamStep>();
  private thinkingBuf = "";
  private textBuf = "";
  reply = "";
  readonly all: StreamStep[] = [];
  readonly touched = new Set<string>();
  usage = { input: 0, output: 0 };
  errors: string[] = [];

  constructor(private readonly h: PiStreamHandlers = {}) {}

  push(chunk: string) {
    this.buf += chunk;
    let i = this.buf.indexOf("\n");
    while (i >= 0) {
      const line = this.buf.slice(0, i).replace(/\r$/, "");
      this.buf = this.buf.slice(i + 1);
      this.line(line);
      i = this.buf.indexOf("\n");
    }
    if (this.buf.length > 4_000_000) this.buf = "";
  }

  end() {
    if (this.buf.trim()) this.line(this.buf);
    this.buf = "";
  }

  private line(line: string) {
    if (!line.trim().startsWith("{")) return;
    let e: Record<string, any>;
    try {
      e = JSON.parse(line);
    } catch {
      return;
    }
    switch (e.type) {
      case "message_start":
        if (e.message?.role === "assistant") {
          this.thinkingBuf = "";
          this.textBuf = "";
        }
        break;
      case "message_update": {
        const a = e.assistantMessageEvent ?? {};
        if (a.type === "thinking_delta") {
          this.thinkingBuf = (this.thinkingBuf + String(a.delta ?? "")).slice(-2000);
          this.h.thinking?.(this.thinkingBuf);
        } else if (a.type === "text_delta") {
          this.textBuf = (this.textBuf + String(a.delta ?? "")).slice(-4000);
          this.h.text?.(this.textBuf);
        }
        break;
      }
      case "tool_execution_start": {
        const tool = String(e.toolName ?? "tool");
        const args = (e.args ?? {}) as Record<string, unknown>;
        const s: StreamStep = {
          id: String(e.toolCallId ?? `t${this.all.length}`),
          tool,
          summary: stepSummary(tool, args).replace(/\/work\//g, ""),
          path: stepPath(tool, args),
          input: inputOf(tool, args),
        };
        this.steps.set(s.id, s);
        this.all.push(s);
        if (s.path && (tool === "edit" || tool === "write")) this.touched.add(s.path);
        this.h.stepStart?.(s);
        break;
      }
      case "tool_execution_end": {
        const s = this.steps.get(String(e.toolCallId));
        if (!s) break;
        s.output = trim(resultText(e.result));
        s.failed = e.isError === true;
        this.h.stepEnd?.(s);
        break;
      }
      case "message_end": {
        const m = e.message;
        if (m?.role !== "assistant") break;
        const u = m.usage;
        if (u) {
          this.usage.input += Number(u.input ?? 0) + Number(u.cacheRead ?? 0);
          this.usage.output += Number(u.output ?? 0);
          this.h.usage?.(this.usage);
        }
        const text = (Array.isArray(m.content) ? m.content : [])
          .filter((c: any) => c?.type === "text")
          .map((c: any) => String(c.text ?? ""))
          .join("\n")
          .trim();
        if (text) this.reply = text.slice(0, 12000);
        if (m.stopReason === "error" && m.errorMessage) this.errors.push(String(m.errorMessage).slice(0, 500));
        break;
      }
    }
  }
}

/** The agent's rules for workspace tasks (written to the prompt; the person's request follows). */
export function workspaceRules(o: { deleteLimit: number; template: string | null; hasTests: boolean }): string {
  return `You are the coding agent of an Inferazo code workspace. You work in /work, the project's files, inside a sandbox.
- The project's preview (dev server) is already running and reloads by itself when files change. Never start another dev server or a long-running process; never run "npm run dev" or "npm start".
- Keep changes focused on the request. Prefer editing existing files.
- After your changes, run the project's tests${o.hasTests ? "" : " (if it has any)"} and its build or type check if it has one (for example "npm test", "npm run build", "pytest -q"), read the output, fix what failed, and run them again until they pass.
- Internet: package registries are closed to you. Use only the dependencies the project already has. If you truly need a new package, do not try to install it: stop and end your answer with one line per package: NEED_PACKAGE: <name>
- Do not delete more than ${o.deleteLimit} files in one task. Do not commit, push or change git settings: a person reviews the changes and creates the pull request.
- Finish with a short summary of what you changed and the test results.`;
}
