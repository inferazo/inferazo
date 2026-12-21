import { joinUrl } from "./openai-compatible";
import { type FetchLike, ModelCallError } from "./types";

/** OpenAI-compatible embeddings client (our services/embedder, or TEI / llama-server on-prem). */
export interface EmbeddingsClientOptions {
  baseUrl: string;
  model: string;
  apiKey?: string;
  fetch?: FetchLike;
  batchSize?: number;
}

export interface EmbeddingsClient {
  readonly model: string;
  embed(texts: string[]): Promise<number[][]>;
}

export function createEmbeddingsClient(opts: EmbeddingsClientOptions): EmbeddingsClient {
  const f = opts.fetch ?? (globalThis.fetch as FetchLike);
  const batch = opts.batchSize ?? 32;
  return {
    model: opts.model,
    async embed(texts: string[]): Promise<number[][]> {
      const out: number[][] = [];
      for (let i = 0; i < texts.length; i += batch) {
        const slice = texts.slice(i, i + batch);
        const res = await f(joinUrl(opts.baseUrl, "v1/embeddings"), {
          method: "POST",
          headers: {
            "content-type": "application/json",
            ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}),
          },
          body: JSON.stringify({ model: opts.model, input: slice }),
        });
        if (!res.ok) throw new ModelCallError(`Embedder returned ${res.status}: ${(await res.text()).slice(0, 200)}`);
        const json = (await res.json()) as { data: { index: number; embedding: number[] }[] };
        const sorted = [...json.data].sort((a, b) => a.index - b.index);
        for (const d of sorted) out.push(d.embedding);
      }
      return out;
    },
  };
}
