import { canSeeRoom, ensureGeneralRoom, MAX_ROOM_BOTS } from "@inferazo/bots/web";
import { bots, logActivity, rooms, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { isAdmin } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const list = await withTenant(db(), ctx.tenantId, async (tx) => {
    await ensureGeneralRoom(tx, ctx.tenantId, ctx.userId);
    const all = await tx.select().from(rooms).where(eq(rooms.tenantId, ctx.tenantId)).orderBy(rooms.slug);
    // Direct conversations with bots live on each bot's page, not in the room list.
    return all.filter((r) => r.kind !== "dm" && canSeeRoom(r, ctx.userId, isAdmin(ctx)));
  });
  return json({ rooms: list.map((r) => ({ id: r.id, slug: r.slug, title: r.title, botIds: r.botIds })) });
});

/** A new channel. Open to the whole team unless members are listed; bots listed, or all. */
export const POST = handle(async (req) => {
  const ctx = await requireTenant(req);
  const i = await readJson<{ title?: string; botIds?: string[]; private?: boolean }>(req);
  const title = (i.title ?? "").trim().replace(/^#/, "");
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);
  if (!slug) throw new HttpError(400, "Give the room a name");
  // dm-… names belong to direct conversations with bots.
  if (slug.startsWith("dm-")) throw new HttpError(400, "Room names can't start with dm-");
  const row = await withTenant(db(), ctx.tenantId, async (tx) => {
    const known = await tx.select({ id: bots.id }).from(bots).where(eq(bots.tenantId, ctx.tenantId));
    const botIds = [...new Set(i.botIds ?? [])].filter((id) => known.some((b) => b.id === id));
    // A group chat of bots: up to MAX_ROOM_BOTS listed (none listed = every bot of the space answers when named).
    if (botIds.length > MAX_ROOM_BOTS) throw new HttpError(400, `A room holds at most ${MAX_ROOM_BOTS} bots`);
    const [dup] = await tx
      .select({ id: rooms.id })
      .from(rooms)
      .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.slug, slug)));
    if (dup) throw new HttpError(409, "A room with that name exists", "exists");
    const [r] = await tx
      .insert(rooms)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        slug,
        title: title.slice(0, 60),
        botIds,
        memberIds: i.private ? [ctx.userId] : [],
        createdBy: ctx.userId,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "room.create",
      targetType: "room",
      targetId: r!.id,
      detail: { slug, botIds, private: !!i.private },
    });
    return r!;
  });
  return json({ room: { id: row.id, slug: row.slug, title: row.title } }, 201);
});
