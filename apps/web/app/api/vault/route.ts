import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { createItem, listItems } from "@/lib/server/vault";

export const dynamic = "force-dynamic";

/** Vault items (API keys, secrets, contacts): admins list and add them. Values are never returned. On-prem only. */
export const GET = handle(async (req) => json(await listItems(await requireTenant(req))));

export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(await createItem(ctx, await req.json()), 201);
});
