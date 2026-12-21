import { billingOverview } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Plan & billing (settings/billing): plan, access, usage this billing month, top-ups, plans to choose from. */
export const GET = handle(async (req) => json(await billingOverview(await requireTenant(req))));
