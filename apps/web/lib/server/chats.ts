import { type Citation, documents, messages, type Tx } from "@inferazo/db";
import { and, asc, eq, gt, inArray, sql } from "drizzle-orm";

/** A citation as the chat API returns it: a deleted source keeps its number and name but no text. */
export type ShownCitation = Citation & { deleted?: boolean };

export const MAX_TITLE_CHARS = 80;

/** A chat title as typed: one line, trimmed, at most 80 characters; empty is refused by the caller. */
export function cleanTitle(raw: unknown): string {
  return String(raw ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_TITLE_CHARS);
}

/** A new chat's title: its first line (pasted code makes the whole question a poor title), at most 80 characters. */
export function chatTitle(question: string): string {
  const line = question.split("\n").find((l) => l.trim()) ?? question;
  return line.trim().slice(0, 80);
}

/**
 * Citations whose document no longer exists lose their passage text and are marked deleted. Applied when a chat is
 * read, so a deleted file's text never comes back even for rows written before the delete cleared them.
 */
export function hideDeletedSources<T extends { citations: Citation[] }>(rows: T[], existing: Set<string>): T[] {
  return rows.map((r) => ({
    ...r,
    citations: (r.citations ?? []).map(
      (c): ShownCitation => (c.url || existing.has(c.documentId) ? c : { ...c, snippet: "", deleted: true }),
    ),
  }));
}

/** The ids, among those cited, of documents that still exist in this tenant. */
export async function existingDocumentIds(tx: Tx, tenantId: string, cited: string[]): Promise<Set<string>> {
  const ids = [...new Set(cited)];
  if (ids.length === 0) return new Set();
  const rows = await tx
    .select({ id: documents.id })
    .from(documents)
    .where(and(eq(documents.tenantId, tenantId), inArray(documents.id, ids)));
  return new Set(rows.map((r) => r.id));
}

/**
 * On document delete: blank the stored passage text in every chat of the tenant that cites it, and mark the
 * citation deleted, so the database stops holding the deleted file's text.
 */
export async function forgetDocumentInChats(tx: Tx, tenantId: string, documentId: string): Promise<void> {
  // Citations are sealed (they hold passages of the files), so the database can't look inside them: the tenant's
  // answers with citations are opened in batches here and the ones citing this document rewritten.
  let after = "";
  for (;;) {
    const rows = await tx
      .select({ id: messages.id, citations: messages.citations })
      .from(messages)
      .where(
        and(
          eq(messages.tenantId, tenantId),
          gt(messages.id, after),
          sql`${messages.citations} is not null and ${messages.citations} <> '[]'::jsonb`,
        ),
      )
      .orderBy(asc(messages.id))
      .limit(500);
    for (const r of rows) {
      const cs = r.citations ?? [];
      if (!cs.some((c) => c.documentId === documentId)) continue;
      await tx
        .update(messages)
        .set({
          citations: cs.map((c) =>
            c.documentId === documentId ? ({ ...c, snippet: "", deleted: true } as Citation) : c,
          ),
        })
        .where(and(eq(messages.tenantId, tenantId), eq(messages.id, r.id)));
    }
    if (rows.length < 500) return;
    after = rows[rows.length - 1]!.id;
  }
}
