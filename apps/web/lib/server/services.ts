import { LocalStorage, loadConfig } from "@inferazo/core";
import { getDb, visibleKnowledgeIds } from "@inferazo/db";
import { createEmbeddingsClient } from "@inferazo/models";
import { TenantVectorStore } from "@inferazo/rag";

const g = globalThis as unknown as {
  __izStore?: TenantVectorStore;
  __izFiles?: LocalStorage;
};

export function db() {
  return getDb(loadConfig().databaseUrl);
}

export function vectorStore(): TenantVectorStore {
  const c = loadConfig();
  if (!g.__izStore) {
    g.__izStore = new TenantVectorStore({
      url: c.qdrantUrl,
      apiKey: c.qdrantApiKey,
      collection: c.qdrantCollection,
      dim: c.embeddingDim,
      // Spaces: a request's searches see only its space's documents and docs.
      visibleDocumentIds: (tenantId) => visibleKnowledgeIds(db(), tenantId),
    });
  }
  return g.__izStore;
}

export function embedder() {
  const c = loadConfig();
  return createEmbeddingsClient({ baseUrl: c.embedderUrl, model: c.embeddingModel });
}

export function files(): LocalStorage {
  if (!g.__izFiles) g.__izFiles = new LocalStorage(loadConfig().storageDir);
  return g.__izFiles;
}
