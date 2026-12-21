import { chats, logActivity, memories, messages, withTenant } from "@inferazo/db";
import { and, desc, eq, gte } from "drizzle-orm";
import { getOwnChat, IMPORTED_READ_ONLY } from "./ask";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

/**
 * Undo a turn: removes the chat's last question and answer, and the memories proposed from that question (memories
 * learned from a chat carry the chat id; those made at or after the question are the turn's). The chat itself stays,
 * even when it is now empty, so the person can ask again in it.
 */
export async function undoLastTurn(
  ctx: TenantContext,
  chatId: string,
): Promise<{ question: string; memoriesRemoved: number }> {
  const chat = await getOwnChat(ctx, chatId);
  if (chat.importedFrom) throw new HttpError(409, IMPORTED_READ_ONLY, "chat_imported");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const last = await tx
      .select()
      .from(messages)
      .where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.chatId, chat.id)))
      .orderBy(desc(messages.createdAt))
      .limit(2);
    const [answer, question] = last;
    if (!answer || !question || answer.role !== "assistant" || question.role !== "user")
      throw new HttpError(409, "There is no answer to undo in this chat", "nothing_to_undo");
    for (const m of [answer, question])
      await tx.delete(messages).where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.id, m.id)));
    const removed = await tx
      .delete(memories)
      .where(
        and(
          eq(memories.tenantId, ctx.tenantId),
          eq(memories.ownerType, "user"),
          eq(memories.ownerId, ctx.userId),
          eq(memories.sourceType, "chat"),
          eq(memories.sourceId, chat.id),
          gte(memories.createdAt, question.createdAt),
        ),
      )
      .returning({ id: memories.id });
    await tx
      .update(chats)
      .set({ updatedAt: new Date() })
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chat.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "chat.undo",
      targetType: "chat",
      targetId: chat.id,
      detail: { memories_removed: removed.length },
    });
    return { question: question.content, memoriesRemoved: removed.length };
  });
}
