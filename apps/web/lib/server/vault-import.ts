import { strFromU8, unzipSync } from "fflate";

/**
 * Vault import (Settings → Vault → Import): CSV, Bitwarden (unencrypted .json or .csv) and 1Password (.1pux or .csv)
 * exports, read here on the workspace's own server: nothing in the file is sent anywhere (no model, no service).
 *
 * Pure: the route parses the upload, shows the person a preview without any value, and saves only the rows they tick.
 * What becomes what:
 *   - a login with a site            → a saved login for the chosen bot (computer-logins.ts; the site must be allowed)
 *   - an API credential / "api key"  → api_key
 *   - a secure note, a password item → secret
 *   - an identity                    → contact
 *   - payment cards are never imported (bots don't pay); other kinds are listed as skipped with the reason.
 */
export type ImportKind = "login" | "api_key" | "secret" | "contact";
export type ImportSource = "csv" | "bitwarden" | "1password";

export interface ImportRow {
  kind: ImportKind;
  name: string;
  note: string | null;
  /** login: the site (host). */
  site: string | null;
  /** api_key / secret: { value }; contact: one entry per field; login: { username, password, url }. */
  value: Record<string, string>;
}
export interface ImportResult {
  source: ImportSource;
  rows: ImportRow[];
  skipped: { name: string; reason: string }[];
}

export const MAX_IMPORT_BYTES = 5 * 1024 * 1024;
export const MAX_IMPORT_ROWS = 2000;
const CARD = "Payment cards are not imported: add a card by hand under Payments, where each use waits for your OK";

// ---------------------------------------------------------------------------------------------------------------
// CSV (RFC 4180: quotes, doubled quotes, newlines inside quotes)

export function parseCsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let q = false;
  const s = text.replace(/^﻿/, "");
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) {
      if (c === '"') {
        if (s[i + 1] === '"') {
          cell += '"';
          i++;
        } else q = false;
      } else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") {
      row.push(cell);
      cell = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && s[i + 1] === "\n") i++;
      row.push(cell);
      if (row.some((x) => x !== "")) rows.push(row);
      row = [];
      cell = "";
    } else cell += c;
  }
  row.push(cell);
  if (row.some((x) => x !== "")) rows.push(row);
  return rows;
}

function records(text: string): Record<string, string>[] {
  const [head, ...rest] = parseCsv(text);
  if (!head) return [];
  const keys = head.map((h) => h.trim().toLowerCase());
  return rest.map((r) => Object.fromEntries(keys.map((k, i) => [k, (r[i] ?? "").trim()])));
}

export function siteOf(url: string | undefined | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(/^[a-z]+:\/\//i.test(url) ? url : `https://${url}`);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return u.hostname.toLowerCase().replace(/^www\./, "") || null;
  } catch {
    return null;
  }
}

const cap = (v: unknown, n = 4000) => String(v ?? "").slice(0, n);
const nameOf = (v: unknown, fallback: string) =>
  (cap(v, 80).replace(/[{}.]/g, " ").replace(/\s+/g, " ").trim() || fallback).slice(0, 80);

function login(name: string, url: string, username: string, password: string, note: string): ImportRow | string {
  const site = siteOf(url);
  if (!password) return "No password";
  if (!site) return "No website address";
  return {
    kind: "login",
    name,
    note: note || null,
    site,
    value: { username: cap(username, 200), password: cap(password, 500), url: cap(url, 500) },
  };
}

function contact(name: string, f: Record<string, string | undefined | null>, note: string): ImportRow | string {
  const value: Record<string, string> = {};
  for (const [k, v] of Object.entries(f)) if (v?.trim()) value[k] = cap(v.trim(), 500);
  if (!Object.keys(value).length) return "Empty contact";
  return { kind: "contact", name, note: note || null, site: null, value };
}

function secretRow(kind: "api_key" | "secret", name: string, value: string, note: string): ImportRow | string {
  if (!value.trim()) return "Empty";
  return { kind, name, note: note ? note.slice(0, 300) : null, site: null, value: { value: cap(value) } };
}

const looksApiKey = (name: string) => /\b(api|token|key|secret key|access key)\b/i.test(name);

function push(out: ImportResult, name: string, r: ImportRow | string) {
  if (typeof r === "string") out.skipped.push({ name, reason: r });
  else out.rows.push(r);
}

// ---------------------------------------------------------------------------------------------------------------
// Bitwarden

interface BwItem {
  type?: number;
  name?: string;
  notes?: string | null;
  login?: { username?: string | null; password?: string | null; uris?: { uri?: string | null }[] | null } | null;
  identity?: Record<string, string | null> | null;
  fields?: { name?: string | null; value?: string | null }[] | null;
}

export function fromBitwardenJson(data: unknown): ImportResult {
  const d = data as { encrypted?: boolean; items?: BwItem[] };
  if (d.encrypted) throw new Error("This Bitwarden export is encrypted: export it again as unencrypted .json");
  if (!Array.isArray(d.items)) throw new Error("Not a Bitwarden export (no items)");
  const out: ImportResult = { source: "bitwarden", rows: [], skipped: [] };
  for (const it of d.items.slice(0, MAX_IMPORT_ROWS)) {
    const name = nameOf(it.name, "Untitled");
    const note = cap(it.notes ?? "");
    if (it.type === 1) {
      push(
        out,
        name,
        login(name, it.login?.uris?.[0]?.uri ?? "", it.login?.username ?? "", it.login?.password ?? "", note),
      );
    } else if (it.type === 2) {
      const custom = (it.fields ?? []).find((f) => f.value);
      push(out, name, secretRow(looksApiKey(name) ? "api_key" : "secret", name, note || custom?.value || "", ""));
    } else if (it.type === 3) out.skipped.push({ name, reason: CARD });
    else if (it.type === 4) {
      const i = it.identity ?? {};
      push(
        out,
        name,
        contact(
          name,
          {
            name: [i.firstName, i.middleName, i.lastName].filter(Boolean).join(" "),
            company: i.company,
            email: i.email,
            phone: i.phone,
            address: [i.address1, i.address2, i.address3].filter(Boolean).join(", "),
            city: i.city,
            postcode: i.postalCode,
            country: i.country,
          },
          note,
        ),
      );
    } else out.skipped.push({ name, reason: "Not a kind the vault keeps" });
  }
  return out;
}

function fromBitwardenCsv(recs: Record<string, string>[]): ImportResult {
  const out: ImportResult = { source: "bitwarden", rows: [], skipped: [] };
  for (const r of recs) {
    const name = nameOf(r.name, "Untitled");
    if (r.type === "login")
      push(out, name, login(name, r.login_uri ?? "", r.login_username ?? "", r.login_password ?? "", r.notes ?? ""));
    else if (r.type === "note")
      push(out, name, secretRow(looksApiKey(name) ? "api_key" : "secret", name, r.notes ?? "", ""));
    else if (r.type === "card") out.skipped.push({ name, reason: CARD });
    else out.skipped.push({ name, reason: "Not a kind the vault keeps" });
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// 1Password

interface OpField {
  title?: string;
  id?: string;
  value?: Record<string, unknown>;
}
interface OpItem {
  categoryUuid?: string;
  state?: string;
  overview?: { title?: string; url?: string };
  details?: {
    loginFields?: { designation?: string; value?: string }[];
    notesPlain?: string;
    password?: string;
    sections?: { fields?: OpField[] }[];
  };
}

const opValue = (f: OpField): string => {
  const v = f.value ?? {};
  for (const k of ["concealed", "string", "email", "phone", "url", "credential"]) {
    const x = v[k];
    if (typeof x === "string") return x;
  }
  const a = v.address as Record<string, string> | undefined;
  if (a) return [a.street, a.city, a.zip, a.country].filter(Boolean).join(", ");
  return "";
};

export function from1pux(bytes: Uint8Array): ImportResult {
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, { filter: (f) => f.name === "export.data" });
  } catch {
    throw new Error("Not a 1Password .1pux export");
  }
  const raw = files["export.data"];
  if (!raw) throw new Error("Not a 1Password .1pux export (no export.data)");
  const data = JSON.parse(strFromU8(raw)) as { accounts?: { vaults?: { items?: OpItem[] }[] }[] };
  const items = (data.accounts ?? []).flatMap((a) => (a.vaults ?? []).flatMap((v) => v.items ?? []));
  const out: ImportResult = { source: "1password", rows: [], skipped: [] };
  for (const it of items.slice(0, MAX_IMPORT_ROWS)) {
    if (it.state === "archived") continue;
    const name = nameOf(it.overview?.title, "Untitled");
    const d = it.details ?? {};
    const note = cap(d.notesPlain ?? "");
    const fields = (d.sections ?? []).flatMap((s) => s.fields ?? []);
    const field = (...ids: string[]) =>
      opValue(
        fields.find((f) => ids.includes((f.id ?? "").toLowerCase()) || ids.includes((f.title ?? "").toLowerCase())) ??
          {},
      );
    switch (it.categoryUuid) {
      case "001": {
        const u = d.loginFields?.find((f) => f.designation === "username")?.value ?? "";
        const p = d.loginFields?.find((f) => f.designation === "password")?.value ?? "";
        push(out, name, login(name, it.overview?.url ?? "", u, p, note));
        break;
      }
      case "002":
        out.skipped.push({ name, reason: CARD });
        break;
      case "003":
        push(out, name, secretRow(looksApiKey(name) ? "api_key" : "secret", name, note, ""));
        break;
      case "005":
        push(out, name, secretRow("secret", name, d.password ?? field("password"), note));
        break;
      case "004":
        push(
          out,
          name,
          contact(
            name,
            {
              name: [field("firstname", "first name"), field("lastname", "last name")].filter(Boolean).join(" "),
              company: field("company"),
              email: field("email"),
              phone: field("defphone", "phone"),
              address: field("address"),
            },
            note,
          ),
        );
        break;
      case "112":
        push(out, name, secretRow("api_key", name, field("credential", "key", "token"), note));
        break;
      default:
        out.skipped.push({ name, reason: "Not a kind the vault keeps" });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------
// CSV: Bitwarden, 1Password, or the plain template (name, kind, value, note / name, url, username, password)

function fromCsv(text: string): ImportResult {
  const recs = records(text).slice(0, MAX_IMPORT_ROWS);
  const keys = new Set(Object.keys(recs[0] ?? {}));
  if (keys.has("login_uri") && keys.has("type")) return fromBitwardenCsv(recs);
  const is1p = keys.has("title") && (keys.has("password") || keys.has("username"));
  const out: ImportResult = { source: is1p ? "1password" : "csv", rows: [], skipped: [] };
  for (const r of recs) {
    const name = nameOf(r.name ?? r.title, "Untitled");
    const kind = (r.kind ?? r.type ?? "").toLowerCase().replace(/[\s-]/g, "_");
    const note = r.note ?? r.notes ?? r.notesplain ?? "";
    if (/card/.test(kind) || r["card number"] || r.cardnumber || r.number) {
      out.skipped.push({ name, reason: CARD });
    } else if (kind === "contact") {
      push(
        out,
        name,
        contact(
          name,
          {
            name: r.full_name ?? r.fullname,
            company: r.company,
            email: r.email,
            phone: r.phone,
            address: r.address,
            city: r.city,
            postcode: r.postcode ?? r.zip,
            country: r.country,
          },
          note,
        ),
      );
    } else if (kind === "api_key" || kind === "secret") {
      push(out, name, secretRow(kind, name, r.value ?? r.password ?? "", note));
    } else if (r.password !== undefined || r.login_password !== undefined) {
      push(
        out,
        name,
        login(
          name,
          r.url ?? r.website ?? r.login_uri ?? "",
          r.username ?? r.login_username ?? "",
          r.password ?? r.login_password ?? "",
          note,
        ),
      );
    } else if (r.value !== undefined) {
      push(out, name, secretRow(looksApiKey(name) ? "api_key" : "secret", name, r.value, note));
    } else out.skipped.push({ name, reason: "No value, password or contact details" });
  }
  return out;
}

/** Reads an uploaded export by its name and bytes. Throws an Error with a sentence to show. */
export function parseVaultExport(filename: string, bytes: Uint8Array): ImportResult {
  if (bytes.byteLength > MAX_IMPORT_BYTES) throw new Error("The file is larger than 5 MB");
  const lower = filename.toLowerCase();
  if (lower.endsWith(".1pux") || (bytes[0] === 0x50 && bytes[1] === 0x4b)) return from1pux(bytes);
  const text = new TextDecoder("utf-8").decode(bytes);
  if (lower.endsWith(".json") || /^\s*\{/.test(text)) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("The .json file could not be read");
    }
    return fromBitwardenJson(data);
  }
  return fromCsv(text);
}
