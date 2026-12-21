import { startCheckout } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json, readJson } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** Start the payment provider's checkout for a plan: {plan, interval: month|year, seats} -> {url}. */
export const POST = handle(async (req) => json(await startCheckout(await requireTenant(req), await readJson(req))));
