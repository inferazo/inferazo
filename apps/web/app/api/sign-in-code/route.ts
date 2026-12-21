import { redeemSignInCode } from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import { getDb } from "@inferazo/db";

export const dynamic = "force-dynamic";

/**
 * POST {email, code}: the 6-digit code from the sign-in email (packages/auth/src/signin-code.ts) gives back the
 * email's own link as a path on this server; the page then opens it, so the sign-in is the magic link's, with all
 * its checks. Wrong, used or expired codes all get the same answer. No session needed.
 */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => ({}))) as { email?: unknown; code?: unknown };
  const email = typeof body.email === "string" ? body.email.trim() : "";
  const code = typeof body.code === "string" ? body.code : "";
  if (!email.includes("@") || !code) return Response.json({ error: "Enter your email and the code" }, { status: 400 });
  const url = await redeemSignInCode(getDb(loadConfig().databaseUrl), email, code);
  if (!url)
    return Response.json(
      { error: "That code is wrong or has expired. Check the newest email, or ask for a new code." },
      { status: 400 },
    );
  // Same server only: keep the path and query, never another host.
  const u = new URL(url, "http://local");
  return Response.json({ url: u.pathname + u.search });
}
