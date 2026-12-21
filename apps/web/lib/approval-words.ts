/**
 * An approval in plain words. The gateway keeps a held call's arguments as a JSON summary
 * (packages/gateway/src/summary.ts), sometimes with " (needs approval: <why>)" after it; people see a sentence
 * instead, never the JSON (found live 18 Dec 2026: the chat's approval card showed {"tool":"click","args":{...}}).
 */

const STEP: Record<string, (a: Record<string, unknown>) => string> = {
  click: (a) => (a.element !== undefined ? "Press a button or link on the page" : "Click on the page"),
  double_click: () => "Double-click on the page",
  type: (a) =>
    typeof a.text === "string" && !/^<\d+ chars>$/.test(a.text) ? `Type "${a.text}"` : "Type into the page",
  key: (a) => (typeof a.keys === "string" ? `Press ${a.keys}` : "Press a key"),
  select: (a) => (typeof a.option === "string" ? `Choose "${a.option}"` : "Choose an option"),
  open_url: (a) => (typeof a.url === "string" ? `Open ${hostOf(a.url) ?? "a page"}` : "Open a page"),
  upload_file: () => "Upload a file to the page",
  sign_in: () => "Sign in on the page",
};

function hostOf(u: string): string | null {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return null;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v);

/** "send_email" -> "send email". */
const words = (s: string) => s.replace(/[_.-]+/g, " ").trim();

/** A short "key: value" list of the arguments that read as words (secrets and bodies were already hidden). */
function argWords(a: Record<string, unknown>): string {
  return Object.entries(a)
    .filter(([, v]) => typeof v === "string" || typeof v === "number" || typeof v === "boolean")
    .slice(0, 4)
    .map(([k, v]) => `${words(k)}: ${String(v)}`)
    .join(", ");
}

/**
 * The step and why it waits, from a stored summary. `tool` is the gateway tool (confirmed_action for a computer
 * step, whose arguments are { tool, args }).
 */
export function approvalWords(tool: string, argsSummary: string): { step: string; reason: string | null } {
  let summary = argsSummary;
  let reason: string | null = null;
  const m = summary.match(/^([\s\S]*) \(needs approval: ([\s\S]*)\)$/);
  if (m) {
    summary = m[1]!;
    reason = m[2]!;
  }
  let args: unknown = null;
  try {
    args = JSON.parse(summary);
  } catch {
    // not JSON: already words (a reviewed step, or an old row); never show braces anyway
    if (!/^\s*[{[]/.test(summary)) return { step: summary.trim(), reason };
  }
  if (!isObj(args) && tool === "confirmed_action") return { step: "A step on the bot's computer", reason };
  if (!isObj(args)) return { step: `${words(tool)[0]?.toUpperCase() ?? ""}${words(tool).slice(1)}`, reason };
  if (tool === "confirmed_action" && typeof args.tool === "string") {
    const inner = isObj(args.args) ? args.args : args;
    const f = STEP[args.tool];
    return { step: f ? f(inner) : `Do "${words(args.tool)}" on the bot's computer`, reason };
  }
  const what = words(tool);
  const detail = argWords(args);
  return { step: `${what[0]?.toUpperCase() ?? ""}${what.slice(1)}${detail ? ` (${detail})` : ""}`, reason };
}
