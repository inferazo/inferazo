import { createHmac, timingSafeEqual } from "node:crypto";
import { loadConfig } from "@inferazo/core";
import { hashLinkToken } from "@inferazo/db";

/** A link's id is not known before lookup, so the unlock cookie is keyed by the token's hash prefix. */
export const unlockCookieName = (token: string) => `pl_${hashLinkToken(token).slice(0, 16)}`;
export const unlockCookieValue = (token: string) =>
  createHmac("sha256", loadConfig().appSecret)
    .update(`page-link:${hashLinkToken(token)}`)
    .digest("base64url");

export function isUnlocked(token: string, cookieHeader: string | null): boolean {
  const name = unlockCookieName(token);
  const m = new RegExp(`(?:^|;\\s*)${name}=([^;]+)`).exec(cookieHeader ?? "");
  if (!m?.[1]) return false;
  const a = Buffer.from(m[1]);
  const b = Buffer.from(unlockCookieValue(token));
  return a.length === b.length && timingSafeEqual(a, b);
}
