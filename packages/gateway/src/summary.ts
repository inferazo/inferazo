/**
 * What the activity log keeps of a tool call's arguments: enough to see what was asked, never the secrets
 * or the full text of a message. Secret-looking keys are dropped, long text becomes its length.
 */
const SECRET_KEY = /pass(word)?|secret|token|api[_-]?key|authori[sz]ation|cookie/i;
const BODY_KEY = /^(body|text|html|content|raw|data|attachment)s?$/i;

function walk(v: unknown, depth: number): unknown {
  if (v === null || typeof v === "number" || typeof v === "boolean") return v;
  if (typeof v === "string") return v.length > 80 ? `${v.slice(0, 77)}…` : v;
  if (depth > 2) return "…";
  if (Array.isArray(v))
    return v.length > 5
      ? [...v.slice(0, 5).map((x) => walk(x, depth + 1)), `+${v.length - 5}`]
      : v.map((x) => walk(x, depth + 1));
  if (typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (SECRET_KEY.test(k)) out[k] = "[hidden]";
      else if (BODY_KEY.test(k) && typeof x === "string") out[k] = `<${x.length} chars>`;
      else out[k] = walk(x, depth + 1);
    }
    return out;
  }
  return String(v);
}

export function summariseArgs(args: Record<string, unknown> | undefined): string {
  const s = JSON.stringify(walk(args ?? {}, 0));
  return s.length > 400 ? `${s.slice(0, 397)}…` : s;
}
