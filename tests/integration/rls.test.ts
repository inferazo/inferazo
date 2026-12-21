import { readFileSync } from "node:fs";
import { activityLog, chats, createDb, type Db, documents, messages, TENANT_TABLES, withTenant } from "@inferazo/db";
import { eq, sql } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { T } from "./env";

// Direct database checks of row-level security, connected as the app role (the role the web app uses).
const A = "tenant-a-rls";
const B = "tenant-b-rls";
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;

beforeAll(async () => {
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  for (const t of [A, B]) {
    await owner.query(
      "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
      [t],
    );
  }
  app = createDb(T.appUrl("iz_unit"), 4);
  await withTenant(app.db, A, async (tx) => {
    await tx.insert(documents).values({
      id: "doc-a",
      tenantId: A,
      uploadedBy: "u",
      filename: "a.pdf",
      mime: "x",
      sizeBytes: 1,
      storageKey: "k",
    });
    await tx.insert(chats).values({ id: "chat-a", tenantId: A, userId: "u", title: "secret chat" });
    await tx
      .insert(messages)
      .values({ id: "msg-a", tenantId: A, chatId: "chat-a", role: "user", content: "secret question" });
    await tx.insert(activityLog).values({ id: "log-a", tenantId: A, action: "ask.question" });
  });
});

afterAll(async () => {
  await owner.end();
  await app.pool.end();
});

describe("Postgres row-level security", () => {
  it("the app role cannot bypass RLS", async () => {
    const r = await app.db.execute<{ rolsuper: boolean; rolbypassrls: boolean }>(
      sql`select rolsuper, rolbypassrls from pg_roles where rolname = current_user`,
    );
    expect(r.rows[0]).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  it("every tenant table has RLS enabled and forced, and rls.sql covers exactly TENANT_TABLES", async () => {
    const r = await owner.query(
      "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any($1) and relkind = 'r'",
      [[...TENANT_TABLES]],
    );
    expect(r.rows).toHaveLength(TENANT_TABLES.length);
    for (const row of r.rows)
      expect([row.relname, row.relrowsecurity, row.relforcerowsecurity]).toEqual([row.relname, true, true]);
    const rls = readFileSync(new URL("../../packages/db/src/rls.sql", import.meta.url), "utf8");
    const listed =
      /ARRAY\[([^\]]+)\]/
        .exec(rls)?.[1]
        ?.split(",")
        .map((s) => s.trim().replace(/'/g, "")) ?? [];
    expect(listed.sort()).toEqual([...TENANT_TABLES].sort());
  });

  it("every public table except the global identity/auth tables (and install_secrets) has a tenant_id column", async () => {
    const r = await owner.query(
      `select table_name from information_schema.tables where table_schema='public' and table_type='BASE TABLE'
       and table_name not in (select table_name from information_schema.columns where table_schema='public' and column_name='tenant_id')`,
    );
    expect(r.rows.map((x) => x.table_name).sort()).toEqual([
      "account",
      // Install-wide secrets with no workspace data (the Web Push VAPID key pair, encrypted with APP_SECRET).
      "install_secrets",
      "invitation",
      "member",
      "organization",
      "passkey",
      "session",
      "sso_provider",
      "user",
      "verification",
    ]);
  });

  it("tenant B sees none of A's rows, even selecting A's ids without a tenant filter", async () => {
    const rows = await withTenant(app.db, B, async (tx) => ({
      docs: await tx.select().from(documents),
      byId: await tx.select().from(documents).where(eq(documents.id, "doc-a")),
      chats: await tx.select().from(chats),
      msgs: await tx.select().from(messages),
      logs: await tx.select().from(activityLog),
    }));
    expect(rows).toEqual({ docs: [], byId: [], chats: [], msgs: [], logs: [] });
  });

  it("tenant A sees its own rows", async () => {
    const docs = await withTenant(app.db, A, (tx) => tx.select().from(documents));
    expect(docs.map((d) => d.id)).toEqual(["doc-a"]);
  });

  it("with no tenant set, nothing is visible", async () => {
    const r = await app.db.select().from(documents);
    expect(r).toEqual([]);
  });

  it("tenant B cannot update or delete A's rows", async () => {
    const upd = await withTenant(app.db, B, (tx) =>
      tx.update(documents).set({ filename: "pwned" }).where(eq(documents.id, "doc-a")).returning(),
    );
    const del = await withTenant(app.db, B, (tx) => tx.delete(chats).where(eq(chats.id, "chat-a")).returning());
    expect(upd).toEqual([]);
    expect(del).toEqual([]);
    const still = await withTenant(app.db, A, (tx) => tx.select().from(documents).where(eq(documents.id, "doc-a")));
    expect(still[0]?.filename).toBe("a.pdf");
  });

  it("chat mode: A's chats default to documents and B can neither read nor change their mode", async () => {
    const changed = await withTenant(app.db, B, (tx) =>
      tx.update(chats).set({ mode: "general" }).where(eq(chats.id, "chat-a")).returning(),
    );
    expect(changed).toEqual([]);
    const seen = await withTenant(app.db, B, (tx) => tx.select({ mode: chats.mode }).from(chats));
    expect(seen).toEqual([]);
    const own = await withTenant(app.db, A, (tx) => tx.select({ mode: chats.mode }).from(chats));
    expect(own).toEqual([{ mode: "documents" }]);
  });

  it("tenant B cannot write rows labelled as tenant A", async () => {
    const err = await withTenant(app.db, B, (tx) =>
      tx.insert(activityLog).values({ id: "forged", tenantId: A, action: "forged" }),
    ).catch((e) => e);
    expect(String(err?.cause?.message ?? err)).toMatch(/row-level security/);
  });

  it("a message cannot point at another tenant's chat", async () => {
    await owner.query("insert into tenant_settings (tenant_id, plan) values ($1, 'onprem') on conflict do nothing", [
      B,
    ]);
    await expect(
      withTenant(app.db, B, (tx) =>
        tx.insert(messages).values({ id: "m-x", tenantId: B, chatId: "chat-a", role: "user", content: "x" }),
      ),
    ).rejects.toThrow();
  });

  it("the tenant setting does not leak to the next transaction on the same pooled connection", async () => {
    const one = createDb(T.appUrl("iz_unit"), 1);
    await withTenant(one.db, A, (tx) => tx.select().from(documents));
    const after = await one.db.select().from(documents);
    expect(after).toEqual([]);
    await one.pool.end();
  });
});
