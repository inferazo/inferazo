import { startTopup } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Buy a prepaid top-up pack: {pack} -> {url} (the provider's checkout). */
export const POST = handle(async (req) => json(await startTopup(await requireTenant(req), await readJson(req))));
