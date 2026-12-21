import { loadConfig } from "@inferazo/core";
import { handle, json, readJson } from "@/lib/server/http";
import { unlockCookieName, unlockCookieValue } from "@/lib/server/page-links";
import { openLink } from "@/lib/server/pages";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ token: string }> };

/** Unlock a password-protected link. Body: {password}. Sets a 12-hour cookie for this link only (an HMAC). */
export const POST = handle(async (req, { params }: P) => {
  const { token } = await params;
  const b = await readJson<{ password?: string }>(req);
  const r = await openLink(token, { password: b.password ?? "" });
  if (r.state === "gone") return json({ error: "This link has expired or was turned off" }, 404);
  if (r.state === "password") return json({ error: "Wrong password", code: "wrong_password" }, 403);
  const secure = loadConfig().appUrl.startsWith("https:") ? "; Secure" : "";
  const res = json({ ok: true });
  res.headers.append(
    "set-cookie",
    `${unlockCookieName(token)}=${unlockCookieValue(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=43200${secure}`,
  );
  return res;
});
