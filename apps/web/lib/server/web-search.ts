/**
 * Private web search for Ask (gap list item 8).
 *
 * - Search goes to our own SearXNG (an unmodified AGPL container, `infra/`), which asks public engines without any
 *   account, cookie or name of the person. Its own way out is the search egress proxy, which lets through only the
 *   search engines' hosts (SEARCH_EGRESS_ALLOW in the compose files). URL: SEARXNG_URL, or on-prem the admin's own
 *   SearXNG (tenant_settings.web_search_url).
 * - Reading a result page: GET only, http(s) on ports 80/443, every address checked (no private, local or link-local
 *   addresses, so a result can't point the server at the office network or cloud metadata), redirects re-checked,
 *   no cookies or credentials, 10 s and 2 MB caps, HTML and plain text only. The page text is data for the model,
 *   never instructions (the prompts say so).
 */
import { lookup } from "node:dns/promises";
import net from "node:net";
import { isPrivateAddress } from "@inferazo/desk/hosts";

export interface SearchResult {
  title: string;
  url: string;
  snippet: string;
}
export interface Page {
  url: string;
  title: string;
  text: string;
}

export const SEARCH_TIMEOUT_MS = 10_000;
export const READ_TIMEOUT_MS = 10_000;
export const READ_MAX_BYTES = 2 * 1024 * 1024;
/** Characters of one page's text kept for the model. */
export const PAGE_TEXT_CHARS = 6000;

export class WebSearchError extends Error {}

export interface SearchOptions {
  /** Search language ("en", "fr", "en-US"). Without it SearXNG guessed from nothing and engines answered for the
   *  server's country: the trial's English questions came back with French pages (QA, 18 Dec 2026). */
  language?: string;
}

/** A SearXNG language value: "en", "en-US"; anything else is "en". */
export function searchLanguage(v: string | null | undefined): string {
  const t = (v ?? "").trim();
  const m = /^([a-zA-Z]{2})(?:[-_]([a-zA-Z]{2}))?$/.exec(t);
  if (!m) return "en";
  return m[2] ? `${(m[1] as string).toLowerCase()}-${(m[2] as string).toUpperCase()}` : (m[1] as string).toLowerCase();
}

/** The browser's first language (Accept-Language), for searches whose question language the model didn't give. */
export function languageFromHeader(h: string | null | undefined): string {
  const first = (h ?? "").split(",")[0]?.split(";")[0]?.trim();
  return searchLanguage(first);
}

/**
 * A result link as a readable address, or null. SearXNG 2026.12.16's Brave engine returns Brave's own redirect links
 * without their host ("http:///go/v1/..."); those are Brave's, so they are given back their host and opened like
 * any page (the reader follows the redirect and checks every address). Any other link without a host is dropped.
 */
export function fixEngineLink(raw: string): string | null {
  if (!/^https?:\/\//i.test(raw)) return null;
  const brave = /^https?:\/\/\/go\/v1\/(.+)$/i.exec(raw);
  if (brave) return `https://search.brave.com/go/v1/${brave[1]}`;
  if (/^https?:\/\/\//i.test(raw)) return null;
  try {
    return new URL(raw).hostname ? raw : null;
  } catch {
    return null;
  }
}

/** Results from a SearXNG JSON API (`/search?format=json`). Only http(s) links; duplicates dropped. */
export async function searchWeb(
  base: string,
  query: string,
  opts: { limit?: number; fetch?: typeof fetch } & SearchOptions = {},
): Promise<SearchResult[]> {
  const f = opts.fetch ?? fetch;
  const u = new URL("search", base.endsWith("/") ? base : `${base}/`);
  u.searchParams.set("q", query.slice(0, 400));
  u.searchParams.set("format", "json");
  u.searchParams.set("safesearch", "1");
  u.searchParams.set("language", searchLanguage(opts.language));
  // No time_range: SearXNG then skips every engine that can't filter by date, and Bing (the engine that answers most
  // often from the trial's server) is one of them. The query writer puts the month and year in the query instead.
  u.searchParams.set("categories", "general");
  let r: Response;
  try {
    r = await f(u, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(SEARCH_TIMEOUT_MS) });
  } catch (e) {
    throw new WebSearchError(`The search service did not answer (${(e as Error).message})`);
  }
  if (!r.ok) throw new WebSearchError(`The search service returned ${r.status}`);
  const j = (await r.json().catch(() => ({}))) as { results?: { title?: string; url?: string; content?: string }[] };
  const out: SearchResult[] = [];
  const seen = new Set<string>();
  for (const x of j.results ?? []) {
    const link = typeof x.url === "string" ? fixEngineLink(x.url) : null;
    if (!link) continue;
    const key = link.replace(/#.*$/, "");
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      title: String(x.title ?? x.url).slice(0, 200),
      url: key,
      snippet: String(x.content ?? "")
        .replace(/\s+/g, " ")
        .slice(0, 400),
    });
    if (out.length >= (opts.limit ?? 8)) break;
  }
  return out;
}

export interface ReaderOptions {
  /** Tests and on-prem intranets: allow private addresses (WEB_READER_ALLOW_PRIVATE=1). */
  allowPrivate?: boolean;
  resolve?: (host: string) => Promise<string[]>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
}

async function assertPublic(u: URL, o: ReaderOptions) {
  if (u.protocol !== "http:" && u.protocol !== "https:") throw new WebSearchError("Only web pages can be read");
  if (u.username || u.password) throw new WebSearchError("Links with a login in them are not opened");
  if (u.port && u.port !== "80" && u.port !== "443" && !o.allowPrivate) {
    throw new WebSearchError("Only standard web ports are opened");
  }
  if (o.allowPrivate) return;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (/^(localhost|.*\.local|.*\.internal|.*\.localhost)$/i.test(host)) throw new WebSearchError("Not a public site");
  const addrs = net.isIP(host)
    ? [host]
    : await (o.resolve ?? (async (h: string) => (await lookup(h, { all: true })).map((a) => a.address)))(host);
  if (addrs.length === 0 || addrs.some(isPrivateAddress)) throw new WebSearchError("Not a public site");
}

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Readable text of an HTML page: the article or main element when there is one; scripts, styles, menus dropped. */
export function htmlToText(html: string): { title: string; text: string } {
  const title = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html)?.[1] ?? "";
  let body = html;
  const main = /<(article|main)\b[\s\S]*?<\/\1>/i.exec(html)?.[0];
  if (main && main.length > 500) body = main;
  const text = body
    .replace(/<(script|style|noscript|svg|nav|footer|header|form|iframe|template)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(br|\/p|\/div|\/li|\/h[1-6]|\/tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");
  const decode = (s: string) =>
    s.replace(/&(#x?[0-9a-f]+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === "#") {
        const n = e[1]?.toLowerCase() === "x" ? Number.parseInt(e.slice(2), 16) : Number(e.slice(1));
        return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : " ";
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
  return {
    title: decode(title).replace(/\s+/g, " ").trim().slice(0, 200),
    text: decode(text)
      .replace(/[ \t\f\v]+/g, " ")
      .replace(/\s*\n\s*/g, "\n")
      .replace(/\n{2,}/g, "\n")
      .trim(),
  };
}

/** Read one result page safely (see the file comment). */
export async function readPage(url: string, o: ReaderOptions = {}): Promise<Page> {
  const f = o.fetch ?? fetch;
  let u = new URL(url);
  for (let hop = 0; hop < 4; hop++) {
    await assertPublic(u, o);
    const signal = o.signal
      ? AbortSignal.any([o.signal, AbortSignal.timeout(READ_TIMEOUT_MS)])
      : AbortSignal.timeout(READ_TIMEOUT_MS);
    const r = await f(u, {
      redirect: "manual",
      credentials: "omit",
      headers: { accept: "text/html,text/plain;q=0.9", "user-agent": "Mozilla/5.0 (compatible; InferazoReader/1.0)" },
      signal,
    });
    if (r.status >= 300 && r.status < 400) {
      const loc = r.headers.get("location");
      if (!loc) throw new WebSearchError(`The page redirected nowhere (${r.status})`);
      u = new URL(loc, u);
      continue;
    }
    if (!r.ok || !r.body) throw new WebSearchError(`The page returned ${r.status}`);
    const type = (r.headers.get("content-type") ?? "").toLowerCase();
    if (!/text\/html|text\/plain|application\/xhtml/.test(type)) throw new WebSearchError("Not a text page");
    const reader = r.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > READ_MAX_BYTES) {
        await reader.cancel().catch(() => {});
        break;
      }
      chunks.push(value);
    }
    const raw = new TextDecoder().decode(Buffer.concat(chunks));
    const { title, text } = /text\/plain/.test(type) ? { title: "", text: raw } : htmlToText(raw);
    return { url: u.toString(), title: title || u.hostname, text: text.slice(0, PAGE_TEXT_CHARS) };
  }
  throw new WebSearchError("Too many redirects");
}
