/**
 * Site allow-list matching and checks, shared by the egress proxy and the web app (no imports, so both can load it).
 *
 * An allow-list entry is a host name ("example.com"), a wildcard for its subdomains ("*.example.com", which also
 * matches example.com itself) or, on an install with "allow internal" ticked, an IPv4 address or a one-word
 * intranet name. Lists have no length limit. A hosted-trial computer may open public hosts only. That is checked
 * twice: when an admin saves the list (siteProblem, by name) and when the desktop connects (the egress proxy resolves
 * the name, refuses private, link-local and loopback answers, and then connects to the address it checked, so a name
 * that changes its answer between the check and the connection (DNS rebinding) still cannot reach inside).
 */
const HOST = /^[a-z0-9.-]{1,253}$/;
const SITE = /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/;
const IPV4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/**
 * Chrome's own background services (component updater, safe browsing lists, model downloads, variations): requests a
 * page or the bot never made. The desk browser turns them off (start.sh, policies), and the egress proxy refuses
 * any that still come without recording them, so they never become a step, a "download refused" line or a link chip.
 * Found live 18 Dec: every session began with "Download refused" from edgedl.me.gvt1.com (diffgen-puffin).
 */
const BROWSER_SERVICE = [
  /(^|\.)gvt1\.com$/,
  /(^|\.)gvt2\.com$/,
  /(^|\.)gvt3\.com$/,
  /^update\.googleapis\.com$/,
  /^clients2\.google\.com$/,
  /^clientservices\.googleapis\.com$/,
  /^safebrowsing(\.googleapis)?\.com$/,
  /^safebrowsing\.google\.com$/,
  /^sb-ssl\.google\.com$/,
  /^optimizationguide-pa\.googleapis\.com$/,
  /^content-autofill\.googleapis\.com$/,
];
export function isBrowserService(host: string): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  return BROWSER_SERVICE.some((re) => re.test(h));
}

/** "example.com" matches only itself; "*.example.com" matches its subdomains and itself. */
export function hostAllowed(host: string, allow: string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!HOST.test(h)) return false;
  return allow.some((a) => {
    const p = a.toLowerCase().trim();
    if (p.startsWith("*.")) return h === p.slice(2) || h.endsWith(p.slice(1));
    return h === p;
  });
}

/** Name endings that only mean something inside an office network (never a public site). */
const INTERNAL_SUFFIXES = [
  ".local",
  ".localhost",
  ".internal",
  ".intranet",
  ".lan",
  ".home",
  ".corp",
  ".private",
  ".test",
  ".invalid",
  ".example",
  ".arpa",
];

/** Our own services: a desktop never opens them, in either mode (DESK_INFRA_HOSTS adds more, comma-separated). */
export const INFRA_HOSTS = [
  "inferazo.com",
  "*.inferazo.com",
  "localhost",
  "desk-egress",
  "desk-proxy",
  "web",
  "worker",
  "postgres",
  "qdrant",
  "docker-proxy",
  "host.docker.internal",
  "metadata.google.internal",
];

export function isPrivateIpv4(ip: string): boolean {
  const m = IPV4.exec(ip);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 0 ||
    a === 10 ||
    a === 127 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 192 && b === 0) ||
    (a === 198 && (b === 18 || b === 19)) ||
    a >= 224
  );
}

/** Addresses no desktop reaches even when internal sites are allowed: loopback, link-local (cloud metadata), any. */
export function isNeverAddress(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, "");
  const m = IPV4.exec(v);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
  }
  return v === "::" || v === "::1" || /^(fe8|fe9|fea|feb|ff)/.test(v);
}

export function isInternalName(host: string): boolean {
  const h = host.toLowerCase().replace(/^\*\./, "");
  if (!h.includes(".")) return true;
  return INTERNAL_SUFFIXES.some((s) => h.endsWith(s));
}

/** The entry names one of our own services (or a host under one, or a wildcard over one). */
export function isInfraHost(site: string, extra: string[] = []): boolean {
  const h = site.toLowerCase().replace(/^\*\./, "");
  const list = [...INFRA_HOSTS, ...extra.map((x) => x.trim().toLowerCase()).filter(Boolean)];
  if (hostAllowed(h, list)) return true;
  // "*.com" would cover inferazo.com: a wildcard whose domain contains one of ours is refused too.
  return site.startsWith("*.") && list.some((p) => hostAllowed(p.replace(/^\*\./, ""), [`*.${h}`]));
}

export interface SiteRules {
  /** Inferazo Cloud: public hosts only. */
  publicOnly: boolean;
  /** On an install: internal names and private addresses allowed ("Allow internal sites" ticked). */
  allowInternal?: boolean;
  /** More of our own hosts (DESK_INFRA_HOSTS). */
  infraHosts?: string[];
}

/** Why an allow-list entry cannot be saved, or null when it can. */
export function siteProblem(raw: string, r: SiteRules): string | null {
  const s = raw.trim().toLowerCase().replace(/\.$/, "");
  const internalOk = !r.publicOnly && !!r.allowInternal;
  const ip = IPV4.exec(s);
  if (ip) {
    if (ip.slice(1).some((p) => Number(p) > 255)) return "is not an address";
    if (isNeverAddress(s)) return "is a loopback or link-local address";
    if (isPrivateIpv4(s) && !internalOk) {
      return r.publicOnly
        ? "is a private address (app.inferazo.com opens public sites only)"
        : 'is a private address (tick "Allow internal sites" first)';
    }
    return null;
  }
  if (s.startsWith("*.") && !s.slice(2).includes(".")) return "is too wide (a wildcard needs a domain: *.example.com)";
  if (!SITE.test(s) && !(internalOk && /^[a-z0-9-]{1,63}$/.test(s))) return "is not a site name";
  if (isInfraHost(s, r.infraHosts)) return "is one of our own services";
  if (isInternalName(s) && !internalOk) {
    return r.publicOnly
      ? "is an internal name (app.inferazo.com opens public sites only)"
      : 'is an internal name (tick "Allow internal sites" first)';
  }
  return null;
}

/**
 * Which sites a desktop may open (the web app's sitePolicy, the egress proxy's per-desktop record):
 *
 *   open    the open web (as Grok Bot's computer): any public host, minus the deny list, our own services, internal
 *           names (unless internal is on) and, at connect time, private/loopback/link-local/metadata addresses. The
 *           Inferazo Cloud is always open; an install is open unless its admin chose a list (sites: "list").
 *   list    only the allow-list (the older Ask → Computers behaviour, kept for installs that set one).
 *
 * The demo portal (demo.inferazo.test) is served by the egress proxy itself and is always reachable.
 */
export interface SitePolicy {
  open: boolean;
  allow: string[];
  deny: string[];
  /** Internal names and private addresses (an install's "Allow internal sites"; never in the trial). */
  internal: boolean;
  /** More of our own hosts (DESK_INFRA_HOSTS, the app's own host). */
  infraHosts?: string[];
}

export type HostVerdict = "allowed" | "denied" | "infra" | "internal" | "not_listed" | "bad";

/** By name only (addresses are checked again when the desktop connects): may a desktop under this policy open host? */
export function classifyHost(host: string, p: SitePolicy): HostVerdict {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!HOST.test(h)) return "bad";
  if (isInfraHost(h, p.infraHosts)) return "infra";
  const ip = IPV4.exec(h);
  if (ip && isNeverAddress(h)) return "internal";
  if (!p.open) return hostAllowed(h, p.allow) ? "allowed" : "not_listed";
  if (hostAllowed(h, p.deny)) return "denied";
  if (!p.internal && (ip ? isPrivateIpv4(h) : isInternalName(h))) return "internal";
  return "allowed";
}

export function policyAllows(host: string, p: SitePolicy): boolean {
  return classifyHost(host, p) === "allowed";
}

/** Why a deny-list entry cannot be saved, or null (any site name or *.wildcard; addresses too). */
export function denyProblem(raw: string): string | null {
  const s = raw.trim().toLowerCase().replace(/\.$/, "");
  if (IPV4.test(s)) return null;
  if (s.startsWith("*.") && !s.slice(2).includes(".")) return "is too wide (a wildcard needs a domain: *.example.com)";
  if (!SITE.test(s) && !/^[a-z0-9-]{1,63}$/.test(s)) return "is not a site name";
  return null;
}

/** An allow-list as typed (newlines, commas or spaces; pasted addresses keep only their host), de-duplicated. */
export function parseAllow(raw: unknown): string[] {
  const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,]+/);
  return [
    ...new Set(
      items
        .map((x) =>
          x
            .trim()
            .toLowerCase()
            .replace(/^[a-z]+:\/\//, "")
            .replace(/[/:?#].*$/, "")
            .replace(/\.$/, ""),
        )
        .filter(Boolean),
    ),
  ];
}

/** Private, local, link-local, CGNAT, multicast and reserved addresses (v4, v6 and v4-mapped v6). */
export function isPrivateAddress(ip: string): boolean {
  if (IPV4.test(ip)) return isPrivateIpv4(ip);
  const v = ip.toLowerCase();
  if (v === "::" || v === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped?.[1]) return isPrivateAddress(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}
