import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";
import { isPrivateAddress } from "@inferazo/gateway";

/**
 * Where a database connection really goes. On Inferazo Cloud a person types the address of their own database;
 * that must not become a way into our network. So in saas mode the name is resolved once, here, every address it
 * resolves to must be a public internet address, and the connection is then made to that checked address itself
 * (the name is only used for the TLS certificate). Resolving once and connecting to the result is what defeats DNS
 * rebinding: a name that answers "public" to the check and "10.0.0.5" a moment later is never asked a second time.
 * On an office server (onprem) the office network is exactly where the database is, so nothing is refused.
 *
 * Unlike the mail connector's check there is no environment switch that lifts this rule.
 */
export interface PinnedHost {
  /** What to connect to: a checked IP in saas mode, the name as typed on-prem. */
  address: string;
  /** The name as typed, for TLS server name checks (undefined when an IP was typed). */
  servername?: string;
}

export class HostRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostRefused";
  }
}

type Lookup = (host: string) => Promise<{ address: string }[]>;
const systemLookup: Lookup = (host) => dnsLookup(host, { all: true, verbatim: true });

export async function pinHost(
  host: string,
  mode: "saas" | "onprem",
  lookup: Lookup = systemLookup,
): Promise<PinnedHost> {
  const h = host.trim().replace(/^\[|\]$/g, "");
  if (!h || h.length > 253 || /[\s/@?#]/.test(h)) throw new HostRefused("That does not look like a server address");
  if (mode !== "saas") return isIP(h) ? { address: h } : { address: h, servername: h };
  const refused = () =>
    new HostRefused(
      `${h} is a private or local address. app.inferazo.com only connects to databases on the public internet; upload a file instead, or use Inferazo on your own server.`,
    );
  if (isIP(h)) {
    if (isPrivateAddress(h)) throw refused();
    return { address: h };
  }
  let addrs: { address: string }[];
  try {
    addrs = await lookup(h);
  } catch {
    throw new HostRefused(`${h} could not be found. Check the server address.`);
  }
  if (addrs.length === 0) throw new HostRefused(`${h} could not be found. Check the server address.`);
  if (addrs.some((a) => isPrivateAddress(a.address))) throw refused();
  return { address: (addrs[0] as { address: string }).address, servername: h };
}
