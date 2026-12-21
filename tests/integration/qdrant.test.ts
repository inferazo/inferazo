import { createEmbeddingsClient } from "@inferazo/models";
import { TenantVectorStore } from "@inferazo/rag";
import { beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";

const store = new TenantVectorStore({ url: T.qdrant, collection: `it_vec_${inject("run")}`, dim: 768 });
const emb = createEmbeddingsClient({ baseUrl: T.embedder, model: "BAAI/bge-base-en-v1.5" });
const A = "tenant-a-vec";
const B = "tenant-b-vec";
const ids = { a1: crypto.randomUUID(), b1: crypto.randomUUID() };

beforeAll(async () => {
  const [va, vb] = await emb.embed([
    "The Brightwater lease requires ninety days written notice before the tenant leaves.",
    "The cafeteria opens at noon.",
  ]);
  await store.upsert(A, [
    {
      id: ids.a1,
      vector: va as number[],
      payload: { document_id: "doc-a", filename: "lease.pdf", page: 14, chunk_index: 0, text: "ninety days notice" },
    },
  ]);
  await store.upsert(B, [
    {
      id: ids.b1,
      vector: vb as number[],
      payload: { document_id: "doc-b", filename: "menu.txt", page: 1, chunk_index: 0, text: "noon" },
    },
  ]);
});

describe("Qdrant tenant filter", () => {
  it("A finds its own chunk", async () => {
    const [q] = await emb.embed(["What notice period does the lease require?"]);
    const hits = await store.search(A, q as number[], 4);
    expect(hits.map((h) => h.id)).toEqual([ids.a1]);
    expect(hits[0]?.tenant_id).toBe(A);
  });

  it("B searching the same question never gets A's chunk", async () => {
    const [q] = await emb.embed(["What notice period does the lease require?"]);
    const hits = await store.search(B, q as number[], 10);
    expect(hits.every((h) => h.tenant_id === B)).toBe(true);
    expect(hits.map((h) => h.id)).not.toContain(ids.a1);
  });

  it("B cannot fetch A's point by its id, nor filter its way to A's document", async () => {
    expect(await store.getByIds(B, [ids.a1])).toEqual([]);
    const [q] = await emb.embed(["notice"]);
    expect(await store.search(B, q as number[], 10, ["doc-a"])).toEqual([]);
  });

  it("B deleting A's document id removes nothing of A's", async () => {
    await store.deleteDocument(B, "doc-a");
    expect(await store.countForTenant(A)).toBe(1);
  });

  it("refuses to query without a tenant id", async () => {
    await expect(store.search("", [0.1], 1)).rejects.toThrow(/tenant id/);
  });

  it("every stored point carries tenant_id", async () => {
    const all = await store.client.scroll(store.collection, { limit: 100, with_payload: true });
    for (const p of all.points) expect((p.payload as { tenant_id?: string }).tenant_id).toBeTruthy();
  });
});
