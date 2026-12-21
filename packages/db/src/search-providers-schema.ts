/**
 * Hosted search services a workspace admin connected (Settings → Web search), tried in `position` order before our own
 * SearXNG, which stays the free default and the fallback. The API key is stored encrypted (core/secrets.ts,
 * AES-256-GCM from APP_SECRET). On-prem a provider is only used once an admin acknowledged that search queries (never
 * documents) go to that company (`acknowledged`).
 */
import { boolean, integer, pgTable, primaryKey, text, timestamp } from "drizzle-orm/pg-core";
import { organization } from "./auth-schema";

export const searchProviders = pgTable(
  "search_providers",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => organization.id, { onDelete: "cascade" }),
    /** exa | parallel | brave | tavily | kagi | serper | serpapi | jina | firecrawl | linkup */
    kind: text("kind").notNull(),
    enabled: boolean("enabled").notNull().default(false),
    position: integer("position").notNull().default(0),
    keyEnc: text("key_enc").notNull(),
    acknowledged: boolean("acknowledged").notNull().default(false),
    lastTestAt: timestamp("last_test_at", { withTimezone: true }),
    lastTestOk: boolean("last_test_ok"),
    lastTestError: text("last_test_error"),
    createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
  },
  (t) => [primaryKey({ columns: [t.tenantId, t.kind] })],
);

export const SEARCH_PROVIDER_TENANT_TABLES = ["search_providers"] as const;
