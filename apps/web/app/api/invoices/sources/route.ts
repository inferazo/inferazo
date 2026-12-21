import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { invoiceSources } from "@/lib/server/invoices";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json({ sources: await invoiceSources(ctx) });
});
