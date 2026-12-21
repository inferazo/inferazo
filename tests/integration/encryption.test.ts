import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { LocalStorage } from "@inferazo/core";
import {
  chats,
  contentEncryption,
  contentKeys,
  createDb,
  type Db,
  destroyRetiringKeys,
  forgetKeyring,
  indexPending,
  keyStatus,
  LocalKek,
  loadKeyring,
  masterKey,
  memories,
  messages,
  remainingValues,
  resetKeyProviders,
  roomMessages,
  rooms,
  rotateKek,
  runEncryptionSlice,
  setKekSource,
  shredWorkspace,
  startEncryptionJob,
  textMatches,
  useDbForKeyrings,
  withTenant,
} from "@inferazo/db";
import { TenantVectorStore } from "@inferazo/rag";
import { and, desc, eq, isNull } from "drizzle-orm";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";

/**
 * Content encryption at rest (docs/security/encryption-at-rest.md), against the test stack's Postgres, Qdrant and
 * OpenBao: sealed columns and files, the wrong workspace failing, the key jobs (encrypt existing data, rotate the
 * data key mid-way and resume, decrypt), KEK rotation, crypto-shredding, Vault Transit and the workspace's own key,
 * and the cost on chat load and search. The HTTP end-to-end checks (chat, documents with citations, search,
 * recordings, email) are the other suites, which run with encryption on (the default for new workspaces).
 */

const keyStore = inject("keyStore");
let app: { db: Db; pool: pg.Pool };
let owner: pg.Client;
let filesDir: string;
let files: LocalStorage;
const vectors = new TenantVectorStore({ url: T.qdrant, collection: `it_enc_${Date.now().toString(36)}`, dim: 4 });

async function newOrg(id: string, opts: { encrypt?: boolean } = {}) {
  await owner.query(
    "insert into organization (id, name, slug, created_at) values ($1, $1, $1, now()) on conflict do nothing",
    [id],
  );
  if (opts.encrypt === false)
    await owner.query(
      "insert into content_encryption (tenant_id, enabled, provider, migrate_pending) values ($1, false, 'local', true)",
      [id],
    );
}

async function addChat(tenantId: string, n: number, words = "the invoice for the Kiln and Co lease is overdue") {
  const chatId = randomUUID();
  await withTenant(app.db, tenantId, async (tx) => {
    await tx.insert(chats).values({ id: chatId, tenantId, userId: "u1", title: `Lease question ${n}` });
    for (let i = 0; i < n; i++)
      await tx.insert(messages).values({
        id: randomUUID(),
        tenantId,
        chatId,
        role: i % 2 ? "assistant" : "user",
        content: `${words} (message ${i})`,
        citations: [{ n: 1, documentId: "d1", filename: "lease.pdf", page: 2, chunkIndex: 0, snippet: "90 days" }],
      });
  });
  return chatId;
}

const raw = async (q: string, p: unknown[] = []) => (await owner.query(q, p)).rows;

async function runJob(tenantId: string, budget = 30_000) {
  for (let i = 0; i < 200; i++) {
    const r = await runEncryptionSlice({ db: app.db, files, vectors, settleMs: 0 }, tenantId, budget);
    if (r === "done") return;
  }
  throw new Error("job did not finish");
}

beforeAll(async () => {
  process.env.CONTENT_KEY_STORE_DIR = keyStore;
  process.env.CONTENT_KEY_CACHE_SECONDS = "0";
  resetKeyProviders();
  owner = new pg.Client({ connectionString: T.ownerUrlFor("iz_unit") });
  await owner.connect();
  app = createDb(T.appUrl("iz_unit"), 6);
  useDbForKeyrings(app.db);
  filesDir = await mkdtemp(path.join(os.tmpdir(), "iz-enc-files-"));
  files = new LocalStorage(filesDir);
});

afterAll(async () => {
  delete process.env.CONTENT_KEY_CACHE_SECONDS;
  await owner.end();
  await app.pool.end();
  await rm(filesDir, { recursive: true, force: true });
});

describe("sealed rows and files", () => {
  const A = `enc-a-${randomUUID().slice(0, 8)}`;
  const B = `enc-b-${randomUUID().slice(0, 8)}`;
  beforeAll(async () => {
    await newOrg(A);
    await newOrg(B);
  });

  it("a new workspace encrypts from the start: the database holds ciphertext, the app reads plain text", async () => {
    const chatId = await addChat(A, 2);
    const rows = await raw("select content, citations from messages where tenant_id = $1 and chat_id = $2", [
      A,
      chatId,
    ]);
    for (const r of rows) {
      expect(r.content).toMatch(/^e1:k[0-9a-f]+:/);
      expect(r.content).not.toContain("Kiln");
      expect(typeof r.citations).toBe("string"); // a sealed JSON string, not the citations
    }
    const [title] = await raw("select title from chats where id = $1", [chatId]);
    expect(title.title).not.toContain("Lease");
    const back = await withTenant(app.db, A, (tx) =>
      tx.select().from(messages).where(eq(messages.chatId, chatId)).orderBy(messages.createdAt),
    );
    expect(back[0]!.content).toContain("Kiln and Co lease");
    expect(back[0]!.citations[0]!.snippet).toBe("90 days");
    // The key file is in the key store, outside the database; the database has only the wrapped data key.
    expect((await stat(path.join(keyStore, `${A}.json`))).isFile()).toBe(true);
    const [k] = await raw("select wrapped, kek_ref from content_keys where tenant_id = $1", [A]);
    expect(k.wrapped).toMatch(/^l1:1:/);
  });

  it("another workspace can't open a sealed value copied into its rows", async () => {
    const chatA = await addChat(A, 1);
    const chatB = await addChat(B, 1, "b's own words");
    const [{ content }] = await raw("select content from messages where chat_id = $1", [chatA]);
    await raw("update messages set content = $1 where chat_id = $2", [content, chatB]);
    await expect(
      withTenant(app.db, B, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatB))),
    ).rejects.toThrow(/not available|did not decrypt/);
  });

  it("a value moved to another column of the same workspace does not open either", async () => {
    const chatA = await addChat(A, 1);
    const [{ content }] = await raw("select content from messages where chat_id = $1", [chatA]);
    await raw("update chats set title = $1 where id = $2", [content, chatA]);
    await expect(withTenant(app.db, A, (tx) => tx.select().from(chats).where(eq(chats.id, chatA)))).rejects.toThrow(
      /did not decrypt/,
    );
    await raw("update chats set title = 'x' where id = $1", [chatA]);
  });

  it("files are stored sealed, bound to their place", async () => {
    const key = `tenants/${A}/documents/d1/original`;
    await files.put(A, key, Buffer.from("%PDF-1.7 lease text: notice period 90 days"));
    const disk = await readFile(path.join(filesDir, key));
    expect(disk.subarray(0, 4).toString()).toBe("IZE1");
    expect(disk.includes(Buffer.from("notice period"))).toBe(false);
    expect((await files.get(A, key)).toString()).toContain("notice period");
  });

  it("passages in the search index are sealed; vectors and filters still work", async () => {
    await vectors.upsert(A, [
      {
        id: randomUUID(),
        vector: [1, 0, 0, 0],
        payload: { document_id: "d1", filename: "lease.pdf", page: 1, chunk_index: 0, text: "Notice period: 90 days" },
      },
    ]);
    const scrolled = await vectors.client.scroll(vectors.collection, {
      filter: { must: [{ key: "tenant_id", match: { value: A } }] },
      with_payload: true,
    });
    expect(String(scrolled.points[0]!.payload!.text)).toMatch(/^e1:/);
    const hits = await vectors.search(A, [1, 0, 0, 0], 3);
    expect(hits[0]!.text).toBe("Notice period: 90 days");
  });

  it("search finds messages through the blind index, which holds no words", async () => {
    const roomId = randomUUID();
    await withTenant(app.db, A, async (tx) => {
      await tx
        .insert(rooms)
        .values({ id: roomId, tenantId: A, kind: "room", slug: `r${roomId.slice(0, 6)}`, title: "r", createdBy: "u1" });
      await tx.insert(roomMessages).values([
        {
          id: randomUUID(),
          tenantId: A,
          roomId,
          authorType: "user",
          authorName: "Ann",
          body: "Invoices from Kiln are overdue",
        },
        { id: randomUUID(), tenantId: A, roomId, authorType: "user", authorName: "Ann", body: "Lunch at noon" },
      ]);
    });
    const hits = await withTenant(app.db, A, async (tx) => {
      await indexPending(tx, A);
      return tx
        .select({ body: roomMessages.body })
        .from(roomMessages)
        .where(
          and(
            eq(roomMessages.roomId, roomId),
            isNull(roomMessages.state),
            textMatches(roomMessages.bodyIdx, "invoi kiln"),
          ),
        );
    });
    expect(hits.map((h) => h.body)).toEqual(["Invoices from Kiln are overdue"]);
    const idx = await raw("select body_idx::text as v from room_messages where room_id = $1", [roomId]);
    for (const r of idx) expect(r.v).not.toMatch(/invoi|kiln|lunch/i);
  });
});

describe("key jobs", () => {
  it("encrypts existing data in place (the migration), resumably, and search keeps working", async () => {
    const C = `enc-c-${randomUUID().slice(0, 8)}`;
    await newOrg(C, { encrypt: false });
    const chatId = await addChat(C, 5);
    const memId = randomUUID();
    await withTenant(app.db, C, (tx) =>
      tx.insert(memories).values({
        id: memId,
        tenantId: C,
        ownerType: "user",
        ownerId: "u1",
        text: "Prefers bullet points",
        sourceType: "manual",
        embedding: [0.1, 0.2],
      }),
    );
    const key = `tenants/${C}/scribe/n1/audio`;
    await files.put(C, key, Buffer.from("a recording"));
    // Before: plain in the database and on disk.
    expect((await raw("select content from messages where chat_id = $1 limit 1", [chatId]))[0].content).toContain(
      "Kiln",
    );
    expect((await readFile(path.join(filesDir, key))).toString()).toBe("a recording");
    // Old enough that the file job does not leave it for a later pass.
    await import("node:fs/promises").then((f) => f.utimes(path.join(filesDir, key), new Date(0), new Date(0)));

    await startEncryptionJob(app.db, C, "encrypt", "admin-1");
    await runJob(C);
    const st = await keyStatus(app.db, C);
    expect(st.job?.status).toBe("done");
    expect(st.migratePending).toBe(false);
    expect(st.encryptedAt).not.toBeNull();
    for (const r of await raw("select content from messages where chat_id = $1", [chatId]))
      expect(r.content).toMatch(/^e1:/);
    const [m] = await raw("select text, embedding from memories where id = $1", [memId]);
    expect(m.text).toMatch(/^e1:/);
    expect(typeof m.embedding).toBe("string");
    expect((await readFile(path.join(filesDir, key))).subarray(0, 4).toString()).toBe("IZE1");
    expect((await files.get(C, key)).toString()).toBe("a recording");
    const [back] = await withTenant(app.db, C, (tx) => tx.select().from(memories).where(eq(memories.id, memId)));
    expect(back!.text).toBe("Prefers bullet points");
    expect(back!.embedding).toEqual([0.1, 0.2]);
    expect(await remainingValues(app.db, C, "encrypt")).toBe(0);
    // The messages' search index was rebuilt in hashed form.
    const found = await withTenant(app.db, C, (tx) =>
      tx.select({ id: messages.id }).from(messages).where(textMatches(messages.contentIdx, "kiln overdue")),
    );
    expect(found.length).toBe(5);
  });

  it("rotates the data key: stopped mid-way, resumed, old key destroyed, everything readable", async () => {
    const D = `enc-d-${randomUUID().slice(0, 8)}`;
    await newOrg(D);
    const chatId = await addChat(D, 450); // more than two batches of 200
    const before = (await keyStatus(app.db, D)).activeKey!.id;
    await startEncryptionJob(app.db, D, "rotate_dek", "admin-1");
    const after = (await keyStatus(app.db, D)).activeKey!.id;
    expect(after).not.toBe(before);
    expect((await keyStatus(app.db, D)).retiringKeys).toBe(1);
    // One short slice, then the "worker restarts": the job's cursor is in the database.
    // Short slices (one batch each) until some messages are done: tables with nothing to do come first.
    for (let i = 0; i < 40 && !(await keyStatus(app.db, D)).job!.done; i++)
      expect(await runEncryptionSlice({ db: app.db, files, vectors, settleMs: 0 }, D, 1)).toBe("more");
    const mid = (await keyStatus(app.db, D)).job!;
    expect(mid.status).toBe("running");
    expect(mid.done).toBeGreaterThan(0);
    expect(mid.done).toBeLessThan(mid.total);
    const oldLeft = await raw("select count(*)::int as n from messages where chat_id = $1 and content like $2", [
      chatId,
      `e1:${before}:%`,
    ]);
    expect(oldLeft[0].n).toBeGreaterThan(0);
    // Reads work mid-way: rows under both keys.
    const mixed = await withTenant(app.db, D, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId)));
    expect(mixed.every((m) => m.content.includes("Kiln"))).toBe(true);
    forgetKeyring();
    await runJob(D);
    const st = await keyStatus(app.db, D);
    expect(st.job?.status).toBe("done");
    expect(st.retiringKeys).toBe(0);
    const keys = await raw("select id, status, wrapped from content_keys where tenant_id = $1 order by created_at", [
      D,
    ]);
    expect(keys.find((k) => k.id === before)).toMatchObject({ status: "destroyed", wrapped: null });
    expect(
      (
        await raw("select count(*)::int as n from messages where chat_id = $1 and content not like $2", [
          chatId,
          `e1:${after}:%`,
        ])
      )[0].n,
    ).toBe(0);
    const all = await withTenant(app.db, D, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId)));
    expect(all).toHaveLength(450);
  }, 240_000);

  it("rotates the key-encryption key: data keys re-wrapped, content untouched", async () => {
    const E = `enc-e-${randomUUID().slice(0, 8)}`;
    await newOrg(E);
    const chatId = await addChat(E, 2);
    const [k1] = await raw("select wrapped, kek_ref from content_keys where tenant_id = $1", [E]);
    const c1 = await raw("select content from messages where chat_id = $1 order by id", [chatId]);
    const r = await rotateKek(app.db, E);
    expect(r.rewrapped).toBe(1);
    const [k2] = await raw("select wrapped, kek_ref from content_keys where tenant_id = $1", [E]);
    expect(k2.kek_ref).toBe("local:v2");
    expect(k2.wrapped).not.toBe(k1.wrapped);
    expect(await raw("select content from messages where chat_id = $1 order by id", [chatId])).toEqual(c1);
    // The old KEK version is gone from the key file: the old wrapped copy (say, in an old dump) no longer opens.
    const kek = new LocalKek((await masterKey())!, keyStore);
    await expect(kek.unwrap(E, (await keyStatus(app.db, E)).activeKey!.id, k1.wrapped, k1.kek_ref)).rejects.toThrow();
    forgetKeyring(E);
    const back = await withTenant(app.db, E, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId)));
    expect(back[0]!.content).toContain("Kiln");
    const st = await keyStatus(app.db, E);
    expect(st.kekRotatedAt).not.toBeNull();
  });

  it("decrypting needs the server's explicit flag, then stores everything plain again", async () => {
    const F = `enc-f-${randomUUID().slice(0, 8)}`;
    await newOrg(F);
    const chatId = await addChat(F, 3);
    await expect(startEncryptionJob(app.db, F, "decrypt", "admin-1")).rejects.toThrow(/switched off on this server/);
    process.env.CONTENT_ENCRYPTION_ALLOW_DECRYPT = "1";
    try {
      await startEncryptionJob(app.db, F, "decrypt", "admin-1");
      await runJob(F);
    } finally {
      delete process.env.CONTENT_ENCRYPTION_ALLOW_DECRYPT;
    }
    for (const r of await raw("select content from messages where chat_id = $1", [chatId]))
      expect(r.content).toContain("Kiln");
    const st = await keyStatus(app.db, F);
    expect(st.enabled).toBe(false);
    expect(st.activeKey).toBeNull();
    // New writes stay plain while it is off.
    const c2 = await addChat(F, 1);
    expect((await raw("select content from messages where chat_id = $1", [c2]))[0].content).toContain("Kiln");
  });
});

describe("crypto-shredding", () => {
  it("deleting a workspace destroys its key: a dump taken before can't be opened", async () => {
    const G = `enc-g-${randomUUID().slice(0, 8)}`;
    await newOrg(G);
    const chatId = await addChat(G, 1);
    // "A backup": the sealed row and the wrapped key, as a database dump has them.
    const [dumpRow] = await raw("select content from messages where chat_id = $1", [chatId]);
    const [dumpKey] = await raw("select id, wrapped, kek_ref from content_keys where tenant_id = $1", [G]);
    await raw("delete from organization where id = $1", [G]);
    await shredWorkspace(app.db, G);
    await expect(stat(path.join(keyStore, `${G}.json`))).rejects.toThrow();
    const kek = new LocalKek((await masterKey())!, keyStore);
    await expect(kek.unwrap(G, dumpKey.id, dumpKey.wrapped, dumpKey.kek_ref)).rejects.toThrow(
      /missing from the key store/,
    );
    expect(dumpRow.content).toMatch(/^e1:/);
  });

  it("destroying a retired data key makes what it sealed unreadable", async () => {
    const H = `enc-h-${randomUUID().slice(0, 8)}`;
    await newOrg(H);
    const chatId = await addChat(H, 1);
    await raw("update content_keys set status = 'retiring' where tenant_id = $1", [H]);
    await destroyRetiringKeys(app.db, H);
    forgetKeyring(H);
    await raw("update content_encryption set enabled = false where tenant_id = $1", [H]);
    await expect(
      withTenant(app.db, H, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId))),
    ).rejects.toThrow(/not available/);
  });
});

// OpenBao in dev mode (the test stack's "openbao" service): Vault's Transit API, open source.
const vaultUp = await fetch(`${T.vault}/v1/sys/health`)
  .then((r) => r.ok)
  .catch(() => false);

describe.skipIf(!vaultUp)("Vault / OpenBao Transit", () => {
  const vh = { "X-Vault-Token": "it-root", "Content-Type": "application/json" };
  const bao = (p: string, init: RequestInit = {}) => fetch(`${T.vault}/v1/${p}`, { ...init, headers: vh });
  beforeAll(async () => {
    const mounts = await (await bao("sys/mounts")).json();
    if (!mounts["transit/"] && !mounts.data?.["transit/"])
      await bao("sys/mounts/transit", { method: "POST", body: JSON.stringify({ type: "transit" }) });
  });
  afterAll(() => {
    for (const k of ["CONTENT_KEK", "VAULT_ADDR", "VAULT_TOKEN", "VAULT_KEY_PREFIX"]) delete process.env[k];
    resetKeyProviders();
  });

  it("install-wide Transit: a key per workspace, rotation re-wraps, shredding deletes the Vault key", async () => {
    Object.assign(process.env, {
      CONTENT_KEK: "vault",
      VAULT_ADDR: T.vault,
      VAULT_TOKEN: "it-root",
      VAULT_KEY_PREFIX: `it${Date.now().toString(36)}`,
    });
    resetKeyProviders();
    const V = `enc-v-${randomUUID().slice(0, 8)}`;
    await newOrg(V);
    const chatId = await addChat(V, 2);
    const [k] = await raw("select wrapped, kek_provider, kek_ref from content_keys where tenant_id = $1", [V]);
    expect(k.kek_provider).toBe("vault");
    expect(k.wrapped).toMatch(/^vault:v1:/);
    const name = `${process.env.VAULT_KEY_PREFIX}-${V}`;
    expect((await bao(`transit/keys/${name}`)).status).toBe(200);
    await rotateKek(app.db, V);
    const [k2] = await raw("select wrapped from content_keys where tenant_id = $1", [V]);
    expect(k2.wrapped).toMatch(/^vault:v2:/);
    forgetKeyring(V);
    const back = await withTenant(app.db, V, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId)));
    expect(back[0]!.content).toContain("Kiln");
    await shredWorkspace(app.db, V);
    expect((await bao(`transit/keys/${name}`)).status).toBe(404);
  });

  it("the workspace's own key (BYOK): data keys move to it; revoking its token stops reads", async () => {
    for (const k of ["CONTENT_KEK", "VAULT_ADDR", "VAULT_TOKEN", "VAULT_KEY_PREFIX"]) delete process.env[k];
    resetKeyProviders();
    const W = `enc-w-${randomUUID().slice(0, 8)}`;
    await newOrg(W);
    const chatId = await addChat(W, 1);
    // "The customer": their own key and a token limited to it.
    const keyName = `customer-${W}`;
    await bao(`transit/keys/${keyName}`, { method: "POST", body: "{}" });
    await bao(`sys/policies/acl/${keyName}`, {
      method: "PUT",
      body: JSON.stringify({
        policy: `path "transit/encrypt/${keyName}" { capabilities = ["update"] }
path "transit/decrypt/${keyName}" { capabilities = ["update"] }
path "transit/rewrap/${keyName}" { capabilities = ["update"] }`,
      }),
    });
    const tok = await (
      await bao("auth/token/create", { method: "POST", body: JSON.stringify({ policies: [keyName], ttl: "1h" }) })
    ).json();
    const token = tok.auth.client_token as string;
    await setKekSource(app.db, W, {
      provider: "byok",
      byok: { kind: "vault", addr: T.vault, mount: "transit", keyName },
      token,
    });
    const [k] = await raw("select kek_provider, wrapped from content_keys where tenant_id = $1", [W]);
    expect(k.kek_provider).toBe("byok");
    expect(k.wrapped).toMatch(/^vault:v1:/);
    const [row] = await raw("select byok_token_enc from content_encryption where tenant_id = $1", [W]);
    expect(row.byok_token_enc).not.toContain(token);
    forgetKeyring(W);
    expect(
      (await withTenant(app.db, W, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId))))[0]!.content,
    ).toContain("Kiln");
    // The customer revokes the token: once the key cache is gone, the content can't be read here.
    await bao("auth/token/revoke", { method: "POST", body: JSON.stringify({ token }) });
    forgetKeyring(W);
    await expect(
      withTenant(app.db, W, (tx) => tx.select().from(messages).where(eq(messages.chatId, chatId))),
    ).rejects.toThrow(/403|permission/);
  });
});

/**
 * PERFORMANCE (written into packages/db/src/encryption/search.ts and the doc's "Cost"): 2,000 messages of about 50
 * words in a workspace with encryption on and the same in one with it off; median of 15 runs each.
 */
describe("performance", () => {
  it("chat load and search, encrypted vs plain", async () => {
    const on = `enc-pon-${randomUUID().slice(0, 8)}`;
    const off = `enc-poff-${randomUUID().slice(0, 8)}`;
    await newOrg(on);
    await newOrg(off, { encrypt: false });
    const words =
      "Quarterly invoices from Kiln and Co were reviewed by the finance team on Tuesday and two are overdue by more than thirty days so the office manager will call them about the lease payment schedule and the notice period before the end of the month";
    const median = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const out: Record<string, number> = {};
    for (const [label, t] of [
      ["on", on],
      ["off", off],
    ] as const) {
      const roomId = randomUUID();
      await withTenant(app.db, t, async (tx) => {
        await tx.insert(rooms).values({
          id: roomId,
          tenantId: t,
          kind: "room",
          slug: `p${roomId.slice(0, 6)}`,
          title: "p",
          createdBy: "u1",
        });
        for (let i = 0; i < 2000; i += 200)
          await tx.insert(roomMessages).values(
            Array.from({ length: 200 }, (_, j) => ({
              id: randomUUID(),
              tenantId: t,
              roomId,
              authorType: "user",
              authorName: "Ann",
              body: `${words} number ${i + j}`,
            })),
          );
      });
      const t0 = performance.now();
      await withTenant(app.db, t, (tx) => indexPending(tx, t));
      out[`index_ms_per_msg_${label}`] = (performance.now() - t0) / 2000;
      const load: number[] = [];
      const find: number[] = [];
      for (let r = 0; r < 15; r++) {
        let s = performance.now();
        const rows = await withTenant(app.db, t, (tx) =>
          tx
            .select()
            .from(roomMessages)
            .where(eq(roomMessages.roomId, roomId))
            .orderBy(desc(roomMessages.seq))
            .limit(200),
        );
        load.push(performance.now() - s);
        expect(rows).toHaveLength(200);
        s = performance.now();
        const hits = await withTenant(app.db, t, (tx) =>
          tx
            .select({ body: roomMessages.body })
            .from(roomMessages)
            .where(and(eq(roomMessages.roomId, roomId), textMatches(roomMessages.bodyIdx, "invoi overdue")))
            .orderBy(desc(roomMessages.seq))
            .limit(80),
        );
        find.push(performance.now() - s);
        expect(hits.length).toBe(80);
      }
      out[`load200_ms_${label}`] = median(load);
      out[`search_ms_${label}`] = median(find);
      const [sz] = await raw(
        "select avg(pg_column_size(body))::int as body, avg(pg_column_size(body_idx))::int as idx from room_messages where room_id = $1",
        [roomId],
      );
      out[`body_bytes_${label}`] = sz.body;
      out[`idx_bytes_${label}`] = sz.idx;
    }
    // The suite hides console output: ENC_PERF_OUT=<file> keeps the numbers.
    if (process.env.ENC_PERF_OUT) writeFileSync(process.env.ENC_PERF_OUT, `${JSON.stringify(out, null, 1)}\n`);
    // Generous bounds: this guards against a pathological slowdown, not a benchmark.
    expect(out.load200_ms_on!).toBeLessThan(out.load200_ms_off! * 5 + 50);
    expect(out.search_ms_on!).toBeLessThan(out.search_ms_off! * 5 + 50);
  }, 600_000);
});

// Unused-import guard for helpers used only in some branches.
void contentEncryption;
void contentKeys;
void loadKeyring;
