import { logActivity, pages, pageVersion, parseLiveDoc, withTenant } from "@inferazo/db";
import { and, eq } from "drizzle-orm";
import { requireTenant } from "@/lib/server/context";
import { HttpError, handle, json, readJson } from "@/lib/server/http";
import { publicDoc } from "@/lib/server/live-pages";
import { canChange, changeablePage, linksOf, readablePage, versionsOf } from "@/lib/server/pages";
import { db } from "@/lib/server/services";
import { getSettings } from "@/lib/server/tenants";

export const dynamic = "force-dynamic";
type P = { params: Promise<{ id: string }> };

export const GET = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = await readablePage(ctx, (await params).id);
  const mine = canChange(ctx, p);
  const [v, versions, links, settings] = await Promise.all([
    withTenant(db(), ctx.tenantId, (tx) => pageVersion(tx, ctx.tenantId, p.id)),
    versionsOf(ctx, p.id),
    mine ? linksOf(ctx, p.id) : Promise.resolve([]),
    withTenant(db(), ctx.tenantId, (tx) => getSettings(tx, ctx.tenantId)),
  ]);
  return json({
    page: { ...p, canChange: mine },
    // App pages' HTML is only ever served inside the sandboxed frame (/pf/<id>), never to this page's own origin.
    content: p.kind === "report" ? (v?.content ?? "") : null,
    // Live pages: the blocks (the owner sees their queries and bindings; other members only what to draw).
    blocks: p.kind === "live" && v ? publicDoc(parseLiveDoc(v.content), "member", mine) : null,
    liveAllowed: settings.allowLivePages,
    versions,
    links,
    linksAllowed: settings.allowPageLinks,
  });
});

/** Rename, or share with the workspace / stop sharing. */
export const PATCH = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = await changeablePage(ctx, (await params).id);
  const b = await readJson<{ title?: unknown; workspace?: unknown }>(req);
  const set: Partial<typeof pages.$inferInsert> = {};
  if (typeof b.title === "string" && b.title.trim()) set.title = b.title.trim().slice(0, 200);
  if (typeof b.workspace === "boolean") set.workspace = b.workspace;
  if (Object.keys(set).length === 0) throw new HttpError(400, "Nothing to change");
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx
      .update(pages)
      .set({ ...set, updatedAt: new Date() })
      .where(and(eq(pages.tenantId, ctx.tenantId), eq(pages.id, p.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "page.change",
      targetType: "page",
      targetId: p.id,
      detail: { ...(typeof set.workspace === "boolean" ? { workspace: set.workspace } : {}), renamed: !!set.title },
    });
  });
  return json({ ok: true });
});

export const DELETE = handle(async (req, { params }: P) => {
  const ctx = await requireTenant(req);
  const p = await changeablePage(ctx, (await params).id);
  await withTenant(db(), ctx.tenantId, async (tx) => {
    await tx.delete(pages).where(and(eq(pages.tenantId, ctx.tenantId), eq(pages.id, p.id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "page.delete",
      targetType: "page",
      targetId: p.id,
      detail: { kind: p.kind },
    });
  });
  return json({ ok: true });
});
