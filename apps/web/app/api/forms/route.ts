import { requireTenant } from "@/lib/server/context";
import { myPendingForms } from "@/lib/server/forms";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Secure forms waiting for this person (admins: the workspace's). Titles and field labels only, never values. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ forms: await myPendingForms(ctx) });
});
