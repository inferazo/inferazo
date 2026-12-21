/**
 * Hosted search services an admin can connect besides our own SearXNG (Settings → Web search). Each is called on its
 * official HTTP API with plain fetch (no SDKs). Results are normalised to {title, url, snippet}; where the service
 * also returns the page's text (Exa contents, Parallel excerpts, Tavily raw content, Firecrawl markdown, Jina and
 * Linkup content) that text is used as the source and the page is not fetched again by us.
 *
 * Order: the workspace's enabled providers by position, the first that answers wins; SearXNG (free, ours) is the
 * fallback after them, or the only search when none is set. Deep research uses the same chain for every query.
 *
 * Network: in the compose files the calls go through `provider-egress` (SEARCH_PROVIDER_PROXY), an instance of our
 * egress proxy whose only client is the web app; the web app registers its allow-list there as exactly the API hosts
 * of the providers switched on in some workspace (syncProviderEgress), so nothing else is reachable that way. Each
 * workspace's calls go only to its own enabled providers (enforced here). What is sent: the search query only, never
 * documents. Keys are encrypted at rest (core/secrets.ts).
 */
import { decryptSecret, encryptSecret, loadConfig, log } from "@inferazo/core";
import { searchProviders, withTenant } from "@inferazo/db";
import { and, asc, eq, sql } from "drizzle-orm";
import { ProxyAgent, fetch as undiciFetch } from "undici";
import { db } from "./services";
import { type SearchOptions, type SearchResult, WebSearchError } from "./web-search";

export interface ProviderResult extends SearchResult {
  /** The page's text as the provider returned it (then we don't fetch the page). */
  content?: string;
}

type Fetch = typeof fetch;

export interface ProviderSpec {
  kind: string;
  name: string;
  /** API host(s) the egress proxy must allow for it. */
  hosts: string[];
  /** Returns page text with results. */
  givesContent: boolean;
  docs: string;
  search(
    key: string,
    query: string,
    o: { limit: number; fetch: Fetch; base: (origin: string) => string },
  ): Promise<ProviderResult[]>;
}

const CONTENT_CHARS = 6000;
const clip = (s: unknown, n = 500) => (typeof s === "string" ? s.replace(/\s+/g, " ").trim().slice(0, n) : "");
const text = (s: unknown) => (typeof s === "string" && s.trim() ? s.trim().slice(0, CONTENT_CHARS) : undefined);

async function call(f: Fetch, url: string, init: RequestInit): Promise<any> {
  const r = await f(url, { ...init, signal: AbortSignal.timeout(20_000) });
  if (!r.ok) {
    const body = (await r.text().catch(() => "")).slice(0, 200);
    throw new Error(`${r.status}${body ? `: ${body.replace(/\s+/g, " ")}` : ""}`);
  }
  return r.json();
}
const jsonPost = (headers: Record<string, string>, body: unknown): RequestInit => ({
  method: "POST",
  headers: { "content-type": "application/json", accept: "application/json", ...headers },
  body: JSON.stringify(body),
});
const keep = (rows: ProviderResult[]) => rows.filter((r) => /^https?:\/\//.test(r.url));

export const PROVIDERS: ProviderSpec[] = [
  {
    kind: "exa",
    name: "Exa",
    hosts: ["api.exa.ai"],
    givesContent: true,
    docs: "https://docs.exa.ai/reference/search",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://api.exa.ai")}/search`,
        jsonPost(
          { "x-api-key": key },
          { query: q, numResults: o.limit, contents: { text: { maxCharacters: CONTENT_CHARS } } },
        ),
      );
      return keep(
        (j.results ?? []).map((r: any) => ({
          title: clip(r.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(r.highlights?.[0] ?? r.summary ?? r.text),
          content: text(r.text),
        })),
      );
    },
  },
  {
    kind: "parallel",
    name: "Parallel",
    hosts: ["api.parallel.ai"],
    givesContent: true,
    docs: "https://docs.parallel.ai/api-reference/search-api/search",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://api.parallel.ai")}/v1beta/search`,
        jsonPost(
          { "x-api-key": key },
          { objective: q, search_queries: [q], max_results: o.limit, max_chars_per_result: CONTENT_CHARS },
        ),
      );
      return keep(
        (j.results ?? []).map((r: any) => {
          const ex = Array.isArray(r.excerpts) ? r.excerpts.join("\n\n") : "";
          return { title: clip(r.title, 200) || r.url, url: String(r.url ?? ""), snippet: clip(ex), content: text(ex) };
        }),
      );
    },
  },
  {
    kind: "brave",
    name: "Brave Search API",
    hosts: ["api.search.brave.com"],
    givesContent: false,
    docs: "https://api-dashboard.search.brave.com/app/documentation/web-search/get-started",
    async search(key, q, o) {
      const u = new URL(`${o.base("https://api.search.brave.com")}/res/v1/web/search`);
      u.searchParams.set("q", q);
      u.searchParams.set("count", String(o.limit));
      const j = await call(o.fetch, u.toString(), {
        headers: { accept: "application/json", "x-subscription-token": key },
      });
      return keep(
        (j.web?.results ?? []).map((r: any) => ({
          title: clip(r.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(String(r.description ?? "").replace(/<[^>]+>/g, "")),
        })),
      );
    },
  },
  {
    kind: "tavily",
    name: "Tavily",
    hosts: ["api.tavily.com"],
    givesContent: true,
    docs: "https://docs.tavily.com/documentation/api-reference/endpoint/search",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://api.tavily.com")}/search`,
        jsonPost({ authorization: `Bearer ${key}` }, { query: q, max_results: o.limit, include_raw_content: true }),
      );
      return keep(
        (j.results ?? []).map((r: any) => ({
          title: clip(r.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(r.content),
          content: text(r.raw_content) ?? text(r.content),
        })),
      );
    },
  },
  {
    kind: "kagi",
    name: "Kagi Search API",
    hosts: ["kagi.com"],
    givesContent: false,
    docs: "https://help.kagi.com/kagi/api/search.html",
    async search(key, q, o) {
      const u = new URL(`${o.base("https://kagi.com")}/api/v0/search`);
      u.searchParams.set("q", q);
      u.searchParams.set("limit", String(o.limit));
      const j = await call(o.fetch, u.toString(), { headers: { authorization: `Bot ${key}` } });
      return keep(
        (j.data ?? [])
          .filter((r: any) => r.t === 0)
          .map((r: any) => ({
            title: clip(r.title, 200) || r.url,
            url: String(r.url ?? ""),
            snippet: clip(r.snippet),
          })),
      );
    },
  },
  {
    kind: "serper",
    name: "Serper",
    hosts: ["google.serper.dev"],
    givesContent: false,
    docs: "https://serper.dev",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://google.serper.dev")}/search`,
        jsonPost({ "x-api-key": key }, { q, num: o.limit }),
      );
      return keep(
        (j.organic ?? []).map((r: any) => ({
          title: clip(r.title, 200) || r.link,
          url: String(r.link ?? ""),
          snippet: clip(r.snippet),
        })),
      );
    },
  },
  {
    kind: "serpapi",
    name: "SerpApi",
    hosts: ["serpapi.com"],
    givesContent: false,
    docs: "https://serpapi.com/search-api",
    async search(key, q, o) {
      const u = new URL(`${o.base("https://serpapi.com")}/search.json`);
      u.searchParams.set("engine", "google");
      u.searchParams.set("q", q);
      u.searchParams.set("num", String(o.limit));
      u.searchParams.set("api_key", key);
      const j = await call(o.fetch, u.toString(), { headers: { accept: "application/json" } });
      return keep(
        (j.organic_results ?? []).map((r: any) => ({
          title: clip(r.title, 200) || r.link,
          url: String(r.link ?? ""),
          snippet: clip(r.snippet),
        })),
      );
    },
  },
  {
    kind: "jina",
    name: "Jina Search",
    hosts: ["s.jina.ai"],
    givesContent: true,
    docs: "https://jina.ai/reader",
    async search(key, q, o) {
      const u = new URL(`${o.base("https://s.jina.ai")}/`);
      u.searchParams.set("q", q);
      const j = await call(o.fetch, u.toString(), {
        headers: { accept: "application/json", authorization: `Bearer ${key}`, "x-respond-with": "markdown" },
      });
      return keep(
        (j.data ?? []).slice(0, o.limit).map((r: any) => ({
          title: clip(r.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(r.description ?? r.content),
          content: text(r.content),
        })),
      );
    },
  },
  {
    kind: "firecrawl",
    name: "Firecrawl search",
    hosts: ["api.firecrawl.dev"],
    givesContent: true,
    docs: "https://docs.firecrawl.dev/api-reference/endpoint/search",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://api.firecrawl.dev")}/v1/search`,
        jsonPost(
          { authorization: `Bearer ${key}` },
          { query: q, limit: o.limit, scrapeOptions: { formats: ["markdown"] } },
        ),
      );
      return keep(
        (j.data ?? []).map((r: any) => ({
          title: clip(r.title ?? r.metadata?.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(r.description ?? r.markdown),
          content: text(r.markdown),
        })),
      );
    },
  },
  {
    kind: "linkup",
    name: "Linkup",
    hosts: ["api.linkup.so"],
    givesContent: true,
    docs: "https://docs.linkup.so/pages/documentation/api-reference/endpoint/post-search",
    async search(key, q, o) {
      const j = await call(
        o.fetch,
        `${o.base("https://api.linkup.so")}/v1/search`,
        jsonPost({ authorization: `Bearer ${key}` }, { q, depth: "standard", outputType: "searchResults" }),
      );
      return keep(
        (j.results ?? []).slice(0, o.limit).map((r: any) => ({
          title: clip(r.name ?? r.title, 200) || r.url,
          url: String(r.url ?? ""),
          snippet: clip(r.content),
          content: text(r.content),
        })),
      );
    },
  },
];

export const providerSpec = (kind: string) => PROVIDERS.find((p) => p.kind === kind);

/** The API hosts the provider egress must allow: those of providers switched on somewhere. */
export function hostsFor(kinds: string[]): string[] {
  return [...new Set(kinds.flatMap((k) => providerSpec(k)?.hosts ?? []))].sort();
}

/** Tests point every provider at a fake server: SEARCH_PROVIDER_BASE_URL/<kind>. Never set in production. */
function baseFor(kind: string) {
  const fake = process.env.SEARCH_PROVIDER_BASE_URL;
  return (origin: string) => (fake ? `${fake.replace(/\/$/, "")}/${kind}` : origin);
}

let proxyAgent: ProxyAgent | null = null;
/** fetch through the provider egress when SEARCH_PROVIDER_PROXY is set (compose), else direct. */
function providerFetch(): Fetch {
  const proxy = process.env.SEARCH_PROVIDER_PROXY;
  if (!proxy) return fetch;
  proxyAgent ??= new ProxyAgent(proxy);
  const agent = proxyAgent;
  return ((url: string, init?: RequestInit) =>
    undiciFetch(url, { ...(init as any), dispatcher: agent })) as unknown as Fetch;
}

let lastSync = 0;
let lastHosts = "";
/**
 * Keep the provider egress allow-list equal to the API hosts of the providers switched on in any workspace (no-op
 * without SEARCH_PROVIDER_EGRESS_CONTROL). Called after settings change (force) and before calls (at most once a
 * minute).
 */
export async function syncProviderEgress(force = false): Promise<void> {
  const control = process.env.SEARCH_PROVIDER_EGRESS_CONTROL;
  if (!control || (!force && Date.now() - lastSync < 60_000)) return;
  lastSync = Date.now();
  const r = await db().execute<{ kind: string }>(sql`select kind from enabled_search_provider_kinds()`);
  const allow = hostsFor(r.rows.map((x) => x.kind));
  if (!force && allow.join(",") === lastHosts) return;
  const res = await fetch(`${control.replace(/\/$/, "")}/__desk`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      authorization: `Bearer ${process.env.SEARCH_PROVIDER_EGRESS_TOKEN ?? ""}`,
    },
    body: JSON.stringify({ ip: "caller", allow }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) throw new Error(`provider egress refused the allow-list (${res.status})`);
  lastHosts = allow.join(",");
  log.info("provider egress allow-list", { tenant_id: "-", hosts: allow.length });
}

export const SEARCH_RESULT_LIMIT = 8;

export interface ConfiguredProvider {
  kind: string;
  name: string;
  enabled: boolean;
  position: number;
  acknowledged: boolean;
  lastTestAt: Date | null;
  lastTestOk: boolean | null;
  lastTestError: string | null;
}

/** Usable here: switched on, and on-prem acknowledged (queries go to that company). */
export const usable = (p: { enabled: boolean; acknowledged: boolean }) =>
  p.enabled && (loadConfig().mode === "saas" || p.acknowledged);

export async function listProviders(tenantId: string): Promise<ConfiguredProvider[]> {
  const rows = await withTenant(db(), tenantId, (tx) =>
    tx
      .select()
      .from(searchProviders)
      .where(eq(searchProviders.tenantId, tenantId))
      .orderBy(asc(searchProviders.position), asc(searchProviders.kind)),
  );
  return rows.map((r) => ({
    kind: r.kind,
    name: providerSpec(r.kind)?.name ?? r.kind,
    enabled: r.enabled,
    position: r.position,
    acknowledged: r.acknowledged,
    lastTestAt: r.lastTestAt,
    lastTestOk: r.lastTestOk,
    lastTestError: r.lastTestError,
  }));
}

export async function saveProvider(
  tenantId: string,
  kind: string,
  p: { key?: string; enabled?: boolean; acknowledged?: boolean },
): Promise<void> {
  const secret = loadConfig().appSecret;
  await withTenant(db(), tenantId, async (tx) => {
    const [cur] = await tx
      .select()
      .from(searchProviders)
      .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind)));
    if (!cur) {
      if (!p.key) throw new Error("key needed");
      const [{ n } = { n: 0 }] = await tx
        .select({ n: sql<number>`coalesce(max(${searchProviders.position}) + 1, 0)::int` })
        .from(searchProviders)
        .where(eq(searchProviders.tenantId, tenantId));
      await tx.insert(searchProviders).values({
        tenantId,
        kind,
        keyEnc: encryptSecret(p.key, secret),
        enabled: p.enabled ?? false,
        acknowledged: p.acknowledged ?? false,
        position: n,
      });
      return;
    }
    await tx
      .update(searchProviders)
      .set({
        ...(p.key
          ? { keyEnc: encryptSecret(p.key, secret), lastTestOk: null, lastTestError: null, lastTestAt: null }
          : {}),
        ...(p.enabled !== undefined ? { enabled: p.enabled } : {}),
        ...(p.acknowledged !== undefined ? { acknowledged: p.acknowledged } : {}),
        updatedAt: new Date(),
      })
      .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind)));
  });
}

export async function removeProvider(tenantId: string, kind: string): Promise<boolean> {
  const r = await withTenant(db(), tenantId, (tx) =>
    tx
      .delete(searchProviders)
      .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind)))
      .returning({ kind: searchProviders.kind }),
  );
  return r.length > 0;
}

export async function reorderProviders(tenantId: string, order: string[]): Promise<void> {
  await withTenant(db(), tenantId, async (tx) => {
    for (const [i, kind] of order.entries()) {
      await tx
        .update(searchProviders)
        .set({ position: i })
        .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind)));
    }
  });
}

async function keyOf(tenantId: string, kind: string): Promise<string | null> {
  const [r] = await withTenant(db(), tenantId, (tx) =>
    tx
      .select({ k: searchProviders.keyEnc })
      .from(searchProviders)
      .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind))),
  );
  return r ? decryptSecret(r.k, loadConfig().appSecret) : null;
}

/** Test button: one small search; the outcome is kept on the row (no query text stored). */
export async function testProvider(
  tenantId: string,
  kind: string,
): Promise<{ ok: boolean; results: number; error?: string }> {
  const spec = providerSpec(kind);
  const key = await keyOf(tenantId, kind);
  if (!spec || !key) return { ok: false, results: 0, error: "Not set up" };
  let out: { ok: boolean; results: number; error?: string };
  try {
    await syncProviderEgress(true).catch(() => {});
    const rows = await spec.search(key, "weather", { limit: 3, fetch: providerFetch(), base: baseFor(kind) });
    out =
      rows.length > 0 ? { ok: true, results: rows.length } : { ok: false, results: 0, error: "No results came back" };
  } catch (e) {
    out = { ok: false, results: 0, error: (e as Error).message.slice(0, 200) };
  }
  await withTenant(db(), tenantId, (tx) =>
    tx
      .update(searchProviders)
      .set({ lastTestAt: new Date(), lastTestOk: out.ok, lastTestError: out.error ?? null })
      .where(and(eq(searchProviders.tenantId, tenantId), eq(searchProviders.kind, kind))),
  );
  return out;
}

export interface SearchChain {
  /** What the chain has to search with (providers in order, then SearXNG). */
  available: boolean;
  search(query: string, opts?: SearchOptions): Promise<ProviderResult[]>;
  /** Calls per service, for the activity log: {exa: 2, searxng: 1}. Failed calls count too. */
  calls: Record<string, number>;
  /** Calls that failed, per service. */
  failures: Record<string, number>;
}

/**
 * The workspace's search: its usable providers by position, each tried in turn (the first that answers with results
 * wins), then SearXNG when there is one. Keys are decrypted once per question and never leave this object.
 */
export async function searchChain(
  tenantId: string,
  searxng: ((q: string, opts?: SearchOptions) => Promise<SearchResult[]>) | null,
  o: { fetch?: Fetch } = {},
): Promise<SearchChain> {
  const rows = (await listProviders(tenantId)).filter(usable);
  const keys = new Map<string, string>();
  for (const r of rows) {
    const k = await keyOf(tenantId, r.kind).catch(() => null);
    if (k && providerSpec(r.kind)) keys.set(r.kind, k);
  }
  if (keys.size > 0)
    await syncProviderEgress().catch((e) =>
      log.warn("provider egress sync failed", { tenant_id: tenantId, error: (e as Error).message }),
    );
  const f = o.fetch ?? providerFetch();
  const calls: Record<string, number> = {};
  const failures: Record<string, number> = {};
  const bump = (m: Record<string, number>, k: string) => {
    m[k] = (m[k] ?? 0) + 1;
  };
  return {
    available: keys.size > 0 || !!searxng,
    calls,
    failures,
    async search(query, opts) {
      let last: Error | null = null;
      for (const [kind, key] of keys) {
        const spec = providerSpec(kind) as ProviderSpec;
        bump(calls, kind);
        try {
          const rows = await spec.search(key, query.slice(0, 400), {
            limit: SEARCH_RESULT_LIMIT,
            fetch: f,
            base: baseFor(kind),
          });
          if (rows.length > 0) return rows;
        } catch (e) {
          bump(failures, kind);
          last = e as Error;
        }
      }
      if (searxng) {
        bump(calls, "searxng");
        try {
          return await searxng(query, opts);
        } catch (e) {
          bump(failures, "searxng");
          throw e;
        }
      }
      if (last) throw new WebSearchError(`Web search failed (${last.message.slice(0, 120)})`);
      return [];
    },
  };
}
