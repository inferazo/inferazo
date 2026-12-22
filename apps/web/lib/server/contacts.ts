import {
  applyImportRows,
  type Contact,
  ContactInputError,
  cleanContactFields,
  createContact,
  csvToContacts,
  deleteContact,
  type ImportRow,
  listContacts,
  sendersToContacts,
  type TaskActor,
  updateContact,
} from "@inferazo/bots/web";
import {
  botMail,
  chats,
  contactImports,
  contacts,
  indexPending,
  logActivity,
  meetingSessions,
  member,
  messages,
  type Tx,
  tasks,
  textMatches,
  user,
  withTenant,
} from "@inferazo/db";
import { and, desc, eq, ilike, or, sql } from "drizzle-orm";
import { ADMIN_ROLES, personName, type TenantContext } from "./context";
import { HttpError, notFound } from "./http";
import { callConnector, reachable } from "./mailboxes";
import { db } from "./services";

/**
 * The Contacts page (rules and storage: packages/bots/src/contacts.ts, packages/db/src/work-schema.ts).
 *
 *   read, add, change      every member of the workspace
 *   delete                 the person who added the contact, owners and admins
 *   import (CSV, mailbox)  anyone prepares one; nothing is added until an owner or admin approves it
 *
 * The timeline ties a contact to what the workspace already holds by email address: task cards about them, bots'
 * mail with them, the viewer's own meetings they were in and the viewer's own chats that mention the address. Mail
 * in connected mailboxes is looked up live, as the viewer, through the gateway (their scope, logged) and is never
 * copied here. There is nothing outbound: no lists, no campaigns, no sending.
 */
const isAdmin = (ctx: TenantContext) => (ADMIN_ROLES as readonly string[]).includes(ctx.role);
const actor = (ctx: TenantContext): TaskActor => ({ kind: "person", id: ctx.userId, label: personName(ctx) });

async function guarded<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    if (e instanceof ContactInputError) throw new HttpError(400, e.message, "invalid");
    throw e;
  }
}

const view = (ctx: TenantContext, c: Contact) => ({
  ...c,
  canDelete: c.createdBy === ctx.userId || isAdmin(ctx),
});

export async function contactList(ctx: TenantContext, f: { q?: string; tag?: string }) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const list = await listContacts(tx, ctx.tenantId, f);
    const [{ n } = { n: 0 }] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(contactImports)
      .where(and(eq(contactImports.tenantId, ctx.tenantId), eq(contactImports.status, "pending")));
    const tags = [...new Set(list.flatMap((c) => c.tags))].sort();
    return { contacts: list.map((c) => view(ctx, c)), tags, pendingImports: n, canApprove: isAdmin(ctx) };
  });
}

export async function addContact(ctx: TenantContext, raw: Record<string, unknown>) {
  return guarded(() =>
    withTenant(db(), ctx.tenantId, async (tx) =>
      view(ctx, await createContact(tx, ctx.tenantId, actor(ctx), cleanContactFields(raw ?? {}))),
    ),
  );
}

export async function changeContact(ctx: TenantContext, id: string, raw: Record<string, unknown>) {
  return guarded(() =>
    withTenant(db(), ctx.tenantId, async (tx) => {
      const c = await updateContact(tx, ctx.tenantId, actor(ctx), id, cleanContactFields(raw ?? {}));
      if (!c) throw notFound();
      return view(ctx, c);
    }),
  );
}

export async function removeContact(ctx: TenantContext, id: string) {
  await withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await loadContact(tx, ctx, id);
    if (c.createdBy !== ctx.userId && !isAdmin(ctx))
      throw new HttpError(403, "Only the person who added a contact or an admin can delete it", "forbidden");
    await deleteContact(tx, ctx.tenantId, actor(ctx), id);
  });
}

async function loadContact(tx: Tx, ctx: TenantContext, id: string): Promise<Contact> {
  const [c] = await tx
    .select()
    .from(contacts)
    .where(and(eq(contacts.tenantId, ctx.tenantId), eq(contacts.id, id)));
  if (!c) throw notFound();
  return c;
}

export interface TimelineItem {
  kind: "task" | "botmail" | "meeting" | "chat" | "email";
  at: string;
  title: string;
  detail: string;
  href: string | null;
}

/** LIKE pattern for a literal: %, _ and \ in an address match themselves. */
const like = (s: string) => `%${s.replace(/[\\%_]/g, "\\$&")}%`;

/** What the workspace holds about this address, newest first. Only things this person may already see. */
async function storedTimeline(tx: Tx, ctx: TenantContext, c: Contact): Promise<TimelineItem[]> {
  const out: TimelineItem[] = [];
  if (c.email) {
    const cards = await tx
      .select()
      .from(tasks)
      .where(and(eq(tasks.tenantId, ctx.tenantId), eq(tasks.contactEmail, c.email)))
      .orderBy(desc(tasks.updatedAt))
      .limit(50);
    for (const t of cards)
      out.push({
        kind: "task",
        at: t.updatedAt.toISOString(),
        title: t.title,
        detail: [t.status === "done" ? "Done" : t.status, t.ownerLabel, t.dueOn ? `due ${t.dueOn}` : ""]
          .filter(Boolean)
          .join(" · "),
        href: "/tasks",
      });
    const mail = await tx
      .select({
        id: botMail.id,
        direction: botMail.direction,
        subject: botMail.subject,
        from: botMail.fromAddr,
        to: botMail.toAddr,
        status: botMail.status,
        createdAt: botMail.createdAt,
      })
      .from(botMail)
      .where(
        and(
          eq(botMail.tenantId, ctx.tenantId),
          or(ilike(botMail.fromAddr, like(c.email)), ilike(botMail.toAddr, like(c.email))),
        ),
      )
      .orderBy(desc(botMail.createdAt))
      .limit(50);
    for (const m of mail)
      out.push({
        kind: "botmail",
        at: m.createdAt.toISOString(),
        title: m.subject || "(no subject)",
        detail: m.direction === "in" ? `To a bot (${m.to})` : `From a bot (${m.from}) · ${m.status}`,
        href: "/ask/bots/email",
      });
    // The viewer's own Ask chats that mention the address.
    // Message text is sealed: the blind index finds candidates, the address is checked in the opened text.
    await indexPending(tx, ctx.tenantId);
    const email = c.email.toLowerCase();
    const seen = new Set<string>();
    const mine = (
      await tx
        .select({ id: chats.id, title: chats.title, at: messages.createdAt, content: messages.content })
        .from(messages)
        .innerJoin(chats, and(eq(chats.tenantId, messages.tenantId), eq(chats.id, messages.chatId)))
        .where(
          and(
            eq(messages.tenantId, ctx.tenantId),
            eq(chats.userId, ctx.userId),
            textMatches(messages.contentIdx, c.email),
          ),
        )
        .orderBy(desc(messages.createdAt))
        .limit(300)
    )
      .filter((m) => m.content.toLowerCase().includes(email) && !seen.has(m.id) && !!seen.add(m.id))
      .slice(0, 20);
    for (const m of mine)
      out.push({
        kind: "chat",
        at: m.at.toISOString(),
        title: m.title,
        detail: "One of your chats mentions this address",
        href: `/ask?chat=${m.id}`,
      });
  }
  // The viewer's own meetings (the meeting bot lists who was in the call by name).
  const met = await tx
    .select()
    .from(meetingSessions)
    .where(and(eq(meetingSessions.tenantId, ctx.tenantId), eq(meetingSessions.createdBy, ctx.userId)))
    .orderBy(desc(meetingSessions.createdAt))
    .limit(200);
  const names = [c.name.toLowerCase(), c.email ?? ""].filter(Boolean);
  for (const m of met)
    if (m.participants.some((p) => names.includes(p.trim().toLowerCase())))
      out.push({
        kind: "meeting",
        at: (m.startsAt ?? m.joinedAt ?? m.createdAt).toISOString(),
        title: m.title,
        detail: `Meeting · ${m.status}`,
        href: "/ask/scribe",
      });
  return out.sort((a, b) => b.at.localeCompare(a.at));
}

export async function contactDetail(ctx: TenantContext, id: string) {
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const c = await loadContact(tx, ctx, id);
    return { contact: view(ctx, c), timeline: await storedTimeline(tx, ctx, c) };
  });
}

/** Mail with this address in the mailboxes this person may read: looked up now, never stored. */
export async function contactMail(ctx: TenantContext, id: string) {
  const c = await withTenant(db(), ctx.tenantId, (tx) => loadContact(tx, ctx, id));
  if (!c.email) return { emails: [] as TimelineItem[], mailboxes: [] as string[], errors: [] as string[] };
  const boxes = await reachable(ctx, "mail", "search_messages");
  const emails: TimelineItem[] = [];
  const errors: string[] = [];
  for (const b of boxes.slice(0, 5)) {
    try {
      const found = await callConnector<any[]>(ctx, b.handle, "search_messages", { query: c.email, limit: 10 });
      for (const m of Array.isArray(found) ? found : [])
        emails.push({
          kind: "email",
          at: m.date ? new Date(m.date).toISOString() : "",
          title: String(m.subject ?? "(no subject)"),
          detail: `${b.name} · from ${String(m.from ?? "")}`,
          href: "/mail",
        });
    } catch (e) {
      errors.push(`${b.name}: ${(e as Error).message}`);
    }
  }
  return {
    emails: emails.sort((a, b) => b.at.localeCompare(a.at)),
    mailboxes: boxes.map((b) => b.name),
    errors,
  };
}

// ---------------------------------------------------------------------------------------------------------------
// Imports: prepared by anyone, added only when an admin approves
// ---------------------------------------------------------------------------------------------------------------

const importView = (i: typeof contactImports.$inferSelect, full = false) => ({
  id: i.id,
  source: i.source,
  sourceLabel: i.sourceLabel,
  status: i.status,
  rowCount: i.rowCount,
  added: i.added,
  merged: i.merged,
  requestedByLabel: i.requestedByLabel,
  createdAt: i.createdAt,
  decidedAt: i.decidedAt,
  rows: full ? i.rows : i.rows.slice(0, 5),
});

export async function importList(ctx: TenantContext) {
  const [rows, mailboxes] = await Promise.all([
    withTenant(db(), ctx.tenantId, (tx) =>
      tx
        .select()
        .from(contactImports)
        .where(eq(contactImports.tenantId, ctx.tenantId))
        .orderBy(desc(contactImports.createdAt))
        .limit(30),
    ),
    reachable(ctx, "mail", "list_messages").catch(() => []),
  ]);
  // Members see their own requests; admins see them all (they decide).
  const mine = rows.filter((r) => isAdmin(ctx) || r.requestedBy === ctx.userId);
  return {
    imports: mine.map((r) => importView(r, r.status === "pending")),
    mailboxes: mailboxes.map((m) => ({ id: m.id, name: m.name })),
    canApprove: isAdmin(ctx),
  };
}

async function saveImport(ctx: TenantContext, source: "csv" | "mailbox", label: string, rows: ImportRow[]) {
  if (!rows.length) throw new HttpError(400, "There is nobody to import", "empty");
  return withTenant(db(), ctx.tenantId, async (tx) => {
    const [row] = await tx
      .insert(contactImports)
      .values({
        id: crypto.randomUUID(),
        tenantId: ctx.tenantId,
        source,
        sourceLabel: label.replace(/\s+/g, " ").trim().slice(0, 200) || source,
        rows,
        rowCount: rows.length,
        requestedBy: ctx.userId,
        requestedByLabel: ctx.email,
      })
      .returning();
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: "contact.import_request",
      targetType: "contact_import",
      targetId: row!.id,
      detail: { contactSource: source, rows: rows.length },
    });
    return row!;
  });
}

/** Read a CSV file into a waiting import. Answers the preview and the lines that were left out. */
export async function importCsv(ctx: TenantContext, raw: { filename?: unknown; text?: unknown }) {
  const parsed = await guarded(async () => csvToContacts(String(raw?.text ?? "")));
  const row = await saveImport(ctx, "csv", String(raw?.filename ?? "CSV file"), parsed.rows);
  return { import: importView(row, true), skipped: parsed.skipped.slice(0, 50), columns: parsed.columns };
}

/** Read who wrote to a connected mailbox (the newest 50 messages) into a waiting import. Colleagues are left out. */
export async function importMailbox(ctx: TenantContext, connectorId: string) {
  const box = (await reachable(ctx, "mail", "list_messages")).find((b) => b.id === connectorId);
  if (!box) throw new HttpError(404, "No such mailbox, or you may not read it", "no_mailbox");
  const msgs = await callConnector<any[]>(ctx, box.handle, "list_messages", { limit: 50 });
  const people = await withTenant(db(), ctx.tenantId, (tx) =>
    tx
      .select({ email: user.email })
      .from(member)
      .innerJoin(user, eq(user.id, member.userId))
      .where(eq(member.organizationId, ctx.tenantId)),
  );
  const rows = sendersToContacts(
    (Array.isArray(msgs) ? msgs : []).map((m) => m?.from),
    { emails: people.map((p) => p.email) },
  );
  const row = await saveImport(ctx, "mailbox", box.name, rows);
  return { import: importView(row, true), skipped: [], columns: [] };
}

/**
 * An admin approves (optionally leaving some addresses out with `skip`) or rejects a waiting import. Approved rows
 * are added or merged by address; the waiting rows are then dropped from the import either way.
 */
export async function decideImport(ctx: TenantContext, id: string, raw: { decision?: unknown; skip?: unknown }) {
  if (!isAdmin(ctx)) throw new HttpError(403, "Only workspace admins approve an import", "forbidden");
  if (raw?.decision !== "approve" && raw?.decision !== "reject")
    throw new HttpError(400, "Say approve or reject", "invalid");
  const skip = new Set(Array.isArray(raw.skip) ? raw.skip.map((s) => String(s).toLowerCase()) : []);
  return withTenant(db(), ctx.tenantId, async (tx) => {
    // Lock the row, so two admins pressing at once cannot add the rows twice.
    const [imp] = await tx
      .select()
      .from(contactImports)
      .where(and(eq(contactImports.tenantId, ctx.tenantId), eq(contactImports.id, id)))
      .for("update");
    if (!imp) throw notFound();
    if (imp.status !== "pending") throw new HttpError(409, "That import was already decided", "decided");
    let counts = { added: 0, merged: 0, same: 0 };
    if (raw.decision === "approve") {
      counts = await applyImportRows(
        tx,
        ctx.tenantId,
        actor(ctx),
        imp.rows.filter((r) => !(r.email ? skip.has(r.email) : skip.has(r.name.toLowerCase()))),
        imp.source,
      );
    }
    // The waiting rows are dropped once decided: an import that was turned down keeps nobody's details.
    await tx
      .update(contactImports)
      .set({
        status: raw.decision === "approve" ? "approved" : "rejected",
        decidedBy: ctx.userId,
        decidedAt: new Date(),
        rows: [],
        added: counts.added,
        merged: counts.merged,
      })
      .where(and(eq(contactImports.tenantId, ctx.tenantId), eq(contactImports.id, id)));
    await logActivity(tx, {
      tenantId: ctx.tenantId,
      actorId: ctx.userId,
      actorEmail: ctx.email,
      action: raw.decision === "approve" ? "contact.import" : "contact.import_reject",
      targetType: "contact_import",
      targetId: id,
      detail: { contactSource: imp.source, added: counts.added, merged: counts.merged },
    });
    return { status: raw.decision === "approve" ? "approved" : "rejected", ...counts };
  });
}
