import { portalLink } from "@/lib/server/billing/service";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";

export const dynamic = "force-dynamic";

/** The provider's customer portal (invoices, payment method), signed in: -> {url}. */
export const POST = handle(async (req) => json(await portalLink(await requireTenant(req))));
