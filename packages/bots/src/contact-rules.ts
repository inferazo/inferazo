/**
 * The contacts list's rules that need no database: what a contact's fields may be, reading a CSV file, reading a
 * mailbox's senders, and how two rows for one address become one. Pure (no database, no Node built-ins): the Contacts
 * page's client components import it as @inferazo/bots/contacts; packages/bots/src/contacts.ts builds on it.
 */
import { cleanEmail } from "./task-rules";

export const CONTACT_KINDS = ["person", "company"] as const;
export type ContactKind = (typeof CONTACT_KINDS)[number];

export const MAX_CONTACT_NAME = 200;
export const MAX_CONTACT_NOTES = 10_000;
export const MAX_CONTACT_TAGS = 20;
export const MAX_TAG = 40;
/** One import: at most this many rows, from a file of at most this many characters. */
export const MAX_IMPORT_ROWS = 2000;
export const MAX_CSV_CHARS = 1_000_000;

/** A sentence a person (or a bot) can read; the web app answers it as a 400. */
export class ContactInputError extends Error {}

export interface ContactFields {
  kind?: ContactKind;
  name?: string;
  email?: string | null;
  phone?: string | null;
  company?: string | null;
  tags?: string[];
  notes?: string;
}

const line = (v: unknown, max: number) =>
  String(v ?? "")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);

/** Tags: trimmed, lower case, no duplicates, at most 20 of 40 characters. Accepts a list or "a, b; c". */
export function cleanTags(v: unknown): string[] {
  const raw = Array.isArray(v) ? v : String(v ?? "").split(/[,;]/);
  const out: string[] = [];
  for (const t of raw) {
    const x = line(t, MAX_TAG).toLowerCase();
    if (x && !out.includes(x)) out.push(x);
  }
  return out.slice(0, MAX_CONTACT_TAGS);
}

/** Digits with an optional leading +, spaces, dots, dashes, brackets and an extension; null if it is not a number. */
export function cleanPhone(v: unknown): string | null {
  const s = line(v, 40);
  return /^\+?[\d\s().-]{5,}(\s*(x|ext\.?)\s*\d{1,6})?$/i.test(s) && (s.match(/\d/g)?.length ?? 0) >= 5 ? s : null;
}

/** A contact's fields from a request or a tool call, checked. Only keys that are present are returned. */
export function cleanContactFields(raw: Record<string, unknown>): ContactFields {
  const out: ContactFields = {};
  if (raw.kind !== undefined) {
    if (!(CONTACT_KINDS as readonly string[]).includes(raw.kind as string))
      throw new ContactInputError("A contact is a person or a company");
    out.kind = raw.kind as ContactKind;
  }
  if (raw.name !== undefined) {
    const n = line(raw.name, MAX_CONTACT_NAME + 1);
    if (!n) throw new ContactInputError("Give the contact a name");
    if (n.length > MAX_CONTACT_NAME) throw new ContactInputError(`Keep the name under ${MAX_CONTACT_NAME} characters`);
    out.name = n;
  }
  if (raw.email !== undefined) {
    if (raw.email === null || raw.email === "") out.email = null;
    else {
      const e = cleanEmail(raw.email);
      if (!e) throw new ContactInputError("That is not an email address");
      out.email = e;
    }
  }
  if (raw.phone !== undefined) {
    if (raw.phone === null || raw.phone === "") out.phone = null;
    else {
      const p = cleanPhone(raw.phone);
      if (!p) throw new ContactInputError("That is not a phone number");
      out.phone = p;
    }
  }
  if (raw.company !== undefined) out.company = line(raw.company, MAX_CONTACT_NAME) || null;
  if (raw.tags !== undefined) out.tags = cleanTags(raw.tags);
  if (raw.notes !== undefined) {
    const n = String(raw.notes ?? "");
    if (n.length > MAX_CONTACT_NOTES)
      throw new ContactInputError(`Keep the notes under ${MAX_CONTACT_NOTES} characters`);
    out.notes = n;
  }
  return out;
}

/** "ana.reyes@example.com" -> "Ana Reyes": a name for a row that has only an address. */
export function nameFromEmail(email: string): string {
  const local = email.split("@")[0] ?? email;
  const words = local
    .replace(/\+.*$/, "")
    .split(/[._-]+/)
    .filter(Boolean);
  return words.map((w) => w.charAt(0).toUpperCase() + w.slice(1)).join(" ") || email;
}

export interface ImportRow {
  kind?: ContactKind;
  name: string;
  email: string | null;
  phone?: string | null;
  company?: string | null;
  tags?: string[];
  notes?: string;
}

/**
 * What an existing contact becomes when an import (or a bot) brings the same address again: empty fields are filled,
 * tags are added, nothing a person typed is replaced. Returns only the fields that change (empty = nothing to do).
 */
export function mergeContact(
  have: { name: string; email: string | null; phone: string | null; company: string | null; tags: string[] },
  row: ImportRow,
): ContactFields {
  const set: ContactFields = {};
  // A name that was only guessed from the address gives way to a real one.
  if (row.name && have.email && have.name === nameFromEmail(have.email) && row.name !== have.name) set.name = row.name;
  if (!have.phone && row.phone) set.phone = row.phone;
  if (!have.company && row.company) set.company = row.company;
  const tags = cleanTags([...have.tags, ...(row.tags ?? [])]);
  if (tags.length !== have.tags.length) set.tags = tags;
  return set;
}

/** RFC 4180 CSV: quoted fields, doubled quotes, commas and line breaks inside quotes; a semicolon file is read too. */
export function parseCsv(text: string): string[][] {
  const src = text.replace(/^﻿/, "");
  const firstLine = src.split(/\r?\n/, 1)[0] ?? "";
  const sep = (firstLine.match(/;/g)?.length ?? 0) > (firstLine.match(/,/g)?.length ?? 0) ? ";" : ",";
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < src.length; i++) {
    const c = src[i]!;
    if (quoted) {
      if (c === '"') {
        if (src[i + 1] === '"') {
          cell += '"';
          i++;
        } else quoted = false;
      } else cell += c;
    } else if (c === '"' && cell === "") quoted = true;
    else if (c === sep) {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && src[i + 1] === "\n") i++;
      row.push(cell);
      cell = "";
      if (row.some((x) => x.trim() !== "")) rows.push(row);
      row = [];
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x.trim() !== "")) rows.push(row);
  return rows;
}

/** Column headings we understand, as people and other programs write them (Google, Outlook, plain lists). */
const HEADINGS: Record<string, RegExp> = {
  name: /^(full ?name|name|display ?name|contact( name)?)$/,
  first: /^(first ?name|given ?name|forename)$/,
  last: /^(last ?name|family ?name|surname)$/,
  email: /^(e-?mail( ?address)?( ?1)?( - value)?|e-?mail 1 - value|primary e-?mail)$/,
  phone: /^(phone( ?number)?( ?1)?( - value)?|mobile( phone)?|telephone|tel|phone 1 - value|business phone)$/,
  company: /^(company( name)?|organi[sz]ation( name)?( 1 - name)?|organization 1 - name|employer|account)$/,
  tags: /^(tags?|labels?|groups?|group membership|categories)$/,
  notes: /^(notes?|comments?|description)$/,
  kind: /^(kind|type)$/,
};

export interface CsvImport {
  rows: ImportRow[];
  /** Lines left out, with why, for the preview ("Line 7: not an email address"). */
  skipped: string[];
  /** The columns that were understood, in the file's words. */
  columns: string[];
}

/**
 * Contacts from a CSV file with a heading line. Needs a name or an email column. Rows with a bad address are left
 * out and said; two rows with one address become one (the first, with the second's extra fields).
 */
export function csvToContacts(text: string): CsvImport {
  if (text.length > MAX_CSV_CHARS) throw new ContactInputError("That file is too big (1 MB of text at most)");
  const table = parseCsv(text);
  if (table.length < 2) throw new ContactInputError("The file needs a heading line and at least one contact");
  const head = table[0]!.map((h) => h.trim().toLowerCase());
  const col: Record<string, number> = {};
  for (const [key, re] of Object.entries(HEADINGS)) {
    const i = head.findIndex((h) => re.test(h));
    if (i >= 0) col[key] = i;
  }
  if (col.email === undefined && col.name === undefined && col.first === undefined)
    throw new ContactInputError('The file needs a column called "Name" or "Email"');
  const get = (r: string[], k: string) => (col[k] === undefined ? "" : (r[col[k]!] ?? "").trim());
  const rows: ImportRow[] = [];
  const skipped: string[] = [];
  const byEmail = new Map<string, ImportRow>();
  for (const [i, r] of table.slice(1).entries()) {
    const n = i + 2;
    if (rows.length >= MAX_IMPORT_ROWS) {
      skipped.push(`Line ${n} onwards: an import takes ${MAX_IMPORT_ROWS} contacts at most`);
      break;
    }
    const rawEmail = get(r, "email");
    const email = rawEmail ? cleanEmail(rawEmail) : null;
    if (rawEmail && !email) {
      skipped.push(`Line ${n}: "${rawEmail.slice(0, 60)}" is not an email address`);
      continue;
    }
    const company = line(get(r, "company"), MAX_CONTACT_NAME) || null;
    const name =
      line(get(r, "name") || [get(r, "first"), get(r, "last")].filter(Boolean).join(" "), MAX_CONTACT_NAME) ||
      (email ? nameFromEmail(email) : (company ?? ""));
    if (!name) {
      skipped.push(`Line ${n}: no name and no email address`);
      continue;
    }
    const kind = /^(company|organi[sz]ation|business)$/i.test(get(r, "kind")) ? "company" : "person";
    const row: ImportRow = {
      kind,
      name,
      email,
      phone: cleanPhone(get(r, "phone")),
      company,
      tags: cleanTags(get(r, "tags").replace(/ ::: /g, ",")),
      notes: get(r, "notes").slice(0, MAX_CONTACT_NOTES),
    };
    const first = email ? byEmail.get(email) : undefined;
    if (first) {
      Object.assign(
        first,
        mergeContact(
          { ...first, phone: first.phone ?? null, company: first.company ?? null, tags: first.tags ?? [] },
          row,
        ),
      );
      skipped.push(`Line ${n}: ${email} is in the file twice; kept once`);
      continue;
    }
    if (email) byEmail.set(email, row);
    rows.push(row);
  }
  return { rows, skipped, columns: Object.keys(col).map((k) => table[0]![col[k]!]!.trim()) };
}

/** `"Reyes, Ana" <Ana@Example.com>` -> { name: "Reyes, Ana", email: "ana@example.com" }; null with no address. */
export function parseSender(from: unknown): { name: string; email: string } | null {
  const s = String(from ?? "").trim();
  const angle = /^(.*)<([^<>]+)>\s*$/.exec(s);
  const email = cleanEmail(angle ? angle[2] : s);
  if (!email) return null;
  const name = angle ? line(angle[1]!.replace(/^["']|["']$/g, "").replace(/["']\s*$/, ""), MAX_CONTACT_NAME) : "";
  return { name: name && cleanEmail(name) === null ? name : nameFromEmail(email), email };
}

/** Addresses no person reads: no-reply senders, mailer daemons, notification robots. Left out of a mailbox import. */
export function isRobotSender(email: string): boolean {
  const local = email.split("@")[0] ?? "";
  return /^(no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer[-_.]?daemon|postmaster|bounces?|notifications?|alerts?|newsletter|news|updates?|noreply.*)$/i.test(
    local,
  );
}

/**
 * The people who wrote to a mailbox, one row per address, most frequent first. `own` are the workspace's own
 * addresses and domains (members, the mailbox itself): colleagues are not contacts.
 */
export function sendersToContacts(froms: unknown[], own: { emails?: string[]; domains?: string[] } = {}): ImportRow[] {
  const seen = new Map<string, { row: ImportRow; n: number }>();
  const ownEmails = new Set((own.emails ?? []).map((e) => e.toLowerCase()));
  const ownDomains = new Set((own.domains ?? []).map((d) => d.toLowerCase()));
  for (const f of froms) {
    const s = parseSender(f);
    if (!s || isRobotSender(s.email) || ownEmails.has(s.email) || ownDomains.has(s.email.split("@")[1] ?? "")) continue;
    const have = seen.get(s.email);
    if (have) {
      have.n++;
      if (have.row.name === nameFromEmail(s.email) && s.name !== have.row.name) have.row.name = s.name;
    } else seen.set(s.email, { row: { kind: "person", name: s.name, email: s.email, tags: [] }, n: 1 });
  }
  return [...seen.values()]
    .sort((a, b) => b.n - a.n)
    .map((x) => x.row)
    .slice(0, MAX_IMPORT_ROWS);
}

/** Does a contact match what was typed? Every word must be in its name, address, company, phone or tags. */
export function contactMatches(
  c: { name: string; email: string | null; company: string | null; phone: string | null; tags: string[] },
  query: string,
): boolean {
  const hay = [c.name, c.email ?? "", c.company ?? "", c.phone ?? "", ...c.tags].join(" ").toLowerCase();
  return query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .every((w) => hay.includes(w));
}
