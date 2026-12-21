/**
 * The contacts list (CRM-light): storage and bots' contacts.* tools. Rules shared with the page: contact-rules.ts.
 *
 * - One contact per email address in a workspace. Adding an address that is already there is refused for a person
 *   ("already a contact") and merged for an import or a bot (empty fields filled, tags added, nothing replaced).
 * - Bots: contacts.find is "read". contacts.update has the "submit" effect, so it waits for a person unless the
 *   workspace's approval rules say otherwise (Settings → Approvals); the approval says which contact and what would
 *   change. The tenant, the bot and the run come from the run, never from the model's arguments. The `contacts`
 *   scope is off for new bots: an admin switches it on in the bot's "Can reach" list.
 * - No outbound marketing: nothing here sends anything, and there are no lists, campaigns or consent states.
 * - Every change is in the activity log (contact.create, contact.update, contact.delete, contact.import) with the
 *   contact's id and which fields changed, never the values (names, addresses and phone numbers stay out of the log).
 */
import { bots, type ContactImportRow, contacts, type Db, logActivity, type Tx, withTenant } from "@inferazo/db";
import { and, asc, eq, inArray } from "drizzle-orm";
import {
  type ContactFields,
  ContactInputError,
  cleanContactFields,
  cleanTags,
  contactMatches,
  type ImportRow,
  MAX_CONTACT_NOTES,
  mergeContact,
  nameFromEmail,
} from "./contact-rules";
import type { GatewayCallContext, GatewayResult, McpGateway } from "./gateway";
import { cleanEmail } from "./task-rules";
import type { TaskActor } from "./tasks";
import type { ToolDef } from "./types";

export * from "./contact-rules";

export type Contact = typeof contacts.$inferSelect;
/** How many contacts a list or a search returns at most. */
export const MAX_CONTACTS_LISTED = 1000;

const actorId = (a: TaskActor) => (a.kind === "bot" ? `bot:${a.id}` : a.id);

async function logContact(tx: Tx, tenantId: string, a: TaskActor, action: string, id: string, detail: object = {}) {
  await logActivity(tx, {
    tenantId,
    actorId: a.kind === "person" ? a.id : null,
    actorEmail: a.kind === "person" ? a.label : `bot:${a.id}`,
    action,
    targetType: "contact",
    targetId: id,
    detail: { ...(a.kind === "bot" ? { by: "bot", runId: a.runId ?? null } : {}), ...detail },
  });
}

export async function contactByEmail(tx: Tx, tenantId: string, email: string): Promise<Contact | undefined> {
  const [c] = await tx
    .select()
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.email, email)));
  return c;
}

/** Contacts by name, newest names first in the alphabet; `q` keeps those where every word matches a field. */
export async function listContacts(tx: Tx, tenantId: string, f: { q?: string; tag?: string } = {}): Promise<Contact[]> {
  const all = await tx
    .select()
    .from(contacts)
    .where(eq(contacts.tenantId, tenantId))
    .orderBy(asc(contacts.name))
    .limit(5000);
  const tag = f.tag?.trim().toLowerCase();
  return all
    .filter((c) => (!tag || c.tags.includes(tag)) && (!f.q?.trim() || contactMatches(c, f.q)))
    .slice(0, MAX_CONTACTS_LISTED);
}

/** A new contact typed by a person (or made by a bot). An address already in the list is refused. */
export async function createContact(
  tx: Tx,
  tenantId: string,
  a: TaskActor,
  fields: ContactFields,
  source = "manual",
): Promise<Contact> {
  const name = fields.name ?? (fields.email ? nameFromEmail(fields.email) : "");
  if (!name) throw new ContactInputError("Give the contact a name or an email address");
  if (fields.email) {
    const have = await contactByEmail(tx, tenantId, fields.email);
    if (have) throw new ContactInputError(`${have.name} already has that address`);
  }
  const [row] = await tx
    .insert(contacts)
    .values({
      id: crypto.randomUUID(),
      tenantId,
      kind: fields.kind ?? "person",
      name,
      email: fields.email ?? null,
      phone: fields.phone ?? null,
      company: fields.company ?? null,
      tags: fields.tags ?? [],
      notes: fields.notes ?? "",
      source,
      createdBy: actorId(a),
      createdByLabel: a.label,
    })
    .returning();
  await logContact(tx, tenantId, a, "contact.create", row!.id, { contactSource: source, kind: row!.kind });
  return row!;
}

/** Change a contact. null = no such contact here. Moving it onto another contact's address is refused. */
export async function updateContact(
  tx: Tx,
  tenantId: string,
  a: TaskActor,
  id: string,
  fields: ContactFields,
): Promise<Contact | null> {
  const [before] = await tx
    .select()
    .from(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));
  if (!before) return null;
  if (fields.email && fields.email !== before.email) {
    const have = await contactByEmail(tx, tenantId, fields.email);
    if (have) throw new ContactInputError(`${have.name} already has that address`);
  }
  const changed = Object.keys(fields).filter(
    (k) =>
      JSON.stringify((before as Record<string, unknown>)[k]) !== JSON.stringify((fields as Record<string, unknown>)[k]),
  );
  if (!changed.length) return before;
  const [row] = await tx
    .update(contacts)
    .set({ ...fields, updatedAt: new Date() })
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)))
    .returning();
  await logContact(tx, tenantId, a, "contact.update", id, { changed });
  return row!;
}

export async function deleteContact(tx: Tx, tenantId: string, a: TaskActor, id: string): Promise<boolean> {
  const [row] = await tx
    .delete(contacts)
    .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)))
    .returning({ id: contacts.id });
  if (!row) return false;
  await logContact(tx, tenantId, a, "contact.delete", id);
  return true;
}

/**
 * Put an approved import's rows into the list: a new address becomes a contact, a known one gets its empty fields
 * filled and its tags added, and a row with no address is added unless a contact has exactly that name already.
 */
export async function applyImportRows(
  tx: Tx,
  tenantId: string,
  a: TaskActor,
  rows: (ImportRow | ContactImportRow)[],
  source: string,
): Promise<{ added: number; merged: number; same: number }> {
  const emails = rows.map((r) => r.email).filter((e): e is string => !!e);
  const known = new Map<string, Contact>();
  for (let i = 0; i < emails.length; i += 500)
    for (const c of await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), inArray(contacts.email, emails.slice(i, i + 500)))))
      known.set(c.email!, c);
  const names = new Set(
    (await tx.select({ name: contacts.name }).from(contacts).where(eq(contacts.tenantId, tenantId))).map((c) =>
      c.name.toLowerCase(),
    ),
  );
  let added = 0;
  let merged = 0;
  let same = 0;
  for (const r of rows) {
    const have = r.email ? known.get(r.email) : undefined;
    if (have) {
      const set = mergeContact(have, r as ImportRow);
      if (!Object.keys(set).length) {
        same++;
        continue;
      }
      const [row] = await tx
        .update(contacts)
        .set({ ...set, updatedAt: new Date() })
        .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, have.id)))
        .returning();
      known.set(r.email!, row!);
      merged++;
      continue;
    }
    if (!r.email && names.has(r.name.toLowerCase())) {
      same++;
      continue;
    }
    const [row] = await tx
      .insert(contacts)
      .values({
        id: crypto.randomUUID(),
        tenantId,
        kind: r.kind === "company" ? "company" : "person",
        name: r.name,
        email: r.email ?? null,
        phone: r.phone ?? null,
        company: r.company ?? null,
        tags: cleanTags(r.tags ?? []),
        notes: (r.notes ?? "").slice(0, MAX_CONTACT_NOTES),
        source,
        createdBy: actorId(a),
        createdByLabel: a.label,
      })
      .returning();
    if (row!.email) known.set(row!.email, row!);
    names.add(row!.name.toLowerCase());
    added++;
  }
  return { added, merged, same };
}

// ---------------------------------------------------------------------------------------------------------------
// Bots' tools
// ---------------------------------------------------------------------------------------------------------------

export const CONTACTS_CONNECTOR = "contacts";
export const CONTACTS_LABEL = "Contacts (changes wait for a person)";

export const CONTACTS_TOOLS: ToolDef[] = [
  {
    name: `${CONTACTS_CONNECTOR}.find`,
    connector: CONTACTS_CONNECTOR,
    effect: "read",
    description:
      "Look up people and companies in the workspace's contacts by words in the name, email address, company, " +
      "phone or tags. Returns id, name, email, phone, company, tags and the start of the notes.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "A name, an address, a company or a tag" },
        limit: { type: "integer", minimum: 1, maximum: 25, description: "How many (default 10)" },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: `${CONTACTS_CONNECTOR}.update`,
    connector: CONTACTS_CONNECTOR,
    effect: "submit",
    description:
      "Add a contact or change one. Say which with `id` (from contacts.find) or `email`; an address not in the list " +
      "yet becomes a new contact. Set name, phone, company, add tags, or add a dated line to the notes (`note`). " +
      "A person approves the change before it is saved; tell the person it waits in Approvals.",
    inputSchema: {
      type: "object",
      properties: {
        id: { type: "string" },
        email: { type: "string" },
        name: { type: "string" },
        phone: { type: "string" },
        company: { type: "string" },
        kind: { type: "string", enum: ["person", "company"] },
        add_tags: { type: "array", items: { type: "string" }, maxItems: 10 },
        note: { type: "string", description: "One or two sentences added to the notes with your name and the date" },
      },
      additionalProperties: false,
    },
  },
];

const brief = (c: Contact) => ({
  id: c.id,
  kind: c.kind,
  name: c.name,
  email: c.email,
  phone: c.phone,
  company: c.company,
  tags: c.tags,
  notes: c.notes.length > 300 ? `${c.notes.slice(0, 300)}…` : c.notes,
});

async function toolFind(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const q = String(args.query ?? "").trim();
  if (!q) return { content: "Say who to look for.", isError: true };
  const n = Math.min(Math.max(Number(args.limit) || 10, 1), 25);
  const list = (await listContacts(tx, ctx.tenantId, { q })).slice(0, n);
  return { content: list.length ? JSON.stringify(list.map(brief)) : "No contact matches." };
}

/** What a contacts.update call would do, checked: the contact it means (if any) and the fields it sets. */
export async function contactChange(tx: Tx, tenantId: string, args: Record<string, unknown>) {
  const id = String(args.id ?? "").trim();
  const email = args.email ? cleanEmail(args.email) : null;
  if (args.email && !email) throw new ContactInputError("That is not an email address");
  if (!id && !email) throw new ContactInputError("Say which contact: its id or its email address");
  let target: Contact | undefined;
  if (id) {
    [target] = await tx
      .select()
      .from(contacts)
      .where(and(eq(contacts.tenantId, tenantId), eq(contacts.id, id)));
    if (!target) throw new ContactInputError("No contact has that id.");
  } else target = await contactByEmail(tx, tenantId, email!);
  const fields = cleanContactFields({
    ...(args.name !== undefined ? { name: args.name } : {}),
    ...(args.phone !== undefined ? { phone: args.phone } : {}),
    ...(args.company !== undefined ? { company: args.company } : {}),
    ...(args.kind !== undefined ? { kind: args.kind } : {}),
    ...(id && email ? { email } : {}),
  });
  const addTags = cleanTags(args.add_tags ?? []);
  const note = String(args.note ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 1000);
  if (target && !Object.keys(fields).length && !addTags.length && !note)
    throw new ContactInputError("Say what to change");
  return { target, email, fields, addTags, note };
}

/** The approval card's sentence: who, and which fields. Values a person should check are shown; notes are cut. */
export function describeContactChange(c: Awaited<ReturnType<typeof contactChange>>): string {
  const parts = [
    c.fields.name ? `name "${c.fields.name}"` : "",
    c.fields.email ? `address ${c.fields.email}` : "",
    c.fields.phone ? `phone ${c.fields.phone}` : "",
    c.fields.company ? `company "${c.fields.company}"` : "",
    c.fields.kind ? `kind ${c.fields.kind}` : "",
    c.addTags.length ? `tags ${c.addTags.join(", ")}` : "",
    c.note ? `note: ${c.note.slice(0, 200)}` : "",
  ].filter(Boolean);
  return c.target
    ? `Change the contact ${c.target.name}${c.target.email ? ` (${c.target.email})` : ""}: ${parts.join("; ")}.`
    : `Add a contact for ${c.email}${parts.length ? `: ${parts.join("; ")}` : ""}.`;
}

async function toolUpdate(tx: Tx, ctx: GatewayCallContext, args: Record<string, unknown>): Promise<GatewayResult> {
  const [b] = await tx
    .select({ name: bots.name })
    .from(bots)
    .where(and(eq(bots.tenantId, ctx.tenantId), eq(bots.id, ctx.botId)));
  if (!b) throw new Error("bot not found");
  const a: TaskActor = { kind: "bot", id: ctx.botId, label: b.name, runId: ctx.runId };
  const c = await contactChange(tx, ctx.tenantId, args);
  const day = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const noted = (notes: string) => {
    if (!c.note) return undefined;
    const out = notes.trim() ? `${notes.trimEnd()}\n\n${day}, ${b.name}: ${c.note}` : `${day}, ${b.name}: ${c.note}`;
    return out.length > MAX_CONTACT_NOTES ? out.slice(out.length - MAX_CONTACT_NOTES) : out;
  };
  if (!c.target) {
    const row = await createContact(
      tx,
      ctx.tenantId,
      a,
      { ...c.fields, email: c.email, tags: c.addTags, notes: noted("") ?? "" },
      "bot",
    );
    return { content: `Added ${row.name} (${row.email}) to the contacts (id ${row.id}).` };
  }
  const notes = noted(c.target.notes);
  const row = await updateContact(tx, ctx.tenantId, a, c.target.id, {
    ...c.fields,
    ...(c.addTags.length ? { tags: cleanTags([...c.target.tags, ...c.addTags]) } : {}),
    ...(notes !== undefined ? { notes } : {}),
  });
  return { content: `Saved the change to ${row!.name}.` };
}

/** Adds the contacts tools in front of another gateway. Calls to "contacts.*" never reach it. */
export class ContactsGateway implements McpGateway {
  constructor(
    private readonly db: Db,
    private readonly inner: McpGateway,
  ) {}

  async listTools(tenantId: string): Promise<ToolDef[]> {
    const rest = (await this.inner.listTools(tenantId)).filter((t) => t.connector !== CONTACTS_CONNECTOR);
    return [...CONTACTS_TOOLS, ...rest];
  }

  async callTool(ctx: GatewayCallContext, name: string, args: Record<string, unknown>): Promise<GatewayResult> {
    if (!name.startsWith(`${CONTACTS_CONNECTOR}.`)) return this.inner.callTool(ctx, name, args);
    try {
      return await withTenant(this.db, ctx.tenantId, (tx) => {
        if (name === `${CONTACTS_CONNECTOR}.find`) return toolFind(tx, ctx, args);
        if (name === `${CONTACTS_CONNECTOR}.update`) return toolUpdate(tx, ctx, args);
        return Promise.resolve({ content: `Unknown tool ${name}`, isError: true });
      });
    } catch (e) {
      if (e instanceof ContactInputError) return { content: e.message, isError: true };
      return { content: `Could not do that: ${(e as Error).message}`, isError: true };
    }
  }

  async describeCall(ctx: GatewayCallContext, name: string, args: Record<string, unknown>) {
    if (name === `${CONTACTS_CONNECTOR}.update`)
      return describeContactChange(
        await withTenant(this.db, ctx.tenantId, (tx) => contactChange(tx, ctx.tenantId, args)),
      );
    return this.inner.describeCall?.(ctx, name, args) ?? null;
  }
}
