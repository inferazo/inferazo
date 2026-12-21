import { withTenant } from "@inferazo/db";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { preview } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";
import { resolveItem } from "../shared";

export const dynamic = "force-dynamic";

/** What installing an item would add: instructions, skills, routines (paused) and the apps it would need. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const key = new URL(req.url).searchParams.get("key") ?? "";
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const r = await resolveItem(tx, ctx.tenantId, key, false);
    return preview(tx, ctx.tenantId, r.template, r.source, r.verified);
  });
  return json({ preview: out });
});
