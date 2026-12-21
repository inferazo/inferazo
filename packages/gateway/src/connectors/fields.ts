import { assertAllowedHost } from "../netguard";
import type { ConnectorField } from "./registry";

/**
 * Shared checks for connectors an admin sets up by typing fields (CalDAV, Jira, Zendesk…): the address rules and
 * the split into plain settings (kept in config) and secrets (sealed in the vault, never shown again).
 */
export interface AddressRule {
  mode: "saas" | "onprem";
  env?: Record<string, string | undefined>;
}

/**
 * An app address the office typed. https only on Inferazo Cloud, and never a private or local address there (SSRF);
 * on the office's own server http is allowed too, since the app may be on the office network. No credentials or
 * fragments in the address; the path is kept (a CalDAV or WebDAV collection lives under one).
 */
export async function checkAppUrl(raw: unknown, rule: AddressRule, what = "The address"): Promise<URL> {
  let u: URL;
  try {
    u = new URL(String(raw ?? "").trim());
  } catch {
    throw new Error(`${what} is not a web address (https://…)`);
  }
  const plainOk = rule.mode === "onprem" || rule.env?.GATEWAY_ALLOW_PRIVATE_HOSTS === "1";
  if (u.protocol !== "https:" && !(plainOk && u.protocol === "http:"))
    throw new Error(`${what} must start with https://`);
  if (u.username || u.password) throw new Error(`${what} must not carry a user name or password`);
  u.hash = "";
  await assertAllowedHost(u.hostname.replace(/^\[|\]$/g, ""), rule.mode, rule.env);
  return u;
}

/** Splits what the wizard sent into config and secrets by the kind's fields; required ones must be there. */
export function splitFields(
  fields: ConnectorField[],
  config: Record<string, unknown>,
  secrets: Record<string, unknown>,
): { config: Record<string, string>; secrets: Record<string, string> } {
  const outC: Record<string, string> = {};
  const outS: Record<string, string> = {};
  for (const f of fields) {
    const src = f.secret ? secrets : config;
    const v = typeof src[f.key] === "string" ? (src[f.key] as string).trim() : "";
    if (!v) {
      if (f.required) throw new Error(`${f.label} is required`);
      continue;
    }
    if (v.length > 4000) throw new Error(`${f.label} is too long`);
    if (f.type === "email" && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v))
      throw new Error(`${f.label} must be an email address`);
    (f.secret ? outS : outC)[f.key] = v;
  }
  return { config: outC, secrets: outS };
}

/** Basic auth header value for a user name and password (or API token). */
export function basicAuth(user: string, password: string): string {
  return `Basic ${Buffer.from(`${user}:${password}`, "utf8").toString("base64")}`;
}

export function needString(o: Record<string, unknown>, key: string, what: string): string {
  const v = o[key];
  if (typeof v !== "string" || !v) throw new Error(`${what} is missing: set it up again in the wizard`);
  return v;
}
