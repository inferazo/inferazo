import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { getStarted } from "@/lib/server/personal";

export const dynamic = "force-dynamic";

/** The Get started checklist: five steps read from what the workspace already has. Dismiss with PATCH /api/me/prefs. */
export const GET = handle(async (req) => json(await getStarted(await requireTenant(req))));
