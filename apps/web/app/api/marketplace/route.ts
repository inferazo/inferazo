import { INFERAZO_LIBRARY, LIBRARY_CATALOG_VERSION } from "@inferazo/bots/web";
import { libraryInstalls, libraryItems, withTenant } from "@inferazo/db";
import { and, desc, eq, ne, or } from "drizzle-orm";
import { PACKS } from "@/lib/packs";
import { isAdminRole } from "@/lib/server/agent-skills";
import { requireTenant } from "@/lib/server/context";
import { handle, json } from "@/lib/server/http";
import { libraryVerdict } from "@/lib/server/library-catalog";
import { db } from "@/lib/server/services";

export const dynamic = "force-dynamic";

/**
 * The Library: Inferazo's signed catalog, items the workspace shared (pending ones only to admins and their sharer),
 * community items (unverified), and what is installed. Everyone may look; only admins install.
 */
export const GET = handle(async (req) => {
  const ctx = await requireTenant(req);
  const admin = isAdminRole(ctx);
  const v = libraryVerdict();
  const out = await withTenant(db(), ctx.tenantId, async (tx) => {
    const items = await tx
      .select()
      .from(libraryItems)
      .where(
        and(
          eq(libraryItems.tenantId, ctx.tenantId),
          admin
            ? ne(libraryItems.status, "deleted")
            : or(eq(libraryItems.status, "approved"), eq(libraryItems.submittedBy, ctx.userId)),
        ),
      )
      .orderBy(desc(libraryItems.createdAt));
    const installs = await tx
      .select()
      .from(libraryInstalls)
      .where(eq(libraryInstalls.tenantId, ctx.tenantId))
      .orderBy(desc(libraryInstalls.installedAt));
    return { items, installs };
  });
  const installsOf = (key: string) => out.installs.filter((i) => i.itemKey === key).map((i) => i.id);
  return json({
    canManage: admin,
    catalog: { version: LIBRARY_CATALOG_VERSION, signature: v.ok ? "good" : v.reason },
    inferazo: INFERAZO_LIBRARY.map((i) => ({
      key: i.id,
      kind: i.kind,
      name: i.name,
      description: i.description,
      category: i.category,
      source: "inferazo",
      verified: v.ok && v.verified.has(i.id),
      installs: installsOf(i.id),
    })),
    shared: out.items.map((r) => ({
      key: `workspace:${r.id}`,
      id: r.id,
      kind: r.kind,
      name: r.name,
      description: r.description,
      category: r.category,
      source: r.source,
      status: r.status,
      verified: false,
      originUrl: r.originUrl,
      mine: r.submittedBy === ctx.userId,
      installs: installsOf(`workspace:${r.id}`),
      createdAt: r.createdAt,
    })),
    installs: out.installs.map((i) => ({
      id: i.id,
      itemKey: i.itemKey,
      kind: i.kind,
      name: i.name,
      added: i.added,
      installedAt: i.installedAt,
    })),
    // Packs install from the Packs page (their own quick check runs first).
    packs: PACKS.map((p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      description: p.description,
      unavailable: p.unavailable ?? null,
    })),
    // Site playbooks (per-site instructions for agent computers) are listed here once Computers ships them.
    playbooks: [],
  });
});
