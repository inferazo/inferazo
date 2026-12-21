import { chats, memoriesByIds, messages, withTenant } from "@inferazo/db";
import { and, asc, eq } from "drizzle-orm";
import { getOwnChat } from "@/lib/server/ask";
import { isChatMode, needsGeneral } from "@/lib/server/chat-modes";
import { cleanTitle, existingDocumentIds, hideDeletedSources } from "@/lib/server/chats";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const chat = await getOwnChat(ctx, (await params).id);
  const rows = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({
        id: messages.id,
        role: messages.role,
        content: messages.content,
        citations: messages.citations,
        model: messages.model,
        answerKind: messages.answerKind,
        memoryIds: messages.memoryIds,
        fallbackNote: messages.fallbackNote,
        check: messages.check,
        createdAt: messages.createdAt,
      })
      .from(messages)
      .where(and(eq(messages.tenantId, ctx.tenantId), eq(messages.chatId, chat.id)))
      .orderBy(asc(messages.createdAt)),
  );
  const existing = await withTenant(db(), ctx.tenantId, (tx) =>
    existingDocumentIds(
      tx,
      ctx.tenantId,
      rows.flatMap((r) => (r.citations ?? []).map((c) => c.documentId)),
    ),
  );
  // The memories each answer used, the person's own only; a memory deleted since drops out of the chip.
  const used = await withTenant(db(), ctx.tenantId, (tx) =>
    memoriesByIds(tx, ctx.tenantId, { type: "user", id: ctx.userId }, [
      ...new Set(rows.flatMap((r) => r.memoryIds ?? [])),
    ]),
  );
  const byId = new Map(used.map((m) => [m.id, m]));
  const shown = hideDeletedSources(rows, existing).map(({ memoryIds, ...m }) => ({
    ...m,
    memories: (memoryIds ?? []).flatMap((id) => {
      const x = byId.get(id);
      return x ? [x] : [];
    }),
  }));
  const settings = await withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId));
  // With general chat turned off, General and Documents-first chats stay readable but take no new questions.
  // An imported chat (assistant-import.ts) is always read-only history.
  const readOnly =
    !!chat.importedFrom || (!settings.allowGeneralChat && isChatMode(chat.mode) && needsGeneral(chat.mode));
  return json({
    chat: {
      id: chat.id,
      title: chat.title,
      mode: chat.mode,
      readOnly,
      importedFrom: chat.importedFrom,
      importedAt: chat.importedAt,
    },
    messages: shown,
  });
});

/** Rename one of my chats. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const chat = await getOwnChat(ctx, (await params).id);
  const body = await readJson<{ title?: string }>(req);
  const title = cleanTitle(body.title);
  if (!title) throw new HttpError(400, "Give the chat a name");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(chats)
      .set({ title })
      .where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chat.id))),
  );
  return json({ ok: true, title });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const chat = await getOwnChat(ctx, (await params).id);
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx.delete(chats).where(and(eq(chats.tenantId, ctx.tenantId), eq(chats.id, chat.id))),
  );
  return json({ ok: true });
});
