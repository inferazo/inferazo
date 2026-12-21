import { withTenant } from "@inferazo/db";
import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { requireTenant } from "@/lib/server/context";
import { readPrefs } from "@/lib/server/personal";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * The Bots tab opens on the person's default bot (Profile → Preferences) when they chose one, else on the chat room;
 * the bot list is at /ask/bots/manage.
 */
export default async function Page() {
  let to = "/ask/bots/room/general";
  try {
    const ctx = await requireTenant(await headers());
    const p = await withTenant(db(), ctx.tenantId, (tx) => readPrefs(tx, ctx.tenantId, ctx.userId));
    if (p.defaultBotId) to = `/ask/bots/dm/${encodeURIComponent(p.defaultBotId)}`;
  } catch {}
  redirect(to);
}
