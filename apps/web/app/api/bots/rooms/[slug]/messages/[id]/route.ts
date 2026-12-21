import { deleteRoomMessage, RoomMessageForbiddenError } from "@inferazo/bots/web";
import { withTenant } from "@inferazo/db";
import { assertId, isAdmin, roomForUser } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, notFound } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ slug: string; id: string }> };

/**
 * Delete one chat-room message. Owners and admins can delete any message (a person's, a bot's or a system note);
 * a member only their own. Everyone in the room sees it go through the live stream.
 */
export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { slug, id } = await params;
  assertId(id);
  const gone = await withTenant(db(), ctx.tenantId, async (tx) => {
    const room = await roomForUser(tx, ctx, slug);
    try {
      return await deleteRoomMessage(tx, ctx.tenantId, room.id, id, {
        id: ctx.userId,
        email: ctx.email,
        admin: isAdmin(ctx),
      });
    } catch (e) {
      if (e instanceof RoomMessageForbiddenError) throw new HttpError(403, e.message, "forbidden");
      throw e;
    }
  });
  if (!gone) throw notFound();
  return json({ ok: true });
});
