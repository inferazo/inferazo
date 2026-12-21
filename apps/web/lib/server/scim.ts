/**
 * SCIM 2.0 (RFC 7643 resources, RFC 7644 protocol) for automatic user setup from Microsoft Entra ID, Okta and other
 * identity providers. One endpoint per workspace: <APP_URL>/scim/v2, authenticated by the workspace's bearer token.
 *
 * Users: create (links an existing Inferazo account with the same email, or makes one), read, list with
 * `filter=userName eq "..."` (and externalId, id, emails.value, displayName), PUT, PATCH (add/replace/remove, with or
 * without a path, "True"/"False" strings accepted), DELETE. Deactivating (active=false) or deleting removes the
 * workspace membership (the role is remembered for reactivation) and signs the person out; someone deactivated who
 * belongs to no other workspace cannot sign in at all (scim_user_blocked()).
 * Groups: create, read, list (`displayName eq`, `excludedAttributes=members`), PUT, PATCH members add/remove/replace,
 * DELETE. Group membership gives roles through the workspace's group → role mappings (Settings → Single sign-on →
 * Roles; matched on the group's display name or external id); owners are never changed by SCIM.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { roleFromGroups, ssoSettings } from "@inferazo/auth";
import { loadConfig } from "@inferazo/core";
import {
  logActivity,
  member,
  scimGroupMembers,
  scimGroups,
  scimTokens,
  scimUsers,
  session,
  ssoProvider,
  type Tx,
  user,
  withTenant,
} from "@inferazo/db";
import { and, asc, count, eq, inArray, isNull, ne, sql } from "drizzle-orm";
import { db } from "./services";

export const SCHEMA = {
  user: "urn:ietf:params:scim:schemas:core:2.0:User",
  group: "urn:ietf:params:scim:schemas:core:2.0:Group",
  list: "urn:ietf:params:scim:api:messages:2.0:ListResponse",
  error: "urn:ietf:params:scim:api:messages:2.0:Error",
  patch: "urn:ietf:params:scim:api:messages:2.0:PatchOp",
  spc: "urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig",
  resourceType: "urn:ietf:params:scim:schemas:core:2.0:ResourceType",
  schema: "urn:ietf:params:scim:schemas:core:2.0:Schema",
  enterprise: "urn:ietf:params:scim:schemas:extension:enterprise:2.0:User",
} as const;

export class ScimError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly scimType?: string,
  ) {
    super(message);
  }
}

export function scimJson(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(status === 204 ? null : JSON.stringify(body), {
    status,
    headers: { "content-type": "application/scim+json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export function scimErrorResponse(e: ScimError): Response {
  return scimJson(
    {
      schemas: [SCHEMA.error],
      status: String(e.status),
      detail: e.message,
      ...(e.scimType ? { scimType: e.scimType } : {}),
    },
    e.status,
  );
}

export function scimBase(): string {
  return `${loadConfig().appUrl}/scim/v2`;
}

// ---- tokens ----

const PREFIX = "izscim";
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A new token for the workspace; the old one stops working. Returns the token (shown once). */
export async function issueScimToken(tenantId: string, userId: string): Promise<{ token: string; hint: string }> {
  const secret = randomBytes(32).toString("base64url");
  const token = `${PREFIX}.${tenantId}.${secret}`;
  const hint = `${PREFIX}.…${secret.slice(-4)}`;
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .update(scimTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(scimTokens.tenantId, tenantId), isNull(scimTokens.revokedAt)));
    await tx
      .insert(scimTokens)
      .values({ id: crypto.randomUUID(), tenantId, tokenHash: sha(token), tokenHint: hint, createdBy: userId });
  });
  return { token, hint };
}

export async function revokeScimTokens(tenantId: string): Promise<void> {
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(scimTokens)
      .set({ revokedAt: new Date() })
      .where(and(eq(scimTokens.tenantId, tenantId), isNull(scimTokens.revokedAt))),
  );
}

export async function scimTokenInfo(tenantId: string) {
  const [t] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ hint: scimTokens.tokenHint, createdAt: scimTokens.createdAt, lastUsedAt: scimTokens.lastUsedAt })
      .from(scimTokens)
      .where(and(eq(scimTokens.tenantId, tenantId), isNull(scimTokens.revokedAt))),
  );
  return t ?? null;
}

/** The workspace a request's bearer token belongs to. 401 for anything else. */
export async function authenticate(req: Request): Promise<string> {
  const h = req.headers.get("authorization") ?? "";
  const m = /^Bearer\s+(izscim\.([A-Za-z0-9-]{1,64})\.[A-Za-z0-9_-]{20,})$/i.exec(h.trim());
  if (!m) throw new ScimError(401, "Send the workspace's SCIM token: Authorization: Bearer izscim.…");
  const token = m[1]!;
  const tenantId = m[2]!;
  const hash = sha(token);
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: scimTokens.id, hash: scimTokens.tokenHash, lastUsedAt: scimTokens.lastUsedAt })
      .from(scimTokens)
      .where(and(eq(scimTokens.tenantId, tenantId), isNull(scimTokens.revokedAt))),
  ).catch(() => []);
  const hit = rows.find(
    (r) => r.hash.length === hash.length && timingSafeEqual(Buffer.from(r.hash), Buffer.from(hash)),
  );
  if (!hit) throw new ScimError(401, "The SCIM token is not valid (it may have been replaced or revoked)");
  if (!hit.lastUsedAt || Date.now() - hit.lastUsedAt.getTime() > 60_000)
    await withTenant(db(), tenantId, (tx) =>
      tx
        .update(scimTokens)
        .set({ lastUsedAt: new Date() })
        .where(and(eq(scimTokens.tenantId, tenantId), eq(scimTokens.id, hit.id))),
    );
  return tenantId;
}

// ---- helpers ----

type ScimUserRow = typeof scimUsers.$inferSelect;
type ScimGroupRow = typeof scimGroups.$inferSelect;

function bool(v: unknown): boolean | undefined {
  if (typeof v === "boolean") return v;
  if (typeof v === "string" && /^(true|false)$/i.test(v)) return v.toLowerCase() === "true";
  return undefined;
}

function str(v: unknown, max = 500): string | undefined {
  if (v === null || v === undefined) return undefined;
  const s = String(v).trim();
  return s ? s.slice(0, max) : undefined;
}

/** `attr eq "value"` (the filters identity providers send). Anything else is 400 invalidFilter. */
export function parseFilter(f: string | null): { attr: string; value: string } | null {
  if (!f) return null;
  const m = /^\s*([A-Za-z][\w.:]*(?:\[[^\]]*\](?:\.\w+)?)?)\s+eq\s+"((?:[^"\\]|\\.)*)"\s*$/i.exec(f);
  if (!m)
    throw new ScimError(400, `Unsupported filter: ${f.slice(0, 200)}. Use attribute eq "value".`, "invalidFilter");
  let attr = m[1]!.trim();
  if (/^emails\[type eq "?\w+"?\]\.value$/i.test(attr)) attr = "emails.value";
  return { attr: attr.toLowerCase(), value: m[2]!.replace(/\\(.)/g, "$1") };
}

function paging(q: URLSearchParams) {
  const startIndex = Math.max(1, Number(q.get("startIndex") ?? 1) || 1);
  const c = q.get("count");
  const n = c === null ? 100 : Math.max(0, Math.min(200, Number(c) || 0));
  return { startIndex, count: n };
}

function primaryEmail(b: Record<string, unknown>): string | undefined {
  const emails = Array.isArray(b.emails) ? (b.emails as Record<string, unknown>[]) : [];
  const p = emails.find((e) => bool(e?.primary)) ?? emails.find((e) => e?.type === "work") ?? emails[0];
  const v = str(p?.value) ?? str(b.userName);
  return v && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v) ? v.toLowerCase() : undefined;
}

function cleanEmails(v: unknown): { value: string; type?: string; primary?: boolean }[] {
  if (!Array.isArray(v)) return [];
  return v
    .map((e: Record<string, unknown>) => ({
      value: str(e?.value, 320) ?? "",
      ...(str(e?.type) ? { type: str(e?.type, 40) } : {}),
      ...(bool(e?.primary) !== undefined ? { primary: bool(e?.primary) } : {}),
    }))
    .filter((e) => e.value)
    .slice(0, 10);
}

async function audit(tenantId: string, action: string, targetId: string, detail: Record<string, unknown>) {
  await withTenant(db(), tenantId, (tx) =>
    logActivity(tx, { tenantId, action, targetType: "user", targetId, detail: { by: "SCIM", ...detail } }),
  );
}

/** On Inferazo Cloud SCIM may only manage addresses at the domains the workspace's SSO provider claims. */
async function assertDomainAllowed(tenantId: string, email: string) {
  if (loadConfig().mode !== "saas") return;
  const [p] = await db()
    .select({ domain: ssoProvider.domain })
    .from(ssoProvider)
    .where(eq(ssoProvider.organizationId, tenantId));
  if (!p)
    throw new ScimError(
      400,
      "Set up single sign-on first: its email domains decide whom this workspace may provision",
      "invalidValue",
    );
  const d = email.split("@")[1] ?? "";
  const ok = p.domain.split(",").some((x) => d === x.trim() || d.endsWith(`.${x.trim()}`));
  if (!ok) throw new ScimError(400, `${d} is not one of this workspace's single sign-on domains`, "invalidValue");
}

// ---- roles and membership ----

async function groupNamesOf(
  tx: Tx,
  tenantId: string,
  scimUserId: string,
): Promise<{ id: string; displayName: string; externalId: string | null }[]> {
  return tx
    .select({ id: scimGroups.id, displayName: scimGroups.displayName, externalId: scimGroups.externalId })
    .from(scimGroupMembers)
    .innerJoin(
      scimGroups,
      and(eq(scimGroups.tenantId, scimGroupMembers.tenantId), eq(scimGroups.id, scimGroupMembers.groupId)),
    )
    .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimGroupMembers.scimUserId, scimUserId)));
}

async function wantedRole(tenantId: string, scimUserId: string, current: string | null): Promise<string> {
  const s = await ssoSettings(db(), tenantId);
  if ((s.groupRoles?.length ?? 0) === 0) return current ?? (s.defaultRole === "admin" ? "admin" : "member");
  const groups = await withTenant(db(), tenantId, (tx) => groupNamesOf(tx, tenantId, scimUserId));
  return roleFromGroups(groups.flatMap((g) => [g.displayName, g.externalId ?? ""]).filter(Boolean), s);
}

async function membership(tenantId: string, userId: string) {
  const [m] = await db()
    .select({ id: member.id, role: member.role })
    .from(member)
    .where(and(eq(member.organizationId, tenantId), eq(member.userId, userId)));
  return m ?? null;
}

/** Put the person in the workspace (or keep them) with the role their groups give; owners stay owners. */
async function ensureMember(tenantId: string, su: ScimUserRow, fallbackRole?: string | null) {
  const m = await membership(tenantId, su.userId);
  if (m?.role === "owner") return;
  const role = await wantedRole(tenantId, su.id, m?.role ?? fallbackRole ?? null);
  if (!m) {
    await db()
      .insert(member)
      .values({ id: crypto.randomUUID(), organizationId: tenantId, userId: su.userId, role, createdAt: new Date() });
    await audit(tenantId, "member.join", su.userId, { email: su.userName, role, via: "scim" });
  } else if (m.role !== role) {
    await db().update(member).set({ role }).where(eq(member.id, m.id));
    await audit(tenantId, "scim.role_change", su.userId, { email: su.userName, from: m.role, to: role });
  }
}

/** Remove the membership (remembering the role) and sign the person out of this workspace. */
async function suspend(tenantId: string, su: ScimUserRow): Promise<string | null> {
  const m = await membership(tenantId, su.userId);
  if (m?.role === "owner") {
    const [o] = await db()
      .select({ n: count() })
      .from(member)
      .where(and(eq(member.organizationId, tenantId), eq(member.role, "owner")));
    if ((o?.n ?? 0) <= 1)
      throw new ScimError(
        400,
        "This is the workspace's only owner; make another owner in Inferazo first",
        "mutability",
      );
  }
  if (m) await db().delete(member).where(eq(member.id, m.id));
  const others = await db().select({ id: member.id }).from(member).where(eq(member.userId, su.userId)).limit(1);
  // Signed out everywhere when this was their only workspace; otherwise only the sessions open in this workspace.
  if (others.length === 0) await db().delete(session).where(eq(session.userId, su.userId));
  else
    await db()
      .delete(session)
      .where(and(eq(session.userId, su.userId), eq(session.activeOrganizationId, tenantId)));
  return m?.role ?? null;
}

async function setActive(tenantId: string, su: ScimUserRow, active: boolean): Promise<ScimUserRow> {
  if (active === su.active) {
    if (active) await ensureMember(tenantId, su);
    return su;
  }
  if (!active) {
    const role = await suspend(tenantId, su);
    const [row] = await withTenant(db(), tenantId, (tx) =>
      tx
        .update(scimUsers)
        .set({ active: false, suspendedRole: role ?? su.suspendedRole, updatedAt: new Date() })
        .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.id, su.id)))
        .returning(),
    );
    await audit(tenantId, "scim.user_deactivate", su.userId, { email: su.userName });
    return row!;
  }
  const [row] = await withTenant(db(), tenantId, (tx) =>
    tx
      .update(scimUsers)
      .set({ active: true, suspendedRole: null, updatedAt: new Date() })
      .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.id, su.id)))
      .returning(),
  );
  await ensureMember(tenantId, row!, su.suspendedRole);
  await audit(tenantId, "scim.user_reactivate", su.userId, { email: su.userName });
  return row!;
}

// ---- users ----

async function userResource(tenantId: string, su: ScimUserRow) {
  const groups = await withTenant(db(), tenantId, (tx) => groupNamesOf(tx, tenantId, su.id));
  const formatted = [su.givenName, su.familyName].filter(Boolean).join(" ");
  return {
    schemas: [SCHEMA.user],
    id: su.id,
    ...(su.externalId ? { externalId: su.externalId } : {}),
    userName: su.userName,
    name: {
      ...(formatted ? { formatted } : {}),
      ...(su.givenName ? { givenName: su.givenName } : {}),
      ...(su.familyName ? { familyName: su.familyName } : {}),
    },
    ...(su.displayName ? { displayName: su.displayName } : {}),
    emails: su.emails.length ? su.emails : [{ value: su.userName, type: "work", primary: true }],
    active: su.active,
    groups: groups.map((g) => ({ value: g.id, display: g.displayName, $ref: `${scimBase()}/Groups/${g.id}` })),
    meta: {
      resourceType: "User",
      created: su.createdAt.toISOString(),
      lastModified: su.updatedAt.toISOString(),
      location: `${scimBase()}/Users/${su.id}`,
    },
  };
}

async function findScimUser(tenantId: string, id: string): Promise<ScimUserRow> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(scimUsers)
      .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.id, id))),
  );
  if (!r) throw new ScimError(404, `User ${id} not found`);
  return r;
}

/**
 * A workspace member not provisioned yet is found by userName/email and linked on first look, so an identity
 * provider "matching" existing people (Entra and Okta both do) takes them over instead of creating duplicates.
 */
async function linkExistingMember(tenantId: string, email: string): Promise<ScimUserRow | null> {
  const [m] = await db()
    .select({ userId: user.id, name: user.name, email: user.email })
    .from(member)
    .innerJoin(user, eq(user.id, member.userId))
    .where(and(eq(member.organizationId, tenantId), eq(sql`lower(${user.email})`, email.toLowerCase())));
  if (!m) return null;
  const [row] = await withTenant(db(), tenantId, (tx) =>
    tx
      .insert(scimUsers)
      .values({ id: crypto.randomUUID(), tenantId, userId: m.userId, userName: m.email, displayName: m.name || null })
      .onConflictDoNothing()
      .returning(),
  );
  if (row) return row;
  const [existing] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(scimUsers)
      .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.userId, m.userId))),
  );
  return existing ?? null;
}

export async function listUsers(tenantId: string, q: URLSearchParams) {
  const f = parseFilter(q.get("filter"));
  const { startIndex, count: n } = paging(q);
  let rows: ScimUserRow[];
  if (f) {
    const all = await withTenant(db(), tenantId, (tx) =>
      tx.select().from(scimUsers).where(eq(scimUsers.tenantId, tenantId)).orderBy(asc(scimUsers.createdAt)),
    );
    const v = f.value.toLowerCase();
    const pick = (r: ScimUserRow): boolean => {
      switch (f.attr) {
        case "username":
          return r.userName.toLowerCase() === v;
        case "externalid":
          return r.externalId === f.value;
        case "id":
          return r.id === f.value;
        case "emails.value":
        case "emails":
          return r.emails.some((e) => e.value.toLowerCase() === v) || r.userName.toLowerCase() === v;
        case "displayname":
          return (r.displayName ?? "").toLowerCase() === v;
        case "active":
          return String(r.active) === v;
        default:
          throw new ScimError(400, `Filtering on ${f.attr} is not supported`, "invalidFilter");
      }
    };
    rows = all.filter(pick);
    if (rows.length === 0 && (f.attr === "username" || f.attr === "emails.value") && /@/.test(v)) {
      const linked = await linkExistingMember(tenantId, v);
      if (linked) rows = [linked];
    }
  } else {
    rows = await withTenant(db(), tenantId, (tx) =>
      tx.select().from(scimUsers).where(eq(scimUsers.tenantId, tenantId)).orderBy(asc(scimUsers.createdAt)),
    );
  }
  const page = rows.slice(startIndex - 1, startIndex - 1 + n);
  return {
    schemas: [SCHEMA.list],
    totalResults: rows.length,
    startIndex,
    itemsPerPage: page.length,
    Resources: await Promise.all(page.map((r) => userResource(tenantId, r))),
  };
}

export async function getUser(tenantId: string, id: string) {
  return userResource(tenantId, await findScimUser(tenantId, id));
}

interface UserFields {
  userName?: string;
  externalId?: string | null;
  displayName?: string | null;
  givenName?: string | null;
  familyName?: string | null;
  emails?: { value: string; type?: string; primary?: boolean }[];
  active?: boolean;
}

function fieldsFromBody(b: Record<string, unknown>): UserFields {
  const name = (b.name ?? {}) as Record<string, unknown>;
  const out: UserFields = {};
  if (b.userName !== undefined) out.userName = str(b.userName, 320);
  if (b.externalId !== undefined) out.externalId = str(b.externalId, 300) ?? null;
  if (b.displayName !== undefined) out.displayName = str(b.displayName, 300) ?? null;
  if (name.givenName !== undefined) out.givenName = str(name.givenName, 200) ?? null;
  if (name.familyName !== undefined) out.familyName = str(name.familyName, 200) ?? null;
  if (b.emails !== undefined) out.emails = cleanEmails(b.emails);
  if (b.active !== undefined) {
    const a = bool(b.active);
    if (a === undefined) throw new ScimError(400, "active must be true or false", "invalidValue");
    out.active = a;
  }
  return out;
}

async function assertUserNameFree(tenantId: string, userName: string, exceptId?: string) {
  const [dup] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: scimUsers.id })
      .from(scimUsers)
      .where(
        and(
          eq(scimUsers.tenantId, tenantId),
          eq(sql`lower(${scimUsers.userName})`, userName.toLowerCase()),
          ...(exceptId ? [ne(scimUsers.id, exceptId)] : []),
        ),
      ),
  );
  if (dup) throw new ScimError(409, `A user with userName ${userName} already exists`, "uniqueness");
}

export async function createUser(tenantId: string, b: Record<string, unknown>) {
  const f = fieldsFromBody(b);
  if (!f.userName) throw new ScimError(400, "userName is required", "invalidValue");
  const email = primaryEmail(b);
  if (!email) throw new ScimError(400, "The user needs an email address (userName or emails)", "invalidValue");
  await assertDomainAllowed(tenantId, email);
  await assertUserNameFree(tenantId, f.userName);
  const name = f.displayName ?? ([f.givenName, f.familyName].filter(Boolean).join(" ") || email.split("@")[0]!);
  let [u] = await db()
    .select({ id: user.id })
    .from(user)
    .where(eq(sql`lower(${user.email})`, email));
  if (!u) {
    [u] = await db()
      .insert(user)
      .values({
        id: crypto.randomUUID(),
        name,
        email,
        emailVerified: false,
        createdAt: new Date(),
        updatedAt: new Date(),
      })
      .returning({ id: user.id });
  }
  const [taken] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: scimUsers.id })
      .from(scimUsers)
      .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.userId, u!.id))),
  );
  if (taken) throw new ScimError(409, `${email} is already provisioned in this workspace`, "uniqueness");
  const [row] = await withTenant(db(), tenantId, (tx) =>
    tx
      .insert(scimUsers)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        userId: u!.id,
        userName: f.userName!,
        externalId: f.externalId ?? null,
        displayName: f.displayName ?? null,
        givenName: f.givenName ?? null,
        familyName: f.familyName ?? null,
        emails: f.emails ?? [],
        active: f.active ?? true,
      })
      .returning(),
  );
  await audit(tenantId, "scim.user_create", u!.id, { email, active: row!.active });
  if (row!.active) await ensureMember(tenantId, row!);
  return userResource(tenantId, row!);
}

async function applyUserFields(tenantId: string, su: ScimUserRow, f: UserFields): Promise<ScimUserRow> {
  if (f.userName !== undefined) {
    if (!f.userName) throw new ScimError(400, "userName cannot be empty", "invalidValue");
    await assertUserNameFree(tenantId, f.userName, su.id);
  }
  const { active, ...rest } = f;
  const set = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined));
  let row = su;
  if (Object.keys(set).length) {
    [row] = (await withTenant(db(), tenantId, (tx) =>
      tx
        .update(scimUsers)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.id, su.id)))
        .returning(),
    )) as [ScimUserRow];
    await audit(tenantId, "scim.user_update", su.userId, { email: row.userName, fields: Object.keys(set) });
  }
  if (active !== undefined) row = await setActive(tenantId, row, active);
  return row;
}

export async function replaceUser(tenantId: string, id: string, b: Record<string, unknown>) {
  const su = await findScimUser(tenantId, id);
  const f = fieldsFromBody(b);
  // PUT replaces: attributes left out are cleared (userName is required).
  if (!f.userName) throw new ScimError(400, "userName is required", "invalidValue");
  const row = await applyUserFields(tenantId, su, {
    userName: f.userName,
    externalId: f.externalId ?? null,
    displayName: f.displayName ?? null,
    givenName: f.givenName ?? null,
    familyName: f.familyName ?? null,
    emails: f.emails ?? [],
    active: f.active ?? true,
  });
  return userResource(tenantId, row);
}

interface PatchOp {
  op?: string;
  path?: string;
  value?: unknown;
}

function patchOps(b: Record<string, unknown>): PatchOp[] {
  const ops = (b.Operations ?? b.operations) as PatchOp[] | undefined;
  if (!Array.isArray(ops) || ops.length === 0) throw new ScimError(400, "Operations is required", "invalidSyntax");
  for (const o of ops)
    if (!/^(add|replace|remove)$/i.test(String(o?.op ?? "")))
      throw new ScimError(400, `Unknown op ${o?.op}`, "invalidSyntax");
  return ops;
}

/** One user attribute path to the UserFields it changes (unknown attributes are accepted and ignored). */
function userFieldsForPath(path: string, value: unknown, su: ScimUserRow, remove: boolean): UserFields {
  const p = path.trim();
  const lower = p.toLowerCase().replace(/^urn:ietf:params:scim:schemas:core:2\.0:user:/, "");
  const v = remove ? null : value;
  if (lower === "active")
    return {
      active: remove
        ? false
        : (bool(value) ??
          (() => {
            throw new ScimError(400, "active must be true or false", "invalidValue");
          })()),
    };
  if (lower === "username") return { userName: str(v, 320) };
  if (lower === "externalid") return { externalId: str(v, 300) ?? null };
  if (lower === "displayname") return { displayName: str(v, 300) ?? null };
  if (lower === "name.givenname") return { givenName: str(v, 200) ?? null };
  if (lower === "name.familyname") return { familyName: str(v, 200) ?? null };
  if (lower === "name") {
    const n = (v ?? {}) as Record<string, unknown>;
    return { givenName: str(n.givenName, 200) ?? null, familyName: str(n.familyName, 200) ?? null };
  }
  if (lower === "emails") return { emails: remove ? [] : cleanEmails(Array.isArray(v) ? v : [v]) };
  const em = /^emails\[type eq "?(\w+)"?\]\.value$/i.exec(p);
  if (em) {
    const type = em[1]!;
    const rest = su.emails.filter((e) => e.type !== type);
    return {
      emails: remove
        ? rest
        : [
            ...rest,
            {
              value: str(v, 320) ?? "",
              type,
              primary: su.emails.length === 0 || su.emails.some((e) => e.type === type && e.primary),
            },
          ].filter((e) => e.value),
    };
  }
  return {};
}

export async function patchUser(tenantId: string, id: string, b: Record<string, unknown>) {
  let su = await findScimUser(tenantId, id);
  for (const op of patchOps(b)) {
    const remove = /^remove$/i.test(op.op!);
    let f: UserFields = {};
    if (op.path) f = userFieldsForPath(op.path, op.value, su, remove);
    else {
      if (remove) throw new ScimError(400, "remove needs a path", "noTarget");
      const v = (op.value ?? {}) as Record<string, unknown>;
      // A value object may use attribute paths as keys (Entra: "name.givenName"; Okta: { active: false }).
      for (const [k, x] of Object.entries(v)) f = { ...f, ...userFieldsForPath(k, x, su, false) };
    }
    su = await applyUserFields(tenantId, su, f);
  }
  return userResource(tenantId, su);
}

export async function deleteUser(tenantId: string, id: string) {
  const su = await findScimUser(tenantId, id);
  if (su.active) await suspend(tenantId, su);
  // Deleted means gone over SCIM (404 afterwards). The person keeps their Inferazo account but no longer belongs here.
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .delete(scimGroupMembers)
      .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimGroupMembers.scimUserId, id)));
    await tx.delete(scimUsers).where(and(eq(scimUsers.tenantId, tenantId), eq(scimUsers.id, id)));
  });
  await audit(tenantId, "scim.user_delete", su.userId, { email: su.userName });
}

// ---- groups ----

async function groupMembers(tenantId: string, groupId: string) {
  return withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: scimUsers.id, userName: scimUsers.userName })
      .from(scimGroupMembers)
      .innerJoin(
        scimUsers,
        and(eq(scimUsers.tenantId, scimGroupMembers.tenantId), eq(scimUsers.id, scimGroupMembers.scimUserId)),
      )
      .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimGroupMembers.groupId, groupId))),
  );
}

async function groupResource(tenantId: string, g: ScimGroupRow, q?: URLSearchParams) {
  const excluded = (q?.get("excludedAttributes") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim());
  const attrs = (q?.get("attributes") ?? "")
    .toLowerCase()
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const want = (a: string) => !excluded.includes(a) && (attrs.length === 0 || attrs.includes(a));
  const out: Record<string, unknown> = { schemas: [SCHEMA.group], id: g.id };
  if (want("displayname")) out.displayName = g.displayName;
  if (g.externalId && want("externalid")) out.externalId = g.externalId;
  if (want("members"))
    out.members = (await groupMembers(tenantId, g.id)).map((m) => ({
      value: m.id,
      display: m.userName,
      $ref: `${scimBase()}/Users/${m.id}`,
    }));
  out.meta = {
    resourceType: "Group",
    created: g.createdAt.toISOString(),
    lastModified: g.updatedAt.toISOString(),
    location: `${scimBase()}/Groups/${g.id}`,
  };
  return out;
}

async function findGroup(tenantId: string, id: string): Promise<ScimGroupRow> {
  const [g] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(scimGroups)
      .where(and(eq(scimGroups.tenantId, tenantId), eq(scimGroups.id, id))),
  );
  if (!g) throw new ScimError(404, `Group ${id} not found`);
  return g;
}

export async function listGroups(tenantId: string, q: URLSearchParams) {
  const f = parseFilter(q.get("filter"));
  const { startIndex, count: n } = paging(q);
  const all = await withTenant(db(), tenantId, (tx) =>
    tx.select().from(scimGroups).where(eq(scimGroups.tenantId, tenantId)).orderBy(asc(scimGroups.createdAt)),
  );
  const rows = f
    ? all.filter((g) => {
        if (f.attr === "displayname") return g.displayName.toLowerCase() === f.value.toLowerCase();
        if (f.attr === "externalid") return g.externalId === f.value;
        if (f.attr === "id") return g.id === f.value;
        throw new ScimError(400, `Filtering on ${f.attr} is not supported`, "invalidFilter");
      })
    : all;
  const page = rows.slice(startIndex - 1, startIndex - 1 + n);
  return {
    schemas: [SCHEMA.list],
    totalResults: rows.length,
    startIndex,
    itemsPerPage: page.length,
    Resources: await Promise.all(page.map((g) => groupResource(tenantId, g, q))),
  };
}

export async function getGroup(tenantId: string, id: string, q: URLSearchParams) {
  return groupResource(tenantId, await findGroup(tenantId, id), q);
}

function memberIds(v: unknown): string[] {
  const list = Array.isArray(v) ? v : v ? [v] : [];
  return list.map((m: Record<string, unknown>) => str(m?.value, 100)).filter((x): x is string => !!x);
}

/** Change a group's members; then every affected person's role is worked out again. */
async function setGroupMembers(
  tenantId: string,
  groupId: string,
  change: { add?: string[]; remove?: string[]; replace?: string[] },
) {
  const before = (await groupMembers(tenantId, groupId)).map((m) => m.id);
  const known = new Set(
    (
      await withTenant(db(), tenantId, (tx) =>
        tx.select({ id: scimUsers.id }).from(scimUsers).where(eq(scimUsers.tenantId, tenantId)),
      )
    ).map((r) => r.id),
  );
  let next = new Set(change.replace ?? before);
  for (const id of change.add ?? []) next.add(id);
  for (const id of change.remove ?? []) next.delete(id);
  next = new Set([...next].filter((id) => known.has(id)));
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .delete(scimGroupMembers)
      .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimGroupMembers.groupId, groupId)));
    if (next.size)
      await tx.insert(scimGroupMembers).values([...next].map((scimUserId) => ({ tenantId, groupId, scimUserId })));
  });
  const affected = [...new Set([...before, ...next])].filter((id) => before.includes(id) !== next.has(id));
  await refreshRoles(tenantId, affected);
}

async function refreshRoles(tenantId: string, scimUserIds: string[]) {
  if (scimUserIds.length === 0) return;
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(scimUsers)
      .where(and(eq(scimUsers.tenantId, tenantId), inArray(scimUsers.id, scimUserIds))),
  );
  for (const su of rows) if (su.active) await ensureMember(tenantId, su);
}

export async function createGroup(tenantId: string, b: Record<string, unknown>) {
  const displayName = str(b.displayName, 300);
  if (!displayName) throw new ScimError(400, "displayName is required", "invalidValue");
  const [dup] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ id: scimGroups.id })
      .from(scimGroups)
      .where(
        and(eq(scimGroups.tenantId, tenantId), eq(sql`lower(${scimGroups.displayName})`, displayName.toLowerCase())),
      ),
  );
  if (dup) throw new ScimError(409, `A group named ${displayName} already exists`, "uniqueness");
  const [g] = await withTenant(db(), tenantId, (tx) =>
    tx
      .insert(scimGroups)
      .values({ id: crypto.randomUUID(), tenantId, displayName, externalId: str(b.externalId, 300) ?? null })
      .returning(),
  );
  await audit(tenantId, "scim.group_create", g!.id, { name: displayName });
  const ids = memberIds(b.members);
  if (ids.length) await setGroupMembers(tenantId, g!.id, { replace: ids });
  return groupResource(tenantId, g!);
}

export async function replaceGroup(tenantId: string, id: string, b: Record<string, unknown>) {
  const g = await findGroup(tenantId, id);
  const displayName = str(b.displayName, 300) ?? g.displayName;
  const [row] = await withTenant(db(), tenantId, (tx) =>
    tx
      .update(scimGroups)
      .set({ displayName, externalId: str(b.externalId, 300) ?? null, updatedAt: new Date() })
      .where(and(eq(scimGroups.tenantId, tenantId), eq(scimGroups.id, id)))
      .returning(),
  );
  await setGroupMembers(tenantId, id, { replace: memberIds(b.members) });
  await audit(tenantId, "scim.group_update", id, { name: displayName });
  // A renamed group may now map to another role.
  await refreshRoles(
    tenantId,
    (await groupMembers(tenantId, id)).map((m) => m.id),
  );
  return groupResource(tenantId, row!);
}

export async function patchGroup(tenantId: string, id: string, b: Record<string, unknown>) {
  let g = await findGroup(tenantId, id);
  for (const op of patchOps(b)) {
    const kind = op.op!.toLowerCase();
    const path = (op.path ?? "").trim();
    const filtered = /^members\[value eq "([^"]+)"\]$/i.exec(path);
    if (filtered) {
      if (kind !== "remove") throw new ScimError(400, "Only remove works on a single member path", "invalidPath");
      await setGroupMembers(tenantId, id, { remove: [filtered[1]!] });
    } else if (/^members$/i.test(path)) {
      const ids = memberIds(op.value);
      if (kind === "add") await setGroupMembers(tenantId, id, { add: ids });
      else if (kind === "remove") await setGroupMembers(tenantId, id, ids.length ? { remove: ids } : { replace: [] });
      else await setGroupMembers(tenantId, id, { replace: ids });
    } else if (/^(displayname|externalid)$/i.test(path) || !path) {
      const v = (path ? { [path]: op.value } : (op.value ?? {})) as Record<string, unknown>;
      const set: Partial<ScimGroupRow> = {};
      for (const [k, x] of Object.entries(v)) {
        if (/^displayname$/i.test(k)) set.displayName = str(x, 300) ?? g.displayName;
        else if (/^externalid$/i.test(k)) set.externalId = kind === "remove" ? null : (str(x, 300) ?? null);
        else if (/^members$/i.test(k))
          await setGroupMembers(tenantId, id, kind === "add" ? { add: memberIds(x) } : { replace: memberIds(x) });
      }
      if (Object.keys(set).length) {
        [g] = (await withTenant(db(), tenantId, (tx) =>
          tx
            .update(scimGroups)
            .set({ ...set, updatedAt: new Date() })
            .where(and(eq(scimGroups.tenantId, tenantId), eq(scimGroups.id, id)))
            .returning(),
        )) as [ScimGroupRow];
        await refreshRoles(
          tenantId,
          (await groupMembers(tenantId, id)).map((m) => m.id),
        );
      }
    } else throw new ScimError(400, `Unsupported path ${path}`, "invalidPath");
  }
  await audit(tenantId, "scim.group_update", id, { name: g.displayName });
  return groupResource(tenantId, await findGroup(tenantId, id));
}

export async function deleteGroup(tenantId: string, id: string) {
  const g = await findGroup(tenantId, id);
  const was = (await groupMembers(tenantId, id)).map((m) => m.id);
  await withTenant(db(), tenantId, async (tx) => {
    await tx
      .delete(scimGroupMembers)
      .where(and(eq(scimGroupMembers.tenantId, tenantId), eq(scimGroupMembers.groupId, id)));
    await tx.delete(scimGroups).where(and(eq(scimGroups.tenantId, tenantId), eq(scimGroups.id, id)));
  });
  await refreshRoles(tenantId, was);
  await audit(tenantId, "scim.group_delete", id, { name: g.displayName });
}

// ---- discovery ----

export function serviceProviderConfig() {
  return {
    schemas: [SCHEMA.spc],
    documentationUri: "https://inferazo.com",
    patch: { supported: true },
    bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
    filter: { supported: true, maxResults: 200 },
    changePassword: { supported: false },
    sort: { supported: false },
    etag: { supported: false },
    authenticationSchemes: [
      {
        type: "oauthbearertoken",
        name: "Bearer token",
        description: "The workspace's SCIM token from Settings → Automatic user setup",
        primary: true,
      },
    ],
    meta: { resourceType: "ServiceProviderConfig", location: `${scimBase()}/ServiceProviderConfig` },
  };
}

export function resourceTypes() {
  return [
    {
      schemas: [SCHEMA.resourceType],
      id: "User",
      name: "User",
      endpoint: "/Users",
      schema: SCHEMA.user,
      meta: { resourceType: "ResourceType", location: `${scimBase()}/ResourceTypes/User` },
    },
    {
      schemas: [SCHEMA.resourceType],
      id: "Group",
      name: "Group",
      endpoint: "/Groups",
      schema: SCHEMA.group,
      meta: { resourceType: "ResourceType", location: `${scimBase()}/ResourceTypes/Group` },
    },
  ];
}

const attr = (name: string, type = "string", extra: Record<string, unknown> = {}) => ({
  name,
  type,
  multiValued: false,
  required: false,
  caseExact: false,
  mutability: "readWrite",
  returned: "default",
  uniqueness: "none",
  ...extra,
});

export function schemas() {
  return [
    {
      schemas: [SCHEMA.schema],
      id: SCHEMA.user,
      name: "User",
      attributes: [
        attr("userName", "string", { required: true, uniqueness: "server" }),
        attr("externalId"),
        attr("displayName"),
        attr("name", "complex", { subAttributes: [attr("givenName"), attr("familyName"), attr("formatted")] }),
        attr("emails", "complex", {
          multiValued: true,
          subAttributes: [attr("value"), attr("type"), attr("primary", "boolean")],
        }),
        attr("active", "boolean"),
        attr("groups", "complex", { multiValued: true, mutability: "readOnly" }),
      ],
      meta: { resourceType: "Schema", location: `${scimBase()}/Schemas/${SCHEMA.user}` },
    },
    {
      schemas: [SCHEMA.schema],
      id: SCHEMA.group,
      name: "Group",
      attributes: [
        attr("displayName", "string", { required: true }),
        attr("externalId"),
        attr("members", "complex", { multiValued: true, subAttributes: [attr("value"), attr("display")] }),
      ],
      meta: { resourceType: "Schema", location: `${scimBase()}/Schemas/${SCHEMA.group}` },
    },
  ];
}
