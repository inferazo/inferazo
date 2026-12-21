import { randomUUID } from "node:crypto";
import { basicAuth, checkAppUrl, needString } from "./fields";

/**
 * Shared pieces of the WebDAV family (CalDAV calendars, CardDAV contacts, WebDAV files): one HTTP client with Basic
 * auth, a small XML reader for 207 Multi-Status answers, and minimal iCalendar / vCard reading and writing.
 *
 * No XML library: the answers we read are WebDAV multistatus bodies (RFC 4918), so a small tolerant reader is enough
 * and keeps the gateway free of another dependency. Namespace prefixes (d:, D:, cal:, card:, none) are dropped and
 * elements are matched by local name; DOCTYPEs and entities other than the five XML ones and numeric references are
 * not expanded (nothing can expand into something large).
 */

// ---------------------------------------------------------------------------------------------------------------
// XML

export interface XNode {
  /** Local name, prefix dropped (e.g. "response", "calendar-data"). */
  name: string;
  /** Attributes by local name (e.g. name="VEVENT" on a CalDAV comp). */
  attrs: Record<string, string>;
  children: XNode[];
  text: string;
}

const ENT: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function xmlDecode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const n = e[1] === "x" || e[1] === "X" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
    }
    return ENT[e.toLowerCase()] ?? m;
  });
}

export function xmlEscape(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

const local = (qname: string) => qname.slice(qname.indexOf(":") + 1);

/** Parses an XML document into a tree of local names and text. Throws on badly nested tags. */
export function parseXml(xml: string): XNode {
  const root: XNode = { name: "#root", attrs: {}, children: [], text: "" };
  const stack: XNode[] = [root];
  const re =
    /<!\[CDATA\[([\s\S]*?)\]\]>|<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!DOCTYPE[^>]*>|<(\/?)([^\s/>!?]+)([^>]*?)(\/?)>|([^<]+)/gi;
  for (let m = re.exec(xml); m; m = re.exec(xml)) {
    const top = stack[stack.length - 1]!;
    if (m[1] !== undefined) top.text += m[1];
    else if (m[6] !== undefined) top.text += xmlDecode(m[6]);
    else if (m[3]) {
      const name = local(m[3]);
      if (m[2]) {
        if (top.name !== name || stack.length === 1) throw new Error(`Bad XML from the server near </${m[3]}>`);
        stack.pop();
      } else {
        const attrs: Record<string, string> = {};
        for (const a of (m[4] ?? "").matchAll(/([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g))
          if (!a[1]!.startsWith("xmlns")) attrs[local(a[1]!)] = xmlDecode(a[3] ?? a[4] ?? "");
        const node: XNode = { name, attrs, children: [], text: "" };
        top.children.push(node);
        if (!m[5]) stack.push(node);
      }
    }
  }
  if (stack.length !== 1) throw new Error("Bad XML from the server (unclosed tags)");
  return root;
}

export const child = (n: XNode | undefined, name: string) => n?.children.find((c) => c.name === name);
export const childText = (n: XNode | undefined, name: string) => child(n, name)?.text.trim() ?? "";
export function find(n: XNode, name: string): XNode | undefined {
  for (const c of n.children) {
    if (c.name === name) return c;
    const f = find(c, name);
    if (f) return f;
  }
  return undefined;
}

export interface DavResponse {
  href: string;
  /** Properties that came back with a 2xx status, by local name. */
  props: Map<string, XNode>;
}

/** The responses of a 207 Multi-Status body, each with its found (2xx) properties. */
export function multistatus(xml: string): DavResponse[] {
  const ms = find(parseXml(xml), "multistatus");
  if (!ms) throw new Error("The server did not answer with a WebDAV multistatus");
  const out: DavResponse[] = [];
  for (const r of ms.children.filter((c) => c.name === "response")) {
    const props = new Map<string, XNode>();
    for (const ps of r.children.filter((c) => c.name === "propstat")) {
      const status = childText(ps, "status");
      if (status && !/\s2\d\d\b/.test(status)) continue;
      for (const p of child(ps, "prop")?.children ?? []) props.set(p.name, p);
    }
    out.push({ href: childText(r, "href"), props });
  }
  return out;
}

export const propText = (r: DavResponse, name: string) => r.props.get(name)?.text.trim() ?? "";
/** The href inside a property such as current-user-principal or calendar-home-set. */
export const propHref = (r: DavResponse | undefined, name: string) => (r ? childText(r.props.get(name), "href") : "");
export const hasType = (r: DavResponse, type: string) =>
  Boolean(r.props.get("resourcetype")?.children.some((c) => c.name === type));

// ---------------------------------------------------------------------------------------------------------------
// HTTP

export interface DavDeps {
  config: Record<string, unknown>;
  secrets: Record<string, unknown>;
  mode: "saas" | "onprem";
  env: Record<string, string | undefined>;
  fetchFn: typeof fetch;
}

export interface DavReply {
  status: number;
  text: string;
  bytes?: Buffer;
  etag: string;
  contentType: string;
}

/**
 * A WebDAV client for one connector: Basic auth with the app password, no redirects followed, and the address
 * checked again before every call (on Inferazo Cloud a host can't later be pointed at a private address).
 */
export class DavClient {
  readonly base: URL;
  private readonly auth: string;

  constructor(private readonly d: DavDeps) {
    const url = needString(d.config, "url", "The address");
    this.base = new URL(url);
    this.auth = basicAuth(
      needString(d.config, "username", "The user name"),
      needString(d.secrets, "password", "The app password"),
    );
  }

  /** An href or URL from the server, as an absolute URL on the same server; anything else is refused. */
  resolve(href: string): URL {
    const u = new URL(href, this.base);
    if (u.origin !== this.base.origin) throw new Error("The server pointed outside its own address");
    u.hash = "";
    u.search = "";
    return u;
  }

  async request(
    method: string,
    url: URL,
    o: {
      depth?: "0" | "1";
      body?: string | Uint8Array;
      type?: string;
      headers?: Record<string, string>;
      bytes?: boolean;
    } = {},
  ): Promise<DavReply> {
    if (url.origin !== this.base.origin) throw new Error("Refused: outside the connector's server");
    await checkAppUrl(url.toString(), { mode: this.d.mode, env: this.d.env });
    const res = await this.d.fetchFn(url, {
      method,
      headers: {
        authorization: this.auth,
        ...(o.depth ? { depth: o.depth } : {}),
        ...(o.body !== undefined ? { "content-type": o.type ?? 'application/xml; charset="utf-8"' } : {}),
        ...(o.headers ?? {}),
      },
      body: o.body as BodyInit | undefined,
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
    });
    const etag = res.headers.get("etag") ?? "";
    const contentType = res.headers.get("content-type") ?? "";
    if (o.bytes && res.ok) {
      return { status: res.status, text: "", bytes: Buffer.from(await res.arrayBuffer()), etag, contentType };
    }
    const text = await res.text().catch(() => "");
    if (res.ok) return { status: res.status, text, etag, contentType };
    const host = url.host;
    if (res.status === 401) throw new Error(`HTTP 401 from ${host}: the user name or app password was refused`);
    if (res.status === 403) throw new Error(`HTTP 403 from ${host}: this account may not do that`);
    if (res.status === 404) throw new Error(`HTTP 404 from ${host}: not found`);
    if (res.status === 412)
      throw new Error(`HTTP 412 from ${host}: it changed meanwhile or already exists; read it again first`);
    if (res.status >= 300 && res.status < 400)
      throw new Error(`HTTP ${res.status} from ${host}: it redirects elsewhere; give the final address`);
    const why = text
      .replace(/<[^>]+>/g, " ")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 200);
    throw new Error(`HTTP ${res.status} from ${host}${why ? `: ${why}` : ""}`);
  }

  async propfind(url: URL, depth: "0" | "1", props: string): Promise<DavResponse[]> {
    const body = `<?xml version="1.0" encoding="utf-8"?><d:propfind xmlns:d="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:card="urn:ietf:params:xml:ns:carddav" xmlns:oc="http://owncloud.org/ns"><d:prop>${props}</d:prop></d:propfind>`;
    return multistatus((await this.request("PROPFIND", url, { depth, body })).text);
  }

  async report(url: URL, body: string): Promise<DavResponse[]> {
    return multistatus((await this.request("REPORT", url, { depth: "1", body })).text);
  }

  /**
   * The collection to work in: the configured address when it is one of `type` (calendar / addressbook), else found
   * through current-user-principal → <homeSet> → the first collection of that type (`accept` filters it).
   */
  async discover(type: string, homeSet: string, accept: (r: DavResponse) => boolean = () => true): Promise<URL> {
    const here = await this.propfind(this.base, "0", "<d:resourcetype/><d:current-user-principal/>");
    const self = here[0];
    if (self && hasType(self, type)) return withSlash(this.base);
    const principal = propHref(self, "current-user-principal");
    let home = "";
    if (principal) {
      const p = await this.propfind(this.resolve(principal), "0", `<${homeSet}/>`);
      home = propHref(p[0], homeSet.slice(homeSet.indexOf(":") + 1));
    }
    // No principal or home set: the address itself may be the home (a list of calendars or address books).
    const homeUrl = withSlash(this.resolve(home || this.base.toString()));
    const list = await this.propfind(
      homeUrl,
      "1",
      "<d:resourcetype/><d:displayname/><c:supported-calendar-component-set/>",
    );
    const found = list.find((r) => hasType(r, type) && accept(r));
    if (!found) throw new Error(`No ${type} found at this address: give the ${type}'s own address`);
    return withSlash(this.resolve(found.href));
  }
}

export function withSlash(u: URL): URL {
  const c = new URL(u);
  if (!c.pathname.endsWith("/")) c.pathname += "/";
  return c;
}

export const newName = (ext: string) => `${randomUUID()}.${ext}`;

// ---------------------------------------------------------------------------------------------------------------
// iCalendar / vCard (RFC 5545 / 6350): content lines, folding and text escaping

export interface ContentLine {
  name: string;
  params: Record<string, string>;
  value: string;
}

/** Unfolds and splits a calendar or card body into its content lines (names upper-cased). */
export function contentLines(text: string): ContentLine[] {
  const unfolded = text.replace(/\r?\n[ \t]/g, "");
  const out: ContentLine[] = [];
  for (const line of unfolded.split(/\r?\n/)) {
    if (!line.trim()) continue;
    // The value starts at the first colon not inside a quoted parameter value.
    let q = false;
    let at = -1;
    for (let i = 0; i < line.length; i++) {
      const ch = line[i];
      if (ch === '"') q = !q;
      else if (ch === ":" && !q) {
        at = i;
        break;
      }
    }
    if (at < 0) continue;
    const [rawName = "", ...params] = line.slice(0, at).split(";");
    const p: Record<string, string> = {};
    for (const x of params) {
      const eq = x.indexOf("=");
      if (eq > 0) p[x.slice(0, eq).toUpperCase()] = x.slice(eq + 1).replace(/^"|"$/g, "");
      else p.TYPE = p.TYPE ? `${p.TYPE},${x}` : x; // vCard 2.1 style bare types
    }
    // Grouped vCard names (item1.EMAIL): keep the property name only.
    out.push({ name: rawName.slice(rawName.lastIndexOf(".") + 1).toUpperCase(), params: p, value: line.slice(at + 1) });
  }
  return out;
}

export function unescapeText(v: string): string {
  return v.replace(/\\([\\;,nN])/g, (_m, c: string) => (c === "n" || c === "N" ? "\n" : c));
}

export function escapeText(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/;/g, "\\;").replace(/,/g, "\\,").replace(/\r?\n/g, "\\n");
}

/** Folds a content line at 75 octets (continuation lines start with one space), never splitting a character. */
export function fold(line: string): string {
  const parts: string[] = [];
  let cur = "";
  let bytes = 0;
  for (const ch of line) {
    const n = Buffer.byteLength(ch, "utf8");
    const limit = parts.length ? 74 : 75;
    if (bytes + n > limit) {
      parts.push(cur);
      cur = "";
      bytes = 0;
    }
    cur += ch;
    bytes += n;
  }
  parts.push(cur);
  return parts.join("\r\n ");
}

/** Joins content lines into a body with CRLF line ends, folded. */
export function serialise(lines: string[]): string {
  return `${lines.map(fold).join("\r\n")}\r\n`;
}

/** The lines of the first component named `comp` (e.g. VEVENT), nested components left out. */
export function component(lines: ContentLine[], comp: string): ContentLine[] | null {
  const out: ContentLine[] = [];
  let depth = 0;
  let inside = false;
  for (const l of lines) {
    if (l.name === "BEGIN") {
      if (inside) depth++;
      else if (l.value.toUpperCase() === comp) {
        inside = true;
      }
    } else if (l.name === "END" && inside) {
      if (depth === 0 && l.value.toUpperCase() === comp) return out;
      depth--;
    } else if (inside && depth === 0) out.push(l);
  }
  return inside ? out : null;
}

// ---------------------------------------------------------------------------------------------------------------
// Times

/** Minutes east of UTC that `tz` is at the instant `ms`. */
function tzOffsetMinutes(ms: number, tz: string): number {
  const f = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const p = Object.fromEntries(f.formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  const asUtc = Date.UTC(+p.year!, +p.month! - 1, +p.day!, +p.hour!, +p.minute!, +p.second!);
  return Math.round((asUtc - ms) / 60_000);
}

/**
 * An iCalendar DATE or DATE-TIME as JSON: all-day dates stay "YYYY-MM-DD"; times become ISO 8601 UTC. A TZID the
 * system does not know, and floating times, are read as UTC.
 */
export function icalTime(l: ContentLine | undefined): { value: string; allDay: boolean } | null {
  if (!l) return null;
  const v = l.value.trim();
  const d = /^(\d{4})(\d{2})(\d{2})$/.exec(v);
  if (d || l.params.VALUE?.toUpperCase() === "DATE") {
    const m = d ?? /^(\d{4})(\d{2})(\d{2})/.exec(v);
    return m ? { value: `${m[1]}-${m[2]}-${m[3]}`, allDay: true } : null;
  }
  const t = /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})(Z?)$/.exec(v);
  if (!t) return null;
  const guess = Date.UTC(+t[1]!, +t[2]! - 1, +t[3]!, +t[4]!, +t[5]!, +t[6]!);
  let ms = guess;
  const tz = l.params.TZID;
  if (!t[7] && tz) {
    try {
      ms = guess - tzOffsetMinutes(guess, tz) * 60_000;
      ms = guess - tzOffsetMinutes(ms, tz) * 60_000; // again, for a time near a DST change
    } catch {
      ms = guess;
    }
  }
  return { value: new Date(ms).toISOString(), allDay: false };
}

/** ISO 8601 → iCalendar UTC DATE-TIME (20261218T100000Z). */
export function toIcalUtc(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error(`Not a time: ${iso}`);
  return d
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\.\d{3}/, "");
}
