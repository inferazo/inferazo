import { loadConfig } from "@inferazo/core";
import { getSession, requireTenant } from "@/lib/server/context";

export const dynamic = "force-dynamic";

/**
 * A stable entry for "Inferazo Cloud" (the desktop app's first-run choice, the website's sign-up buttons): sign up or
 * sign in, create the workspace if there is none, then the plan picker. ?plan=pro preselects nothing yet but is kept
 * for the page. On an install there is no cloud to start: it goes to the public pricing page.
 */
export async function GET(req: Request) {
  const base = loadConfig().appUrl.replace(/\/+$/, "");
  const to = (p: string) => Response.redirect(`${base}${p}`, 303);
  if (loadConfig().mode !== "saas") return to("/pricing");
  const s = await getSession(req.headers).catch(() => null);
  if (!s) return to(`/sign-in?next=${encodeURIComponent("/cloud/start")}`);
  try {
    await requireTenant(req);
  } catch {
    return to(`/onboarding?next=${encodeURIComponent("/settings/billing")}`);
  }
  return to("/settings/billing");
}
