import { describe, expect, it } from "vitest";
import { hostsFor, PROVIDERS, providerSpec } from "../lib/server/search-providers";

/** Each provider's official request shape and its answer normalised to {title, url, snippet, content?}. */
const ANSWERS: Record<string, unknown> = {
  exa: { results: [{ title: "A", url: "https://a.example/", text: "Full text A", highlights: ["hi A"] }] },
  parallel: { results: [{ title: "A", url: "https://a.example/", excerpts: ["Ex 1", "Ex 2"] }] },
  brave: { web: { results: [{ title: "A", url: "https://a.example/", description: "<strong>bold</strong> desc" }] } },
  tavily: { results: [{ title: "A", url: "https://a.example/", content: "short", raw_content: "Full raw A" }] },
  kagi: {
    data: [
      { t: 0, title: "A", url: "https://a.example/", snippet: "snip" },
      { t: 1, list: ["related"] },
    ],
  },
  serper: { organic: [{ title: "A", link: "https://a.example/", snippet: "snip" }] },
  serpapi: { organic_results: [{ title: "A", link: "https://a.example/", snippet: "snip" }] },
  jina: { data: [{ title: "A", url: "https://a.example/", description: "d", content: "Full jina A" }] },
  firecrawl: { data: [{ title: "A", url: "https://a.example/", description: "d", markdown: "# Full fc A" }] },
  linkup: { results: [{ name: "A", url: "https://a.example/", content: "Full linkup A" }] },
};
const CONTENT: Record<string, string | undefined> = {
  exa: "Full text A",
  parallel: "Ex 1\n\nEx 2",
  tavily: "Full raw A",
  jina: "Full jina A",
  firecrawl: "# Full fc A",
  linkup: "Full linkup A",
};

function fakeFetch(answer: unknown, status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const f = (async (url: string, init: RequestInit) => {
    calls.push({ url: String(url), init });
    return new Response(JSON.stringify(answer), { status, headers: { "content-type": "application/json" } });
  }) as unknown as typeof fetch;
  return { f, calls };
}
const headersOf = (init: RequestInit) =>
  Object.fromEntries(
    Object.entries((init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]),
  );

describe("hosted search providers", () => {
  it("covers the services the owner asked for, each with its API host", () => {
    expect(PROVIDERS.map((p) => p.kind).sort()).toEqual(
      ["brave", "exa", "firecrawl", "jina", "kagi", "linkup", "parallel", "serpapi", "serper", "tavily"].sort(),
    );
    expect(hostsFor(["exa", "brave", "exa", "nope"])).toEqual(["api.exa.ai", "api.search.brave.com"]);
    expect(hostsFor([])).toEqual([]);
  });

  for (const p of PROVIDERS) {
    it(`${p.name}: calls its official API with the key and normalises the results`, async () => {
      const { f, calls } = fakeFetch(ANSWERS[p.kind]);
      const rows = await p.search("sk-test-123456", "vat deadline", { limit: 5, fetch: f, base: (o) => o });
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ title: "A", url: "https://a.example/" });
      expect(rows[0]?.snippet).not.toMatch(/</);
      expect(rows[0]?.content).toBe(CONTENT[p.kind]);
      expect(p.givesContent).toBe(CONTENT[p.kind] !== undefined);
      const c = calls[0]!;
      expect(p.hosts).toContain(new URL(c.url).hostname);
      const h = headersOf(c.init);
      const carried = JSON.stringify(h).includes("sk-test-123456") || c.url.includes("api_key=sk-test-123456");
      expect(carried).toBe(true);
      expect(`${c.url} ${String(c.init.body ?? "")}`).toContain("vat");
    });
  }

  it("turns a refusal into an error with the status, and drops non-web links", async () => {
    const { f } = fakeFetch({ error: "invalid key" }, 401);
    await expect(providerSpec("exa")!.search("k", "q", { limit: 3, fetch: f, base: (o) => o })).rejects.toThrow(/^401/);
    const odd = fakeFetch({ organic: [{ title: "x", link: "javascript:alert(1)" }] });
    expect(await providerSpec("serper")!.search("k", "q", { limit: 3, fetch: odd.f, base: (o) => o })).toEqual([]);
  });
});
