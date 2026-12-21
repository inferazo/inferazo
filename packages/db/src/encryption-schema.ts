/**
 * Content encryption at rest (docs/security/encryption-at-rest.md).
 *
 * content_keys: a workspace's data keys (DEKs), each stored only wrapped by a key-encryption key (KEK): the server's
 *   master key with the workspace's key-store file ("local"), a Vault/OpenBao Transit key ("vault"), the workspace's
 *   own Vault ("byok"), or a plugin. One key per scope is active (new writes); a rotation leaves the old one
 *   "retiring" until everything was re-encrypted, then "destroyed" (its wrapped copy is erased).
 *   scope: "workspace" today. Spaces can only be archived, not deleted, so they share the workspace's key; the column
 *   lets a per-space key ("space:<id>") be added without a new table.
 * content_encryption: the workspace's setting (on/off), its key source and the background job (encrypt existing
 *   data, re-encrypt under a new data key, or the admin-only decrypt) with its progress, so a restarted worker resumes.
 */
import { sql } from "drizzle-orm";
import { boolean, index, jsonb, pgTable, primaryKey, text, timestamp, uniqueIndex } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

const tenantId = () =>
  text("tenant_id")
    .notNull()
    .references(() => organization.id, { onDelete: "cascade" });
const ts = (name: string) => timestamp(name, { withTimezone: true });

export const contentKeys = pgTable(
  "content_keys",
  {
    id: text("id").notNull(),
    tenantId: tenantId(),
    scope: text("scope").notNull().default("workspace"),
    /** active | retiring | destroyed */
    status: text("status").notNull().default("active"),
    /** The DEK wrapped by the KEK; null once destroyed. */
    wrapped: text("wrapped"),
    /** local | vault | byok | plugin:<name> */
    kekProvider: text("kek_provider").notNull(),
    /** Which KEK version wrapped it ("local:v2", "vault:inferazo-<tenant>:3"). */
    kekRef: text("kek_ref").notNull(),
    createdAt: ts("created_at").defaultNow().notNull(),
    rewrappedAt: ts("rewrapped_at"),
    retiredAt: ts("retired_at"),
    destroyedAt: ts("destroyed_at"),
  },
  (t) => [
    primaryKey({ columns: [t.tenantId, t.id] }),
    uniqueIndex("content_keys_one_active").on(t.tenantId, t.scope).where(sql`status = 'active'`),
    index("content_keys_status_idx").on(t.tenantId, t.status),
  ],
);

export type EncryptionJobKind = "encrypt" | "rotate_dek" | "decrypt";

export interface EncryptionJob {
  id: string;
  kind: EncryptionJobKind;
  /** queued | running | done | failed | cancelled */
  status: string;
  /** Step being worked on: a table name, "files", "vectors" or "verify". */
  phase: string;
  /** Last primary key done per table (JSON array of its key columns), last file path, last vector point id. */
  cursor: Record<string, unknown>;
  done: number;
  total: number;
  /** Full passes made (a value written under a stale key by another process during the job is caught by the next). */
  passes: number;
  startedAt: string;
  heartbeatAt: string | null;
  finishedAt: string | null;
  error: string | null;
  by: string | null;
  /** rotate_dek: the key being replaced. */
  fromKeyId?: string | null;
}

export interface ByokConfig {
  /** vault: a Vault or OpenBao Transit key the workspace owns, reached from this server. */
  kind: "vault";
  addr: string;
  mount: string;
  keyName: string;
  namespace?: string | null;
}

export const contentEncryption = pgTable("content_encryption", {
  tenantId: tenantId().primaryKey(),
  enabled: boolean("enabled").notNull().default(true),
  /** local | vault | byok | plugin */
  provider: text("provider").notNull().default("local"),
  /** byok: where the workspace's own key is (no secret here). */
  byok: jsonb("byok").$type<ByokConfig | null>(),
  /** byok: the token for it, sealed with the server's master key (content-keys.ts sealByokToken). */
  byokTokenEnc: text("byok_token_enc"),
  kekRotatedAt: ts("kek_rotated_at"),
  dekRotatedAt: ts("dek_rotated_at"),
  /** When existing data was last fully encrypted (the migration job finished). */
  encryptedAt: ts("encrypted_at"),
  /** Existing data from before this feature: not encrypted yet (the admin's "Encrypt existing data", or automatic on
   *  the hosted service with CONTENT_ENCRYPTION_AUTO_MIGRATE=1). */
  migratePending: boolean("migrate_pending").notNull().default(false),
  job: jsonb("job").$type<EncryptionJob | null>(),
  updatedAt: ts("updated_at").defaultNow().notNull(),
});

export const ENCRYPTION_TENANT_TABLES = ["content_keys", "content_encryption"] as const;
