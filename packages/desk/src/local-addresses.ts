import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import net from "node:net";

/**
 * "Allowed local addresses" (Settings → Permissions → Network, per person): addresses on the person's own network
 * that their bots may open, only through that person's connected computer (Inferazo Connect), and each time only
 * after the person approves it (the open_local_address tool always asks). Everything else private stays refused.
 *
 * Entries:
 *   nas.local              a name or IPv4 address; ports 80 and 443
 *   192.168.1.20:8080      a name or IPv4 address and one port
 *   192.168.1.0/24:8080    an IPv4 range; a port is required for ranges
 *
 * Never allowed, whatever the list says: loopback (127.x, ::1, localhost: the bot's computer has its own, so it
 * would not mean the person's computer anyway), link-local (169.254.x, cloud metadata), 0.x and multicast.
 *
 * The list is checked twice: by the egress proxy (by name and port; the server never resolves these names and never
 * dials them itself) and by the client on the person's computer, which keeps a copy the web app signed with a key
 * only the web app and that device know (see signLocalList), so nothing in between can add an entry.
 */
export interface LocalEntry {
  /** A lower-case name or IPv4 address, or null for a range. */
  host: string | null;
  /** IPv4 range: network address as a number, and prefix length. */
  cidr: { base: number; bits: number } | null;
  ports: number[];
  /** As typed, cleaned: what the person sees. */
  text: string;
}

export const LOCAL_LIST_MAX = 50;

const NAME = /^[a-z0-9]([a-z0-9-]{0,62})(\.[a-z0-9]([a-z0-9-]{0,62}))*$/;

const ip4num = (ip: string) => ip.split(".").reduce((n, p) => n * 256 + Number(p), 0);

function validIp4(ip: string): boolean {
  return net.isIPv4(ip);
}

/** Addresses never opened through the relay, even when listed. */
export function isNeverLocal(ip: string): boolean {
  const v = ip.toLowerCase().replace(/^::ffff:/, "");
  if (net.isIPv4(v)) {
    const [a, b] = v.split(".").map(Number) as [number, number];
    return a === 0 || a === 127 || (a === 169 && b === 254) || a >= 224;
  }
  return v === "::" || v === "::1" || /^(fe8|fe9|fea|feb|ff)/.test(v);
}

const NEVER_NAMES = ["localhost", "metadata.google.internal", "host.docker.internal"];

/** Parse one entry; a string is the reason it cannot be saved. */
export function parseLocalEntry(raw: string): LocalEntry | string {
  const s = raw
    .trim()
    .toLowerCase()
    .replace(/^[a-z]+:\/\//, "")
    .replace(/\/$/, "");
  if (!s) return "is empty";
  const m = /^(.+?)(?::(\d{1,5}))?$/.exec(s);
  if (!m?.[1]) return "is not an address";
  const where = m[1];
  const port = m[2] === undefined ? null : Number(m[2]);
  if (port !== null && (port < 1 || port > 65535)) return "has a port that is not 1-65535";
  const ports = port === null ? [80, 443] : [port];
  const range = /^(\d+\.\d+\.\d+\.\d+)\/(\d{1,2})$/.exec(where);
  if (range?.[1]) {
    const bits = Number(range[2]);
    if (!validIp4(range[1]) || bits < 8 || bits > 32) return "is not an IPv4 range (e.g. 192.168.1.0/24:8080)";
    if (port === null) return "is a range: add the port (e.g. 192.168.1.0/24:8080)";
    if (isNeverLocal(range[1])) return "is a loopback, link-local or multicast range";
    const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
    const base = (ip4num(range[1]) & mask) >>> 0;
    return { host: null, cidr: { base, bits }, ports, text: `${range[1]}/${bits}:${port}` };
  }
  if (where.includes("/")) return "is not an address (a range looks like 192.168.1.0/24:8080)";
  if (/^\d+\.\d+\.\d+\.\d+$/.test(where)) {
    if (!validIp4(where)) return "is not an address";
    if (isNeverLocal(where)) return "is a loopback, link-local or multicast address";
  } else {
    if (!NAME.test(where) || where.length > 253) return "is not a host name";
    if (NEVER_NAMES.includes(where) || where.endsWith(".localhost"))
      return "is the bot computer's own address (use your computer's network name or address)";
  }
  return { host: where, cidr: null, ports, text: port === null ? where : `${where}:${port}` };
}

/** Clean a list as saved: valid entries, de-duplicated, at most LOCAL_LIST_MAX; problems by entry. */
export function cleanLocalList(raw: unknown): { entries: string[]; problems: string[] } {
  const items = Array.isArray(raw) ? raw.map(String) : String(raw ?? "").split(/[\s,]+/);
  const entries: string[] = [];
  const problems: string[] = [];
  for (const it of items) {
    if (!it.trim()) continue;
    const e = parseLocalEntry(it);
    if (typeof e === "string") problems.push(`${it.trim().slice(0, 80)} ${e}`);
    else if (!entries.includes(e.text)) entries.push(e.text);
  }
  if (entries.length > LOCAL_LIST_MAX) problems.push(`At most ${LOCAL_LIST_MAX} local addresses`);
  return { entries: entries.slice(0, LOCAL_LIST_MAX), problems };
}

/** The entry that lets host:port through, or null. A range only matches an IPv4 address written as such. */
export function matchLocal(list: readonly string[], host: string, port: number): LocalEntry | null {
  const h = host
    .toLowerCase()
    .replace(/\.$/, "")
    .replace(/^\[|\]$/g, "");
  if (net.isIP(h) && isNeverLocal(h)) return null;
  for (const raw of list) {
    const e = parseLocalEntry(raw);
    if (typeof e === "string" || !e.ports.includes(port)) continue;
    if (e.host && e.host === h) return e;
    if (e.cidr && net.isIPv4(h)) {
      const mask = e.cidr.bits === 0 ? 0 : (0xffffffff << (32 - e.cidr.bits)) >>> 0;
      if ((ip4num(h) & mask) >>> 0 === e.cidr.base) return e;
    }
  }
  return null;
}

/** "host:port", the key an approval is given for. */
export const localKey = (host: string, port: number) => `${host.toLowerCase().replace(/\.$/, "")}:${port}`;

// ---------------------------------------------------------------------------------------------------------------
// The signed copy the client keeps. Key: sha256 of the device token (hex), which is exactly what the web app stores
// (token hashes at rest), so the web app can sign and the device can check, and the egress proxy in between cannot.

export interface SignedLocalList {
  v: 1;
  device: string;
  entries: string[];
  /** Unix ms it was signed. */
  at: number;
  sig: string;
}

export const deviceKeyOf = (deviceToken: string) => createHash("sha256").update(deviceToken).digest("hex");

const listBody = (l: Omit<SignedLocalList, "sig">) => JSON.stringify([l.v, l.device, l.entries, l.at]);

export function signLocalList(tokenHash: string, device: string, entries: string[], at = Date.now()): SignedLocalList {
  const l = { v: 1 as const, device, entries, at };
  return { ...l, sig: createHmac("sha256", tokenHash).update(listBody(l)).digest("base64url") };
}

export function verifyLocalList(tokenHash: string, device: string, l: unknown): string[] | null {
  const x = l as SignedLocalList | null;
  if (x?.v !== 1 || x.device !== device || !Array.isArray(x.entries) || typeof x.sig !== "string") return null;
  if (!x.entries.every((e) => typeof e === "string")) return null;
  const want = createHmac("sha256", tokenHash).update(listBody(x)).digest();
  const got = Buffer.from(x.sig, "base64url");
  if (got.length !== want.length || !timingSafeEqual(got, want)) return null;
  return x.entries.filter((e) => typeof parseLocalEntry(e) !== "string");
}
