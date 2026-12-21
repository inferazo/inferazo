import { appsOverview } from "@/lib/server/apps";
import { ADMIN_ROLES, requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The Apps catalog: app cards by category, connected accounts with the bots allowed on each, approval modes. */
export const GET = handle(async (req) => json(await appsOverview(await requireTenant(req, ADMIN_ROLES))));
