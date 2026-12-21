/**
 * Spaces (packages/db spaces-schema.ts): separate areas of a workspace. This file is the Spaces page and the sidebar
 * switcher: list, create, rename, archive, members and shares. Who may do what:
 * - Anyone makes a private space for themselves; workspace owners and admins make team spaces.
 * - A space's managers (and workspace admins, except in someone's private space) rename it, archive it and choose its
 *   members. General can't be archived, and everyone in the workspace stays in it.
 * - An item is shared from the space it lives in into another space the sharer belongs to; its members there see it
 *   and cannot change it. Its own space's members (or an admin) take the share back.
 */
import {
  bots,
  computers,
  docs,
  documents,
  logActivity,
  member,
  pages,
  routines,
  type SpaceRow,
  spaceMembers,
  spaceShares,
  spaces,
  spacesOfUser,
  systemScope,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { ADMIN_ROLES, type TenantContext } from "./context";
import { HttpError } from "./http";
import { db } from "./services";

export const SPACE_KINDS = ["team", "private"] as const;
export const SPACE_ROLES = ["manager", "member"] as const;
const COLORS = ["#2f6fed", "#0f9d58", "#d97706", "#9333ea", "#db2777", "#0891b2", "#4b5563"];

const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);

async function audit(ctx: TenantContext, action: string, targetId: string, detail: Record<string, unknown>) {
  await withTenant(db(), ctx.tenantId, (tx) =>
    logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action,
      targetType: "space",
      targetId,
      detail,
    }),
  );
}

export async function mySpaces(ctx: TenantContext): Promise<SpaceRow[]> {
  return withTenant(db(), ctx.tenantId, (tx) => spacesOfUser(tx, ctx.tenantId, ctx.userId));
}

type Space = typeof spaces.$inferSelect;

async function getSpace(ctx: TenantContext, id: string): Promise<Space> {
  const [s] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(spaces)
      .where(and(eq(spaces.tenantId, ctx.tenantId), eq(spaces.id, id))),
  );
  if (!s) throw new HttpError(404, "Not found");
  return s;
}

async function myRole(ctx: TenantContext, spaceId: string): Promise<string | null> {
  const [m] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.tenantId, ctx.tenantId),
          eq(spaceMembers.spaceId, spaceId),
          eq(spaceMembers.userId, ctx.userId),
        ),
      ),
  );
  return m?.role ?? null;
}

/** May this person see a space on the Spaces page: a member, or an admin for any space that isn't someone's private one. */
async function canSee(ctx: TenantContext, s: Space): Promise<boolean> {
  if (await myRole(ctx, s.id)) return true;
  return isAdmin(ctx) && s.kind !== "private";
}

/** May this person change a space and its members: its managers, or workspace admins (not in private spaces). */
async function assertManage(ctx: TenantContext, s: Space): Promise<void> {
  if ((await myRole(ctx, s.id)) === "manager") return;
  if (isAdmin(ctx) && s.kind !== "private") return;
  if (!(await canSee(ctx, s))) throw new HttpError(404, "Not found");
  throw new HttpError(403, "Only this space's managers and workspace admins can change it");
}

/** The Spaces page: every space this person may see, with member counts and their own role. */
export async function listSpaces(ctx: TenantContext) {
  const rows = await withTenant(db(), ctx.tenantId, async (tx) => {
    const all = await tx
      .select({
        id: spaces.id,
        name: spaces.name,
        kind: spaces.kind,
        description: spaces.description,
        color: spaces.color,
        archivedAt: spaces.archivedAt,
        createdAt: spaces.createdAt,
        members: sql<number>`(select count(*)::int from space_members m where m.tenant_id = ${spaces.tenantId} and m.space_id = ${spaces.id})`,
        myRole: sql<
          string | null
        >`(select m.role from space_members m where m.tenant_id = ${spaces.tenantId} and m.space_id = ${spaces.id} and m.user_id = ${ctx.userId})`,
      })
      .from(spaces)
      .where(eq(spaces.tenantId, ctx.tenantId))
      .orderBy(sql`case ${spaces.kind} when 'general' then 0 when 'team' then 1 else 2 end`, asc(spaces.name));
    return all.filter((s) => s.myRole || (isAdmin(ctx) && s.kind !== "private"));
  });
  return rows.map((s) => ({
    ...s,
    canManage: s.myRole === "manager" || (isAdmin(ctx) && s.kind !== "private"),
  }));
}

function cleanName(v: unknown): string {
  const name = String(v ?? "")
    .trim()
    .replace(/\s+/g, " ")
    .slice(0, 60);
  if (!name) throw new HttpError(400, "Give the space a name");
  return name;
}

function uniqueViolation(e: unknown): boolean {
  const err = e as { code?: string; cause?: { code?: string } };
  return err?.code === "23505" || err?.cause?.code === "23505";
}

export async function createSpace(
  ctx: TenantContext,
  b: { name?: unknown; kind?: unknown; description?: unknown; memberIds?: unknown },
) {
  const kind = String(b.kind ?? "team");
  if (!(SPACE_KINDS as readonly string[]).includes(kind)) throw new HttpError(400, "A space is team or private");
  if (kind === "team" && !isAdmin(ctx))
    throw new HttpError(403, "Only workspace owners and admins can make team spaces. You can make a private one.");
  const name = cleanName(b.name);
  const description = b.description ? String(b.description).trim().slice(0, 300) : null;
  const id = crypto.randomUUID();
  const others =
    kind === "team" && Array.isArray(b.memberIds)
      ? [...new Set(b.memberIds.map(String))].filter((u) => u !== ctx.userId)
      : [];
  const known = others.length ? await workspaceUserIds(ctx, others) : [];
  try {
    await withTenant(db(), ctx.tenantId, async (tx) => {
      const n = await tx.$count(spaces, eq(spaces.tenantId, ctx.tenantId));
      await tx.insert(spaces).values({
        id,
        tenantId: ctx.tenantId,
        name,
        kind,
        description,
        color: COLORS[n % COLORS.length]!,
        createdBy: ctx.userId,
      });
      await tx.insert(spaceMembers).values([
        { tenantId: ctx.tenantId, spaceId: id, userId: ctx.userId, role: "manager", addedBy: ctx.userId },
        ...known.map((u) => ({
          tenantId: ctx.tenantId,
          spaceId: id,
          userId: u,
          role: "member",
          addedBy: ctx.userId,
        })),
      ]);
    });
  } catch (e) {
    if (uniqueViolation(e)) throw new HttpError(409, `There is already a space called ${name}`, "name_taken");
    throw e;
  }
  await audit(ctx, "space.create", id, { name, kind, members: known.length + 1 });
  return { id, name, kind };
}

export async function updateSpace(
  ctx: TenantContext,
  id: string,
  b: { name?: unknown; description?: unknown; archived?: unknown },
) {
  const s = await getSpace(ctx, id);
  await assertManage(ctx, s);
  const set: Partial<Space> = {};
  if (b.name !== undefined) {
    if (s.kind === "general") throw new HttpError(400, "General keeps its name");
    set.name = cleanName(b.name);
  }
  if (b.description !== undefined) set.description = b.description ? String(b.description).trim().slice(0, 300) : null;
  if (b.archived !== undefined) {
    if (s.kind === "general") throw new HttpError(400, "General can't be archived");
    set.archivedAt = b.archived ? (s.archivedAt ?? new Date()) : null;
  }
  try {
    await withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .update(spaces)
        .set(set)
        .where(and(eq(spaces.tenantId, ctx.tenantId), eq(spaces.id, id))),
    );
  } catch (e) {
    if (uniqueViolation(e)) throw new HttpError(409, `There is already a space called ${set.name}`, "name_taken");
    throw e;
  }
  const action =
    b.archived === undefined ? "space.update" : b.archived ? "space.archive" : ("space.unarchive" as string);
  await audit(ctx, action, id, { name: set.name ?? s.name, ...(set.name ? { from: s.name } : {}) });
  return { ok: true };
}

/** Workspace members among these user ids. */
async function workspaceUserIds(ctx: TenantContext, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const rows = await db()
    .select({ userId: member.userId })
    .from(member)
    .where(and(eq(member.organizationId, ctx.tenantId), inArray(member.userId, ids)));
  return rows.map((r) => r.userId);
}

export async function spaceMembersOf(ctx: TenantContext, id: string) {
  const s = await getSpace(ctx, id);
  if (!(await canSee(ctx, s))) throw new HttpError(404, "Not found");
  const inSpace = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ userId: spaceMembers.userId, role: spaceMembers.role, addedAt: spaceMembers.createdAt })
      .from(spaceMembers)
      .where(and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id))),
  );
  const people = await db()
    .select({ userId: member.userId, name: user.name, email: user.email, workspaceRole: member.role })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(eq(member.organizationId, ctx.tenantId))
    .orderBy(asc(user.email));
  const role = new Map(inSpace.map((m) => [m.userId, m.role]));
  let canManage = true;
  try {
    await assertManage(ctx, s);
  } catch {
    canManage = false;
  }
  return {
    space: { id: s.id, name: s.name, kind: s.kind, description: s.description, archived: !!s.archivedAt },
    canManage,
    members: people.filter((p) => role.has(p.userId)).map((p) => ({ ...p, role: role.get(p.userId)! })),
    // Who can be added: everyone else in the workspace (a private space stays its maker's unless they add people).
    others: canManage ? people.filter((p) => !role.has(p.userId)) : [],
  };
}

export async function addSpaceMember(ctx: TenantContext, id: string, b: { userId?: unknown; role?: unknown }) {
  const s = await getSpace(ctx, id);
  await assertManage(ctx, s);
  const userId = String(b.userId ?? "");
  const role = String(b.role ?? "member");
  if (!(SPACE_ROLES as readonly string[]).includes(role)) throw new HttpError(400, "Role must be manager or member");
  if (!(await workspaceUserIds(ctx, [userId])).length) throw new HttpError(400, "That person isn't in this workspace");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(spaceMembers)
      .values({ tenantId: ctx.tenantId, spaceId: id, userId, role, addedBy: ctx.userId })
      .onConflictDoUpdate({
        target: [spaceMembers.tenantId, spaceMembers.spaceId, spaceMembers.userId],
        set: { role },
      }),
  );
  await audit(ctx, "space.member_add", id, { space: s.name, user_id: userId, role });
  return { ok: true };
}

async function managerCount(ctx: TenantContext, id: string): Promise<number> {
  return withTenant(db(), ctx.tenantId, (tx) =>
    tx.$count(
      spaceMembers,
      and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id), eq(spaceMembers.role, "manager")),
    ),
  );
}

export async function setSpaceMemberRole(ctx: TenantContext, id: string, userId: string, b: { role?: unknown }) {
  const s = await getSpace(ctx, id);
  await assertManage(ctx, s);
  const role = String(b.role ?? "");
  if (!(SPACE_ROLES as readonly string[]).includes(role)) throw new HttpError(400, "Role must be manager or member");
  const [cur] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id), eq(spaceMembers.userId, userId)),
      ),
  );
  if (!cur) throw new HttpError(404, "Not found");
  if (cur.role === "manager" && role !== "manager" && (await managerCount(ctx, id)) <= 1 && s.kind !== "general")
    throw new HttpError(400, "A space keeps at least one manager. Make someone else a manager first.", "last_manager");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .update(spaceMembers)
      .set({ role })
      .where(
        and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id), eq(spaceMembers.userId, userId)),
      ),
  );
  await audit(ctx, "space.member_role", id, { space: s.name, user_id: userId, from: cur.role, to: role });
  return { ok: true };
}

export async function removeSpaceMember(ctx: TenantContext, id: string, userId: string) {
  const s = await getSpace(ctx, id);
  // Anyone may leave a space (except General); taking someone else out needs a manager or an admin.
  if (userId !== ctx.userId) await assertManage(ctx, s);
  if (s.kind === "general") throw new HttpError(400, "Everyone in the workspace stays in General");
  const [cur] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id), eq(spaceMembers.userId, userId)),
      ),
  );
  if (!cur) throw new HttpError(404, "Not found");
  if (cur.role === "manager" && (await managerCount(ctx, id)) <= 1)
    throw new HttpError(400, "A space keeps at least one manager. Make someone else a manager first.", "last_manager");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(spaceMembers)
      .where(
        and(eq(spaceMembers.tenantId, ctx.tenantId), eq(spaceMembers.spaceId, id), eq(spaceMembers.userId, userId)),
      ),
  );
  await audit(ctx, "space.member_remove", id, { space: s.name, user_id: userId, left: userId === ctx.userId });
  return { ok: true };
}

/** Make a space the current one for this person (the switcher). They must be a member and it must not be archived. */
export async function assertCanSwitch(ctx: TenantContext, id: string): Promise<SpaceRow> {
  const mine = await mySpaces(ctx);
  const s = mine.find((x) => x.id === id);
  if (!s) throw new HttpError(404, "Not found");
  return s;
}

// ---------------------------------------------------------------------------------------------------------------
// Shares

/** What can be shared into another space, and the table it lives in. */
export const SHAREABLE = {
  bot: { table: bots, label: (r: { name?: string }) => r.name },
  document: { table: documents, label: (r: { filename?: string }) => r.filename },
  doc: { table: docs, label: (r: { title?: string }) => r.title },
  page: { table: pages, label: (r: { title?: string }) => r.title },
  routine: { table: routines, label: (r: { name?: string }) => r.name },
  computer: { table: computers, label: (r: { name?: string }) => r.name },
} as const;
export type ShareType = keyof typeof SHAREABLE;

/** Share one item of the current space into another space this person belongs to (read-only there). */
export async function shareItem(ctx: TenantContext, b: { type?: unknown; id?: unknown; spaceId?: unknown }) {
  const type = String(b.type ?? "") as ShareType;
  const def = SHAREABLE[type];
  if (!def) throw new HttpError(400, `Share one of: ${Object.keys(SHAREABLE).join(", ")}`);
  const itemId = String(b.id ?? "");
  const target = String(b.spaceId ?? "");
  if (!ctx.spaceId) throw new HttpError(400, "You are not in a space");
  if (target === ctx.spaceId) throw new HttpError(400, "It is already in this space");
  await assertCanSwitch(ctx, target).catch(() => {
    throw new HttpError(403, "You can share only into spaces you belong to");
  });
  // The item must live in the current space (not merely be shared into it): RLS on the request's scope plus space_id.
  const t = def.table;
  const [row] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(t)
      .where(and(eq(t.tenantId, ctx.tenantId), eq(t.id, itemId), eq(t.spaceId, ctx.spaceId!))),
  );
  if (!row) throw new HttpError(404, "Not found");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .insert(spaceShares)
      .values({
        tenantId: ctx.tenantId,
        spaceId: target,
        resourceType: type,
        resourceId: itemId,
        fromSpaceId: ctx.spaceId!,
        sharedBy: ctx.userId,
      })
      .onConflictDoNothing(),
  );
  await audit(ctx, "space.share", target, {
    type,
    shared_item: def.label(row as never) ?? itemId,
    item_id: itemId,
    from_space_id: ctx.spaceId,
  });
  return { ok: true };
}

/** Shares out of and into the current space (the item's own space may take it back; so may the receiving space). */
export async function listShares(ctx: TenantContext) {
  if (!ctx.spaceId) return { out: [], in: [] };
  const sid = ctx.spaceId;
  const rows = await systemScope(() =>
    withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select({
          spaceId: spaceShares.spaceId,
          fromSpaceId: spaceShares.fromSpaceId,
          type: spaceShares.resourceType,
          id: spaceShares.resourceId,
          createdAt: spaceShares.createdAt,
          name: sql<string | null>`case ${spaceShares.resourceType}
            when 'bot' then (select name from bots x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            when 'document' then (select filename from documents x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            when 'doc' then (select title from docs x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            when 'page' then (select title from pages x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            when 'routine' then (select name from routines x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            when 'computer' then (select name from computers x where x.tenant_id = ${spaceShares.tenantId} and x.id = ${spaceShares.resourceId})
            end`,
          spaceName: sql<string>`(select name from spaces s where s.tenant_id = ${spaceShares.tenantId} and s.id = ${spaceShares.spaceId})`,
          fromSpaceName: sql<string>`(select name from spaces s where s.tenant_id = ${spaceShares.tenantId} and s.id = ${spaceShares.fromSpaceId})`,
        })
        .from(spaceShares)
        .where(
          and(
            eq(spaceShares.tenantId, ctx.tenantId),
            sql`(${spaceShares.spaceId} = ${sid} or ${spaceShares.fromSpaceId} = ${sid})`,
          ),
        )
        .orderBy(asc(spaceShares.createdAt)),
    ),
  );
  return { out: rows.filter((r) => r.fromSpaceId === sid), in: rows.filter((r) => r.spaceId === sid) };
}

export async function unshareItem(ctx: TenantContext, b: { type?: unknown; id?: unknown; spaceId?: unknown }) {
  const type = String(b.type ?? "");
  const itemId = String(b.id ?? "");
  const target = String(b.spaceId ?? "");
  const [sh] = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select()
      .from(spaceShares)
      .where(
        and(
          eq(spaceShares.tenantId, ctx.tenantId),
          eq(spaceShares.spaceId, target),
          eq(spaceShares.resourceType, type),
          eq(spaceShares.resourceId, itemId),
        ),
      ),
  );
  if (!sh) throw new HttpError(404, "Not found");
  // From the item's own space or the space it was shared into, as a member there (or an admin).
  const here = ctx.spaceId === sh.fromSpaceId || ctx.spaceId === sh.spaceId;
  if (!here && !isAdmin(ctx)) throw new HttpError(404, "Not found");
  await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .delete(spaceShares)
      .where(
        and(
          eq(spaceShares.tenantId, ctx.tenantId),
          eq(spaceShares.spaceId, target),
          eq(spaceShares.resourceType, type),
          eq(spaceShares.resourceId, itemId),
        ),
      ),
  );
  await audit(ctx, "space.unshare", target, { type, item_id: itemId, from_space_id: sh.fromSpaceId });
  return { ok: true };
}

/** Items of the current space that can be shared (names only, for the Spaces page's share form). */
export async function shareableItems(ctx: TenantContext) {
  if (!ctx.spaceId) return [];
  const sid = ctx.spaceId;
  const r = await withTenant(db(), ctx.tenantId, (tx) =>
    tx.execute<{ type: string; id: string; name: string }>(sql`
      (select 'bot' as type, id, name from bots where tenant_id = ${ctx.tenantId} and space_id = ${sid} order by name limit 200)
      union all (select 'document', id, filename from documents where tenant_id = ${ctx.tenantId} and space_id = ${sid} order by created_at desc limit 200)
      union all (select 'doc', id, title from docs where tenant_id = ${ctx.tenantId} and space_id = ${sid} and visibility = 'workspace' order by updated_at desc limit 200)
      union all (select 'page', id, title from pages where tenant_id = ${ctx.tenantId} and space_id = ${sid} and workspace order by updated_at desc limit 200)
      union all (select 'routine', id, name from routines where tenant_id = ${ctx.tenantId} and space_id = ${sid} order by name limit 200)
      union all (select 'computer', id, name from computers where tenant_id = ${ctx.tenantId} and space_id = ${sid} order by name limit 200)`),
  );
  return r.rows;
}
