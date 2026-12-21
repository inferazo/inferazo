import { type KeyMissError, runWithKeyring } from "@inferazo/core";
import { sql } from "drizzle-orm";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";
import { forgetKeyring, loadKeyring, useDbForKeyrings, useDbForKeyringsIfUnset } from "./encryption/keys";
import * as schema from "./schema";
import { currentSpaceScope, scopeSettings } from "./spaces";

export type Db = NodePgDatabase<typeof schema>;
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export function createDb(url: string, max = 10): { db: Db; pool: pg.Pool } {
  const pool = new pg.Pool({ connectionString: url, max });
  const db = drizzle(pool, { schema });
  // File storage outside a transaction (a worker, a script) still finds the workspace's keys.
  useDbForKeyringsIfUnset(db);
  return { db, pool };
}

const g = globalThis as unknown as { __inferazoDb?: { db: Db; pool: pg.Pool } };

/** Process-wide pool (survives Next.js dev hot reloads). Uses the app role, which is subject to RLS. */
export function getDb(url = process.env.DATABASE_URL): Db {
  if (!url) throw new Error("DATABASE_URL is not set");
  if (!g.__inferazoDb) {
    g.__inferazoDb = createDb(url);
    useDbForKeyrings(g.__inferazoDb.db);
  }
  return g.__inferazoDb.db;
}

/**
 * Run fn in a transaction with app.tenant_id set for that transaction only (set_config(..., true)),
 * so RLS limits every statement inside to this tenant, and app.space_ids / app.space_id from the current space scope
 * (spaces.ts), so RLS also limits it to the person's or bot run's space. Always pair it with explicit tenant_id filters.
 *
 * The workspace's keyring (encryption/keys.ts, cached) is in place while fn runs, so sealed columns encrypt and
 * decrypt on their own. A sealed value under a key this process hasn't loaded yet (another process just rotated)
 * rolls the transaction back, reloads the keys and runs fn once more.
 */
export async function withTenant<T>(db: Db, tenantId: string, fn: (tx: Tx) => Promise<T>): Promise<T> {
  if (!tenantId) throw new Error("withTenant needs a tenant id");
  const run = async () => {
    const kr = await loadKeyring(db, tenantId);
    return db.transaction(async (tx) => {
      // The space scope (spaces.ts): which spaces RLS lets this transaction see, and where new rows go.
      const sp = scopeSettings(currentSpaceScope());
      await tx.execute(
        sql`select set_config('app.tenant_id', ${tenantId}, true), set_config('app.space_ids', ${sp.ids}, true), set_config('app.space_id', ${sp.current}, true)`,
      );
      // Awaited inside: fn may return a lazy query builder, which runs (and decrypts) when awaited.
      return runWithKeyring(kr, async () => await fn(tx));
    });
  };
  try {
    return await run();
  } catch (e) {
    // By name: the error class may come from a second copy of @inferazo/core in a bundle.
    if ((e as Error)?.name !== "KeyMissError" || (e as KeyMissError).tenantId !== tenantId) throw e;
    forgetKeyring(tenantId);
    return run();
  }
}
