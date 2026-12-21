import { roomBots } from "@inferazo/bots/web";
import { botApprovals, roomMessages, rooms, withTenant } from "@inferazo/db";
import { and, desc, eq, gt, inArray } from "drizzle-orm";
import { postToRoom } from "@/lib/server/bot-dm";
import { isAdmin, roomForUser } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { formCards } from "@/lib/server/forms";
import { handle, json, readJson } from "@/lib/server/http";
import { readPrefs } from "@/lib/server/personal";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ slug: string }> };

/** Messages after ?after=<seq> (or the last 100), with the state of any approval cards among them. */
export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { slug } = await params;
  const after = Number(new URL(req.url).searchParams.get("after") ?? 0) || 0;
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const room = await roomForUser(tx, ctx, slug);
    const rows = await tx
      .select()
      .from(roomMessages)
      .where(
        and(eq(roomMessages.tenantId, ctx.tenantId), eq(roomMessages.roomId, room.id), gt(roomMessages.seq, after)),
      )
      .orderBy(desc(roomMessages.seq))
      .limit(100);
    rows.reverse();
    const apIds = [...new Set(rows.map((m) => m.approvalId).filter((x): x is string => !!x))];
    const aps = apIds.length
      ? await tx
          .select({
            id: botApprovals.id,
            status: botApprovals.status,
            tool: botApprovals.tool,
            args: botApprovals.args,
            effect: botApprovals.effect,
            summary: botApprovals.summary,
            reviewReason: botApprovals.reviewReason,
            editedArgs: botApprovals.editedArgs,
          })
          .from(botApprovals)
          .where(and(eq(botApprovals.tenantId, ctx.tenantId), inArray(botApprovals.id, apIds)))
      : [];
    const bots = (await roomBots(tx, ctx.tenantId, room)).map((b) => ({ id: b.id, name: b.name, avatar: b.avatar }));
    // Who is looking, so the page offers Delete only where the server allows it (own messages; any for admins).
    const me = { id: ctx.userId, admin: isAdmin(ctx) };
    // A direct conversation's person has now seen everything up to here (the unread dot in the bot list).
    const top = rows.at(-1)?.seq ?? 0;
    if (room.kind === "dm" && room.dmUserId === ctx.userId && top > room.readSeq)
      await tx
        .update(rooms)
        .set({ readSeq: top })
        .where(and(eq(rooms.tenantId, ctx.tenantId), eq(rooms.id, room.id)));
    // Messages here that I marked unread (message actions).
    const prefs = await readPrefs(tx, ctx.tenantId, ctx.userId);
    const marked = prefs.unread ?? [];
    const unread = rows.filter((m) => marked.includes(m.id)).map((m) => m.id);
    // My reactions on these messages (the hover picker).
    const reactions = Object.fromEntries(
      rows.filter((m) => prefs.reactions?.[m.id]).map((m) => [m.id, prefs.reactions![m.id]!]),
    );
    return {
      room: { id: room.id, slug: room.slug, title: room.title },
      messages: rows,
      approvals: aps,
      bots,
      me,
      unread,
      reactions,
    };
  });
  // Secure form cards among them (titles and labels only; values never leave the server).
  const formIds = [...new Set(out.messages.map((m) => m.formId).filter((x): x is string => !!x))];
  return json({ ...out, forms: await formCards(ctx, formIds) });
});

/** Post a message; each @mentioned bot in the room gets a run with the recent conversation as context. */
export const POST = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const { slug } = await params;
  const { body, attachments, replyTo, quote } = await readJson<{
    body?: string;
    attachments?: unknown;
    replyTo?: unknown;
    quote?: unknown;
  }>(req);
  return json(await postToRoom(ctx, slug, body, attachments, { replyTo, quote }), 201);
});
