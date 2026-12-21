import { chats, withTenant } from "@inferazo/db";
import { and, desc, eq } from "drizzle-orm";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: chats.id,
        title: chats.title,
        mode: chats.mode,
        updatedAt: chats.updatedAt,
        importedFrom: chats.importedFrom,
      })
      .from(chats)
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.userId, ctx.userId)))
      .orderBy(desc(chats.updatedAt))
      .limit(100),
  );
  return json({ chats: rows });
});
