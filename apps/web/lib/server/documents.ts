import { fireEvent } from "@inferazo/bots/web";
import { documentKey, loadConfig } from "@inferazo/core";
import { documents, logActivity, withTenant } from "@inferazo/db";
import { chunkPages, pageSearchText, parseDocument } from "@inferazo/rag";
import { and, eq } from "drizzle-orm";
import { forgetDocumentInChats } from "./chats";
import type { TenantContext } from "./context";
import { HttpError } from "./http";
import { db, embedder, files, vectorStore } from "./services";

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
const ALLOWED = /\.(pdf|docx|png|jpe?g|tiff?|bmp|webp|txt|md|markdown|csv)$/i;

export function safeFilename(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? "file";
  return base.replace(/[^\w.\- ()]+/g, "_").slice(0, 180) || "file";
}

/** Store, parse, chunk, embed and index one upload. Runs in the request in M1 (small files). */
export async function ingestUpload(ctx: TenantContext, file: File) {
  if (file.size === 0) throw new HttpError(400, "The file is empty");
  if (file.size > MAX_UPLOAD_BYTES) throw new HttpError(413, "Files up to 25 MB");
  const filename = safeFilename(file.name);
  if (!ALLOWED.test(filename)) throw new HttpError(415, "Upload PDF, Word (.docx), images or text files");

  const id = crypto.randomUUID();
  const key = documentKey(ctx.tenantId, id);
  const bytes = new Uint8Array(await file.arrayBuffer());
  await files().put(ctx.tenantId, key, bytes);

  const spaceId = await withTenant(db(), ctx.tenantId, async (tx) => {
    const [row] = await tx
      .insert(documents)
      .values({
        id,
        tenantId: ctx.tenantId,
        uploadedBy: ctx.userId,
        filename,
        mime: file.type || "application/octet-stream",
        sizeBytes: file.size,
        storageKey: key,
        status: "processing",
      })
      .returning({ spaceId: documents.spaceId });
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "document.upload",
      targetType: "document",
      targetId: id,
      detail: { filename, size: file.size },
    });
    return row?.spaceId ?? null;
  });
  ctx.log.info("document uploaded", { document_id: id, size: file.size });

  try {
    const parsed = await parseDocument(loadConfig().parserUrl, filename, bytes);
    const chunks = chunkPages(parsed.pages.map((p) => ({ page: p.page, text: pageSearchText(p) })));
    const vectors = chunks.length ? await embedder().embed(chunks.map((c) => c.text)) : [];
    await vectorStore().upsert(
      ctx.tenantId,
      chunks.map((c, i) => ({
        id: crypto.randomUUID(),
        vector: vectors[i] ?? [],
        payload: { document_id: id, filename, page: c.page, chunk_index: c.index, text: c.text },
      })),
    );
    const engines = [...new Set(parsed.pages.map((p) => p.engine))].join(",");
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(documents)
        .set({ status: "ready", pages: parsed.pages.length, chunks: chunks.length, parser: engines })
        .where(and(eq(documents.tenantId, ctx.tenantId), eq(documents.id, id))),
    );
    ctx.log.info("document indexed", { document_id: id, chunks: chunks.length, parser: engines });
    // Routines listening for new documents (S.routines "New document" trigger).
    await withTenant(db(), ctx.tenantId, (tx) =>
      fireEvent(
        tx,
        ctx.tenantId,
        "document.new",
        {
          summary: `${ctx.email} uploaded "${filename}" (document id ${id}).`,
          name: filename,
          // A file a bot put here (its own mail's attachments) never starts that same bot again.
          causedByBotId: ctx.userId.startsWith("bot:") ? ctx.userId.slice(4) : null,
          // Only routines of the document's own space hear of it (not one shared in from another space).
          spaceId,
        },
        loadConfig().mode,
      ),
    ).catch((e) => ctx.log.warn("document trigger failed", { document_id: id, error: (e as Error).message }));
  } catch (e) {
    const msg = (e as Error).message.slice(0, 300);
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(documents)
        .set({ status: "failed", error: msg })
        .where(and(eq(documents.tenantId, ctx.tenantId), eq(documents.id, id))),
    );
    ctx.log.warn("document failed", { document_id: id, error: msg });
  }
  return getDocument(ctx, id);
}

export async function getDocument(ctx: TenantContext, id: string) {
  const [d] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(documents)
      .where(and(eq(documents.tenantId, ctx.tenantId), eq(documents.id, id))),
  );
  if (!d) throw new HttpError(404, "Not found");
  return d;
}

export async function deleteDocument(ctx: TenantContext, id: string) {
  const d = await getDocument(ctx, id);
  const isAdmin = ctx.role === "owner" || ctx.role === "admin";
  if (!isAdmin && d.uploadedBy !== ctx.userId) throw new HttpError(403, "Only the uploader or an admin can delete it");
  await vectorStore().deleteDocument(ctx.tenantId, id);
  await files().delete(ctx.tenantId, d.storageKey);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(documents).where(and(eq(documents.tenantId, ctx.tenantId), eq(documents.id, id)));
    // Old answers keep their citation number and file name, but not the deleted file's text.
    await forgetDocumentInChats(tx, ctx.tenantId, id);
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "document.delete",
      targetType: "document",
      targetId: id,
      detail: { filename: d.filename },
    });
  });
}
