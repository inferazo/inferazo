import { currentKeyring, isSealed, openField, sealField } from "@inferazo/core";
import { customType } from "drizzle-orm/pg-core";

/**
 * Sealed columns: text and JSON that are stored encrypted (AES-256-GCM, content-crypto.ts) when the workspace
 * encrypts content, and read back decrypted. Encryption happens as drizzle maps a value to the database and back, with
 * the keyring withTenant() put in place for the transaction, so the code reading and writing these columns does not
 * change. The additional data binds each value to its workspace and its column ("messages.content").
 *
 * What this needs from code using these columns (docs/security/encryption-at-rest.md "For developers"):
 * - Read and write them through drizzle's query builder inside withTenant(). Raw SQL (`sql\`...${col}...\``,
 *   tx.execute) sees the sealed form.
 * - Don't compare, sort, search (ilike, to_tsvector) or cut (left(), length()) them in SQL: the database only has
 *   ciphertext. Equality with the empty string still works (it is never sealed). Search uses the blind index
 *   (room_messages.body_idx, messages.content_idx) and checks the opened text in the app.
 */

/** Every sealed column ("<table>.<column>"), for the encryption job (jobs.ts) and the tests. */
export const SEALED_COLUMNS: { where: string; kind: "text" | "json" }[] = [];
function register(where: string, kind: "text" | "json") {
  if (!/^[a-z_]+\.[a-z_]+$/.test(where)) throw new Error(`Bad sealed column name ${where}`);
  if (!SEALED_COLUMNS.some((c) => c.where === where)) SEALED_COLUMNS.push({ where, kind });
}

export function sealedText(name: string, where: string) {
  register(where, "text");
  return customType<{ data: string; driverData: string }>({
    dataType: () => "text",
    toDriver: (v) => sealField(currentKeyring(), where, v),
    fromDriver: (v) => openField(currentKeyring(), where, v),
  })(name);
}

/** JSON stored as jsonb: the whole value sealed into one JSON string ("e1:...") when encrypting. */
export function sealedJson<T>(name: string, where: string) {
  register(where, "json");
  return customType<{ data: T; driverData: unknown }>({
    dataType: () => "jsonb",
    toDriver: (v) => {
      const json = JSON.stringify(v);
      const kr = currentKeyring();
      if (!kr?.enabled || !kr.active || json === undefined) return json;
      return JSON.stringify(sealField(kr, where, json));
    },
    fromDriver: (v) => {
      if (isSealed(v)) return JSON.parse(openField(currentKeyring(), where, v)) as T;
      // jsonb comes back parsed; a column read as text (rare) comes back as its JSON.
      return v as T;
    },
  })(name);
}

/** A tsvector column the app fills (the blind search index). */
export const tsvector = customType<{ data: string; driverData: string }>({ dataType: () => "tsvector" });

/**
 * A row read with raw SQL (select * ...), its sealed columns opened with the current keyring: for exports, which read
 * every table generically. Rows of tables with no sealed column come back as they are.
 */
export function openRawRow(table: string, row: Record<string, unknown>): Record<string, unknown> {
  const kr = currentKeyring();
  let out: Record<string, unknown> | null = null;
  for (const c of SEALED_COLUMNS) {
    if (!c.where.startsWith(`${table}.`)) continue;
    const col = c.where.slice(table.length + 1);
    const v = row[col];
    if (!isSealed(v)) continue;
    out ??= { ...row };
    const plain = openField(kr, c.where, v);
    out[col] = c.kind === "json" ? JSON.parse(plain) : plain;
  }
  return out ?? row;
}
