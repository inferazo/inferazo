/**
 * The space scope of the work in progress (spaces-schema.ts). withTenant() reads it and sets app.space_ids and
 * app.space_id for its transaction, so Postgres limits every statement to the scope's spaces.
 *
 * - A web request runs inside runRequestScope() (lib/server/http.ts handle()); requireTenant() fills it with the
 *   person's current space once it knows who they are. Before that (public links, webhooks) the scope is empty.
 * - A bot run's broker requests run inside withSpaceScope(run.space_id).
 * - Schedulers and other system tasks run with no scope: not limited to a space (rows they insert are placed by
 *   fill_space_id()). systemScope() leaves a request's scope on purpose, for admin-wide work such as backups.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { and, asc, eq, isNull, sql } from "drizzle-orm";
import { type Db, type Tx, withTenant } from "./client";
import { spaceMembers, spaces } from "./spaces-schema";

export interface SpaceScope {
  /** The spaces readable and writable; null = not limited (a system task). An empty list sees no space at all. */
  spaceIds: string[] | null;
  /** Where new rows go (the space_id column default). */
  spaceId: string | null;
}

const KEY = Symbol.for("inferazo.spaceScope");
const g = globalThis as unknown as { [KEY]?: AsyncLocalStorage<SpaceScope> };
// One store per process, even when the module is bundled twice (Next.js server chunks).
const als: AsyncLocalStorage<SpaceScope> = g[KEY] ?? new AsyncLocalStorage<SpaceScope>();
g[KEY] = als;

export function currentSpaceScope(): SpaceScope | undefined {
  return als.getStore();
}

/** Run fn with an open (not yet limited) scope that a later setRequestSpace() fills in. */
export function runRequestScope<T>(fn: () => T): T {
  return als.run({ spaceIds: null, spaceId: null }, fn);
}

/** Limit the rest of the current request scope to one space (requireTenant()). No-op outside a request scope. */
export function setRequestSpace(spaceId: string | null): void {
  const s = als.getStore();
  if (!s) return;
  s.spaceIds = spaceId ? [spaceId] : [];
  s.spaceId = spaceId;
}

/** Run fn limited to one space (a bot run in its space). */
export function withSpaceScope<T>(spaceId: string, fn: () => T): T {
  return als.run({ spaceIds: [spaceId], spaceId }, fn);
}

/** Run fn as a system task (every space), e.g. a workspace backup an admin started from a request. */
export function systemScope<T>(fn: () => T): T {
  return als.run({ spaceIds: null, spaceId: null }, fn);
}

/** The settings withTenant() applies for the current scope. "-" = a scope with no spaces (sees nothing). */
export function scopeSettings(s: SpaceScope | undefined): { ids: string; current: string } {
  if (!s || s.spaceIds === null) return { ids: "", current: "" };
  const ids = s.spaceIds.filter((x) => x && !x.includes(","));
  return { ids: ids.length ? ids.join(",") : "-", current: s.spaceId ?? "" };
}

export interface SpaceRow {
  id: string;
  name: string;
  kind: string;
  color: string | null;
  description: string | null;
  role: string;
}

/** The person's spaces in this workspace (not archived), General first. Reads with a system scope. */
export async function spacesOfUser(tx: Tx | Db, tenantId: string, userId: string): Promise<SpaceRow[]> {
  const rows = await tx
    .select({
      id: spaces.id,
      name: spaces.name,
      kind: spaces.kind,
      color: spaces.color,
      description: spaces.description,
      role: spaceMembers.role,
    })
    .from(spaceMembers)
    .innerJoin(spaces, and(eq(spaces.tenantId, spaceMembers.tenantId), eq(spaces.id, spaceMembers.spaceId)))
    .where(and(eq(spaceMembers.tenantId, tenantId), eq(spaceMembers.userId, userId), isNull(spaces.archivedAt)))
    .orderBy(sql`case ${spaces.kind} when 'general' then 0 when 'team' then 1 else 2 end`, asc(spaces.name));
  return rows;
}

/**
 * The search index (Qdrant) holds every space's passages under one tenant key. Within a space scope, searches are
 * limited to the documents and docs that RLS lets the scope see (its own and those shared into it); null = a system
 * task, not limited.
 */
export async function visibleKnowledgeIds(db: Db, tenantId: string): Promise<string[] | null> {
  const s = currentSpaceScope();
  if (!s || s.spaceIds === null) return null;
  return withTenant(db, tenantId, async (tx) => {
    const r = await tx.execute<{ id: string }>(sql`select id from documents union all select id from docs`);
    return r.rows.map((x) => x.id);
  });
}
