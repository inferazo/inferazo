import { logActivity, withTenant } from "@inferazo/db";
import { noteToMarkdown, noteToText } from "@inferazo/scribe";
import { assertId } from "@/lib/server/bots";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle } from "@/lib/server/http";
import { noteSections, ownNote } from "@/lib/server/scribe";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/** Export an approved note as text (paste into the record system) or Markdown. ?format=txt|md */
export const GET = handle(async (req, { params }: { params: Promise<{ id: string }> }) => {
  const ctx = await requireTenant(req);
  const { id } = await params;
  assertId(id);
  const format = new URL(req.url).searchParams.get("format") === "md" ? "md" : "txt";
  const n = await withTenant(db(), ctx.tenantId, async (tx) => {
    const n = await ownNote(tx, ctx, id);
    if (n.status !== "approved" || !n.checkedAt || !noteSections(n))
      throw new HttpError(409, "Check and approve the note before exporting it");
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "scribe.export",
      targetType: "scribe_note",
      targetId: id,
      detail: { format },
    });
    return n;
  });
  const sections = noteSections(n)!;
  const body =
    format === "md"
      ? noteToMarkdown(n.title, sections, { approvedBy: n.approvedBy, at: n.approvedAt })
      : noteToText(n.title, sections);
  const safe =
    n.title
      .replace(/[^A-Za-z0-9 _-]+/g, "")
      .trim()
      .replace(/\s+/g, "-")
      .slice(0, 60) || "note";
  return new Response(body, {
    headers: {
      "content-type": format === "md" ? "text/markdown; charset=utf-8" : "text/plain; charset=utf-8",
      "content-disposition": `attachment; filename="${safe}.${format}"`,
      "cache-control": "no-store",
    },
  });
});
