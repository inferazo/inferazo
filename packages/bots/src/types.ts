/**
 * Shared shapes for bots. The broker (trusted, on the worker) and the runner (in the sandbox) speak
 * the small HTTP protocol described by RunSpec / ToolCallRequest / ToolCallReply / FinishRequest.
 */

/** What a tool does to the outside world. Read-only tools need only a "read" scope. */
export type Effect = "read" | "write" | "send" | "submit" | "buy" | "delete";
export const EFFECTS: readonly Effect[] = ["read", "write", "send", "submit", "buy", "delete"];

/**
 * Rules every bot follows (product plan, "Rules every bot follows"): sends, purchases, form submits and
 * deletes wait for a person. These are always added to a bot's approval list and cannot be removed.
 */
export const ALWAYS_APPROVE: readonly Effect[] = ["send", "submit", "buy", "delete"];

export interface ToolDef {
  /** Unique name, "<connector>.<action>", e.g. mail.send */
  name: string;
  connector: string;
  description: string;
  /** JSON schema of the arguments. */
  inputSchema: Record<string, unknown>;
  effect: Effect;
}

export interface BotPolicy {
  scopes: Record<string, "read" | "read_write">;
  approvalEffects: string[];
  sendCapPerDay: number;
  maxToolCalls: number;
}

/** Sent to the runner at start. Holds no secrets except what the runner already has (its own token). */
export interface RunSpec {
  runId: string;
  botName: string;
  systemPrompt: string;
  /** The prompt for a new run; absent when resuming. */
  input?: string;
  /** Transcript to continue from (resume after an approval). */
  messages: unknown[];
  /** The model id the broker serves (the runner never learns upstream URLs or keys). */
  model: string;
  tools: Pick<ToolDef, "name" | "description" | "inputSchema" | "effect">[];
  maxMinutes: number;
}

export interface ToolCallRequest {
  toolCallId: string;
  name: string;
  args: Record<string, unknown>;
}

export type ToolCallReply =
  | { status: "ok"; content: string }
  | { status: "error"; content: string }
  /** Not run: the scope, the tool-call limit or the send cap refused it. */
  | { status: "refused"; content: string }
  /** Not run yet: a person must approve it. The run pauses after this turn. */
  | { status: "approval_required"; approvalId: string; content: string }
  /** A skill's script, to be run by the runner inside the sandbox itself (never on the broker or the worker). */
  | { status: "run_local"; content: string; script: LocalScript };

/** One skill script handed to the sandbox: the skill's files, the entry point, its arguments and stdin. */
export interface LocalScript {
  skill: string;
  entry: string;
  files: { path: string; b64: string }[];
  args: string[];
  stdin: string;
}

export interface FinishRequest {
  messages: unknown[];
  text: string;
  /** true when the run stopped to wait for an approval. */
  paused: boolean;
  error?: string;
}

/** POST /run/progress: the reply so far (whole text, not a delta) and/or what the bot is doing (null clears it). */
export interface ProgressRequest {
  text?: string;
  activity?: string | null;
}

export const RUN_STATUS = ["queued", "running", "waiting_approval", "done", "failed", "stopped", "expired"] as const;
export type RunStatus = (typeof RUN_STATUS)[number];
