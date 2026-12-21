import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { tenantStatus } from "@/lib/server/status";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => json(await tenantStatus(await requireTenant(req))));
