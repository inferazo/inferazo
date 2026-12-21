import { withTenant } from "@inferazo/db";
import { canCreateBots, editsAnyBot } from "@/lib/server/bot-ownership";
import { sharingOptions } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * The people and groups (from SCIM) someone can pick under a bot's Sharing → Who can use it / Who can edit it:
 * admins, and members who may make bots or already own or edit one.
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  return json(
    await withTenant(db(), ctx.tenantId, async (tx) => {
      if (!(await canCreateBots(tx, ctx)) && !(await editsAnyBot(tx, ctx)))
        throw new HttpError(403, "Only workspace admins can do this", "forbidden");
      return sharingOptions(tx, ctx.tenantId);
    }),
  );
});
