import { contentKeyring, type Keyring, openField, sealField } from "@inferazo/core";
import { QdrantClient } from "@qdrant/js-client-rest";

/**
 * One shared Qdrant collection for all tenants (the user's tenancy decision). Isolation is by the
 * tenant_id payload field: it is indexed as the tenant key (is_tenant), it is written on every point,
 * and every read, search and delete in this class adds a must-match on it. There is no method that
 * searches without a tenant id.
 */
/**
 * Encryption at rest (docs/security/encryption-at-rest.md "Search index"): a passage's text is stored sealed with the
 * workspace's data key (bound to the document and chunk), so the Qdrant volume or a snapshot of it holds no readable
 * text. The vectors stay as they are: similarity search needs them, and Qdrant can't compare encrypted vectors. A
 * vector says roughly what a passage is about (text can be partly guessed back from it), so the Qdrant volume still
 * deserves disk encryption and the same care as the database. The tenant id, document id, file name, page and chunk
 * number stay readable: they are what the filters and citations use.
 */
const where = (p: { document_id: string; chunk_index: number }) => `qdrant.text|${p.document_id}|${p.chunk_index}`;

function openHit(kr: Keyring | null, p: ChunkPayload): ChunkPayload {
  return { ...p, text: openField(kr, where(p), p.text) };
}

export interface ChunkPayload {
  tenant_id: string;
  document_id: string;
  filename: string;
  page: number | null;
  chunk_index: number;
  text: string;
}

export interface SearchHit extends ChunkPayload {
  id: string;
  score: number;
}

export interface VectorStoreOptions {
  url: string;
  apiKey?: string;
  collection: string;
  dim: number;
  /**
   * Spaces: the document ids the caller's space may read (its own and shared ones), or null for no limit. Every search
   * and passage read adds a must-match on them, so a bot or person in one space never gets another space's passages.
   */
  visibleDocumentIds?: (tenantId: string) => Promise<string[] | null>;
}

function tenantFilter(tenantId: string, extra: object[] = []) {
  if (!tenantId) throw new Error("tenant id is required for every vector query");
  return { must: [{ key: "tenant_id", match: { value: tenantId } }, ...extra] };
}

export class TenantVectorStore {
  readonly client: QdrantClient;
  private ready = false;

  constructor(private readonly opts: VectorStoreOptions) {
    const u = new URL(opts.url);
    this.client = new QdrantClient({
      url: opts.url,
      apiKey: opts.apiKey,
      port: u.port ? Number(u.port) : u.protocol === "https:" ? 443 : 6333,
      checkCompatibility: false,
    });
  }

  get collection(): string {
    return this.opts.collection;
  }

  async ensureCollection(): Promise<void> {
    if (this.ready) return;
    const exists = await this.client.collectionExists(this.opts.collection);
    if (!exists.exists) {
      // HNSW m=16, ef_construct=100, cosine: the settings used in the vector-DB test.
      await this.client.createCollection(this.opts.collection, {
        vectors: { size: this.opts.dim, distance: "Cosine" },
        hnsw_config: { m: 16, ef_construct: 100, payload_m: 16 },
      });
      await this.client.createPayloadIndex(this.opts.collection, {
        field_name: "tenant_id",
        field_schema: { type: "keyword", is_tenant: true },
        wait: true,
      });
      await this.client.createPayloadIndex(this.opts.collection, {
        field_name: "document_id",
        field_schema: "keyword",
        wait: true,
      });
    }
    this.ready = true;
  }

  async upsert(tenantId: string, points: { id: string; vector: number[]; payload: Omit<ChunkPayload, "tenant_id"> }[]) {
    if (!tenantId) throw new Error("tenant id is required");
    await this.ensureCollection();
    if (points.length === 0) return;
    const kr = await contentKeyring(tenantId);
    await this.client.upsert(this.opts.collection, {
      wait: true,
      points: points.map((p) => ({
        id: p.id,
        vector: p.vector,
        payload: { ...p.payload, text: sealField(kr, where(p.payload), p.payload.text), tenant_id: tenantId },
      })),
    });
  }

  /** The space limit as a filter clause: undefined = none; null = the space may read nothing. */
  private async spaceClause(tenantId: string): Promise<object | null | undefined> {
    const ids = this.opts.visibleDocumentIds ? await this.opts.visibleDocumentIds(tenantId) : null;
    if (ids === null) return undefined;
    return ids.length ? { key: "document_id", match: { any: ids } } : null;
  }

  async search(tenantId: string, vector: number[], limit: number, documentIds?: string[]): Promise<SearchHit[]> {
    await this.ensureCollection();
    const space = await this.spaceClause(tenantId);
    if (space === null) return [];
    const extra: object[] = documentIds?.length ? [{ key: "document_id", match: { any: documentIds } }] : [];
    if (space) extra.push(space);
    const res = await this.client.query(this.opts.collection, {
      query: vector,
      limit,
      filter: tenantFilter(tenantId, extra),
      with_payload: true,
      params: { hnsw_ef: 100 },
    });
    const kr = res.points.length ? await contentKeyring(tenantId) : null;
    return res.points
      .filter((r) => (r.payload as unknown as ChunkPayload).tenant_id === tenantId) // belt and braces
      .map((r) => ({ ...openHit(kr, r.payload as unknown as ChunkPayload), id: String(r.id), score: r.score }));
  }

  /** Fetch points by id, but only those belonging to this tenant. */
  async getByIds(tenantId: string, ids: string[]): Promise<SearchHit[]> {
    await this.ensureCollection();
    const space = await this.spaceClause(tenantId);
    if (space === null) return [];
    const res = await this.client.scroll(this.opts.collection, {
      filter: tenantFilter(tenantId, [{ has_id: ids }, ...(space ? [space] : [])]),
      with_payload: true,
      limit: ids.length || 1,
    });
    const kr = res.points.length ? await contentKeyring(tenantId) : null;
    return res.points.map((r) => ({
      ...openHit(kr, r.payload as unknown as ChunkPayload),
      id: String(r.id),
      score: 1,
    }));
  }

  async deleteDocument(tenantId: string, documentId: string): Promise<void> {
    await this.ensureCollection();
    await this.client.delete(this.opts.collection, {
      wait: true,
      filter: tenantFilter(tenantId, [{ key: "document_id", match: { value: documentId } }]),
    });
  }

  async deleteTenant(tenantId: string): Promise<void> {
    await this.ensureCollection();
    await this.client.delete(this.opts.collection, { wait: true, filter: tenantFilter(tenantId) });
  }

  /**
   * The encryption job: every point of the tenant, in pages, with its payload re-sealed by fn (new data key, first
   * encryption, or the admin-only decrypt). Returns the next page's offset (null = done).
   */
  async resealPage(
    tenantId: string,
    offset: string | number | null,
    reseal: (kr: Keyring | null, where: string, text: string) => string | null,
    limit = 256,
  ): Promise<{ next: string | number | null; changed: number; seen: number }> {
    await this.ensureCollection();
    const kr = await contentKeyring(tenantId);
    const res = await this.client.scroll(this.opts.collection, {
      filter: tenantFilter(tenantId),
      with_payload: true,
      with_vector: false,
      limit,
      ...(offset !== null ? { offset } : {}),
    });
    let changed = 0;
    for (const r of res.points) {
      const p = r.payload as unknown as ChunkPayload;
      if (p.tenant_id !== tenantId || typeof p.text !== "string") continue;
      const next = reseal(kr, where(p), p.text);
      if (next === null || next === p.text) continue;
      await this.client.setPayload(this.opts.collection, { wait: true, points: [r.id], payload: { text: next } });
      changed++;
    }
    const n = res.next_page_offset;
    return { next: n === undefined || n === null ? null : (n as string | number), changed, seen: res.points.length };
  }

  async countForTenant(tenantId: string): Promise<number> {
    await this.ensureCollection();
    const r = await this.client.count(this.opts.collection, { filter: tenantFilter(tenantId), exact: true });
    return r.count;
  }
}
