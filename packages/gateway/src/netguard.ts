import { lookup } from "node:dns/promises";
import { isIP } from "node:net";

/**
 * On Inferazo Cloud a tenant types the address of its own mail server. That must not become a way to
 * reach our own network (SSRF): in saas mode, hosts that resolve to loopback, private, link-local, CGNAT or
 * unique-local addresses are refused. On-prem the office's own network is exactly where the mail server
 * is, so nothing is refused there. GATEWAY_ALLOW_PRIVATE_HOSTS=1 lifts the rule (integration tests only).
 */
function privateV4(ip: string): boolean {
  const p = ip.split(".").map(Number);
  const [a = 0, b = 0] = p;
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

export function isPrivateAddress(ip: string): boolean {
  if (isIP(ip) === 4) return privateV4(ip);
  const v = ip.toLowerCase();
  if (v === "::" || v === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped?.[1]) return privateV4(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}

export async function assertAllowedHost(
  host: string,
  mode: "saas" | "onprem",
  env: Record<string, string | undefined> = process.env,
): Promise<void> {
  if (mode !== "saas" || env.GATEWAY_ALLOW_PRIVATE_HOSTS === "1") return;
  const addrs = isIP(host) ? [{ address: host }] : await lookup(host, { all: true });
  if (addrs.length === 0 || addrs.some((a) => isPrivateAddress(a.address))) {
    throw new Error(`${host} is a private or local address, which app.inferazo.com does not connect to`);
  }
}
