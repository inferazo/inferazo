import { maskSecret } from "@inferazo/core";
import type { modelSources } from "@inferazo/db";
import { HttpError } from "@/lib/server/http";

export const USES = ["ask", "email", "code", "invoices", "approvals", "computers", "bots"] as const;

export function publicSource(s: typeof modelSources.$inferSelect) {
  const { apiKeyEnc, ...rest } = s;
  return { ...rest, hasKey: Boolean(apiKeyEnc), keyHint: apiKeyEnc ? maskSecret("sk-••••••••") : null };
}

export function checkBaseUrl(v: unknown): string {
  if (typeof v !== "string") throw new HttpError(400, "Address is required");
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    throw new HttpError(400, "Address must be a URL like http://192.168.10.52:8000/v1");
  }
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new HttpError(400, "Address must be http or https");
  return u.toString().replace(/\/+$/, "");
}

export function checkUses(v: unknown): string[] {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => !(USES as readonly string[]).includes(x))) {
    throw new HttpError(400, `Uses must be among: ${USES.join(", ")}`);
  }
  return v as string[];
}
