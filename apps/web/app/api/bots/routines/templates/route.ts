import { bots, withTenant } from "@inferazo/db";
import { eq } from "drizzle-orm";
import { packById } from "@/lib/packs";
import { allTemplates, availability } from "@/lib/routine-templates";
import { isAdmin } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { templateEnv } from "@/lib/server/routines";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** The template gallery: every template with whether it can be used here, and why not. */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const env = await templateEnv(tx, ctx.tenantId);
    const list = await tx.select({ id: bots.id, name: bots.name }).from(bots).where(eq(bots.tenantId, ctx.tenantId));
    const packName = (id: string) => packById(id)?.name ?? id;
    return {
      templates: allTemplates().map((t) => ({
        ...t,
        packName: t.pack ? packName(t.pack) : null,
        availability: availability(t, { ...env, packName }),
      })),
      bots: list.sort((a, b) => a.name.localeCompare(b.name)),
      canUse: isAdmin(ctx),
    };
  });
  return json(out);
});
