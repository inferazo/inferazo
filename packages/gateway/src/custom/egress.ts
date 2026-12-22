import { lookup as dnsLookup } from "node:dns";
import { isIP } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";
import { isPrivateAddress } from "../netguard";

/**
 * Egress rule for MCP servers an admin adds by URL. On Inferazo Cloud the URL must be https and its host
 * must resolve only to public addresses: no loopback, private, link-local, CGNAT or unique-local ones, so a
 * workspace cannot use the gateway to reach our own network (SSRF). The check runs twice: on the URL when it is
 * saved, and inside the connection itself (the resolver of the HTTP agent refuses private answers), so a DNS
 * name that later points at 10.0.0.1 (rebinding) is refused at connect time too. Redirects are not followed.
 * On-prem the office's own network is where its servers are, so http and private hosts are allowed there.
 * GATEWAY_ALLOW_PRIVATE_HOSTS=1 lifts the rule (tests only).
 */
export interface EgressRule {
  mode: "saas" | "onprem";
  env?: Record<string, string | undefined>;
}

function strict(r: EgressRule): boolean {
  return r.mode === "saas" && (r.env ?? process.env).GATEWAY_ALLOW_PRIVATE_HOSTS !== "1";
}

/** Checks a server URL as typed: scheme, credentials, host. Returns the normalised URL. */
export function checkServerUrl(raw: unknown, r: EgressRule): URL {
  if (typeof raw !== "string" || raw.length > 2000) throw new Error("Give the server's address (https://…)");
  let u: URL;
  try {
    u = new URL(raw.trim());
  } catch {
    throw new Error("That is not a web address");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new Error("The address must start with https://");
  if (u.username || u.password) throw new Error("Put credentials in the auth header, not in the address");
  if (strict(r)) {
    if (u.protocol !== "https:") throw new Error("app.inferazo.com connects to MCP servers over https only");
    const host = u.hostname.replace(/^\[|\]$/g, "");
    if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".internal") || host.endsWith(".local"))
      throw new Error(`${host} is a local address, which app.inferazo.com does not connect to`);
    if (isIP(host) && isPrivateAddress(host))
      throw new Error(`${host} is a private or local address, which app.inferazo.com does not connect to`);
  }
  u.hash = "";
  return u;
}

/** Resolves the URL's host now and refuses private answers (saas). The agent re-checks on every connect. */
export async function assertPublicUrl(u: URL, r: EgressRule): Promise<void> {
  if (!strict(r)) return;
  const host = u.hostname.replace(/^\[|\]$/g, "");
  const addrs = isIP(host)
    ? [host]
    : await new Promise<string[]>((res, rej) =>
        dnsLookup(host, { all: true }, (e, a) => (e ? rej(e) : res(a.map((x) => x.address)))),
      );
  if (addrs.length === 0 || addrs.some(isPrivateAddress))
    throw new Error(`${host} resolves to a private or local address, which app.inferazo.com does not connect to`);
}

type LookupCb = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number,
) => void;

/** A fetch whose every connection goes through the egress rule, with redirects refused. */
export function guardedFetch(r: EgressRule): typeof fetch {
  const isStrict = strict(r);
  const agent = new Agent({
    connect: {
      lookup: (hostname: string, options: object, cb: LookupCb) => {
        dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
          if (err) return cb(err, []);
          const list = addrs as { address: string; family: number }[];
          if (isStrict && (list.length === 0 || list.some((a) => isPrivateAddress(a.address)))) {
            return cb(
              Object.assign(new Error(`${hostname} resolves to a private address; refused`), { code: "EACCES" }),
              [],
            );
          }
          const opts = options as { all?: boolean };
          if (opts.all) return cb(null, list);
          const first = list[0];
          return first ? cb(null, first.address, first.family) : cb(new Error(`${hostname} did not resolve`), []);
        });
      },
    },
  } as ConstructorParameters<typeof Agent>[0]);
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" || input instanceof URL ? input : input.url);
    if (isStrict) {
      if (url.protocol !== "https:") throw new Error("app.inferazo.com connects to MCP servers over https only");
      checkServerUrl(url.toString(), r);
    }
    const res = await undiciFetch(url, {
      ...(init as object),
      redirect: "manual",
      dispatcher: agent,
    } as Parameters<typeof undiciFetch>[1]);
    if (res.status >= 300 && res.status < 400 && res.headers.get("location"))
      throw new Error(`The server redirected to another address (${res.status}); redirects are not followed`);
    return res as unknown as Response;
  }) as typeof fetch;
}
