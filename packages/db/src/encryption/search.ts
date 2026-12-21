import { currentKeyring, isSealed, matchesAllWords, openField, searchQuery, searchVector } from "@inferazo/core";
import { type SQL, sql } from "drizzle-orm";
import type { AnyPgColumn } from "drizzle-orm/pg-core";
import type { Tx } from "../client";

/**
 * Search over sealed message text (docs/security/encryption-at-rest.md "Search"): room_messages.body_idx and
 * messages.content_idx hold a blind index (content-crypto.ts searchVector) the app fills, because the database
 * can't read the text. A database trigger clears the index when the text changes; indexPending() fills rows whose
 * index is missing (new and edited messages) before a search, a few thousand at a time. A partial index on the
 * missing ones keeps that lookup cheap.
 *
 * PERFORMANCE (tests/integration/encryption.test.ts "performance", 18 Dec 2026): 2,000 room messages of ~50 words,
 * Postgres 18 in Docker on an Apple-silicon Mac that was heavily loaded (load average ~190 from other test stacks),
 * median of 15 runs, encrypted vs plain:
 *   load the newest 200 messages   116 ms vs 55 ms  (decrypting 200 values; ~0.3 ms each under that load)
 *   search "invoi overdue", 80 hits  66 ms vs 51 ms (blind index + decrypt + re-check)
 *   building the index               22.5 ms vs 10.4 ms per message (one-off, when written or migrated)
 *   stored size per message          body 400 vs 260 bytes, index 2,141 vs 1,143 bytes
 * Absolute times are inflated by the load; the ratios are the point: about 2x on a page load, ~1.3x on search.
 * Decision: acceptable (a chat page is well under the model's answer time); no per-row caching of plain text.
 */

const PENDING_BATCH = 500;
const PENDING_MAX = 5_000;

/** Fill the blind index of this workspace's messages that don't have one yet (inside withTenant). */
export async function indexPending(tx: Tx, tenantId: string): Promise<number> {
  const kr = currentKeyring();
  let n = 0;
  for (const t of [
    { table: "room_messages", col: "body", idx: "body_idx", extra: sql`and state is null` },
    { table: "messages", col: "content", idx: "content_idx", extra: sql`` },
  ]) {
    while (n < PENDING_MAX) {
      const rows = await tx.execute<{ id: string; v: string }>(
        sql`select id, ${sql.identifier(t.col)} as v from ${sql.identifier(t.table)}
            where tenant_id = ${tenantId} and ${sql.identifier(t.idx)} is null and ${sql.identifier(t.col)} <> '' ${t.extra}
            limit ${PENDING_BATCH}`,
      );
      if (!rows.rows.length) break;
      for (const r of rows.rows) {
        // Raw SQL bypasses the sealed column type: open here with the same additional data ("<table>.<column>").
        if (isSealed(r.v) && !kr) throw new Error("A sealed message was read without the workspace's keys");
        const plain = openField(kr, `${t.table}.${t.col}`, r.v);
        await tx.execute(
          sql`update ${sql.identifier(t.table)} set ${sql.identifier(t.idx)} = ${searchVector(kr, plain)}::tsvector
              where tenant_id = ${tenantId} and id = ${r.id} and ${sql.identifier(t.col)} = ${r.v}`,
        );
      }
      n += rows.rows.length;
      if (rows.rows.length < PENDING_BATCH) break;
    }
  }
  return n;
}

/** A WHERE clause: the indexed text has every word of q as a word prefix. false when q has no usable word. */
export function textMatches(idx: AnyPgColumn, q: string): SQL {
  return textMatchesAny(idx, [q]);
}

/** A WHERE clause: any of the queries matches (each: every one of its words). */
export function textMatchesAny(idx: AnyPgColumn, qs: string[]): SQL {
  const parts = qs.map((q) => searchQuery(currentKeyring(), q)).filter((x): x is string => !!x);
  return parts.length ? sql`${idx} @@ ${parts.map((p) => `(${p})`).join(" | ")}::tsquery` : sql`false`;
}

export { matchesAllWords };
