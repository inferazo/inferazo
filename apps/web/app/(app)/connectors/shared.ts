export interface ScopeRow {
  principal: string;
  access: string;
  tools: string[];
  approvalTools: string[];
  caps: Record<string, number>;
}

export interface ConnectorRow {
  id: string;
  handle: string;
  kind: string;
  name: string;
  label: string;
  family: string;
  provider: string | null;
  status: string;
  lastError: string | null;
  usedBy: string[];
  config: Record<string, unknown>;
  catalog: { id: string; repo: string; licence: string } | null;
  scopes: ScopeRow[];
}

export const STATUS: Record<string, [string, string]> = {
  ready: ["ok", "Connected"],
  pending_auth: ["am", "Sign-in needed"],
  error: ["rd", "Error"],
  off: ["", "Off"],
};

const TOOL_WORDS: Record<string, string> = {
  list_messages: "read",
  read_message: "read",
  search_messages: "read",
  list_folders: "read",
  draft_reply: "save drafts",
  send_message: "send",
  list_events: "read",
  free_busy: "free/busy",
  create_event: "create events",
  list_files: "read",
  read_file: "read",
  search_files: "read",
};

/** "Read, save drafts" from a scope's tools, the way the plan's Connectors table says it. */
export function canDo(tools: string[]): string {
  if (tools.length === 0) return "Nothing yet";
  const words = [...new Set(tools.map((t) => TOOL_WORDS[t] ?? t.replace(/_/g, " ")))];
  const s = words.slice(0, 4).join(", ") + (words.length > 4 ? ` +${words.length - 4}` : "");
  return s.charAt(0).toUpperCase() + s.slice(1);
}
