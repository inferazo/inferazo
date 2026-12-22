/**
 * Whether a model address keeps text on this server or the office network. Decided from the address alone, with no
 * DNS lookup, so it is the same in every label: a private or loopback IP (including 100.64.0.0/10, which Tailscale
 * uses), a name without a dot, or a name under an internal suffix stays; any other name is somewhere on the internet.
 * A public name that happens to resolve to an office address counts as leaving: the label errs towards "leaves".
 * Found 22 Dec 2026: LOCAL_MODEL_URL=https://openrouter.ai/api/v1 was shown as "This server", "Does text leave the
 * office? No".
 */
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
  ".home.arpa",
];

function privateIpv4(h: string): boolean | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return null;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return (
    a === 10 ||
    a === 127 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 169 && b === 254) ||
    (a === 100 && b >= 64 && b <= 127)
  );
}

export function staysOnNetwork(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (host.startsWith("[")) {
    const v6 = host.slice(1, -1);
    const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v6);
    if (mapped?.[1]) return privateIpv4(mapped[1]) === true;
    // URL writes ::ffff:10.0.0.1 as ::ffff:a00:1.
    const hex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(v6);
    if (hex?.[1] && hex[2]) {
      const [hi, lo] = [Number.parseInt(hex[1], 16), Number.parseInt(hex[2], 16)];
      return privateIpv4(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`) === true;
    }
    return v6 === "::1" || /^(fc|fd|fe8|fe9|fea|feb)/.test(v6);
  }
  const v4 = privateIpv4(host);
  if (v4 !== null) return v4;
  if (!host.includes(".")) return true;
  return INTERNAL_SUFFIXES.some((s) => host.endsWith(s));
}

/** The host a model address sends text to, for a label ("openrouter.ai"). */
export function modelHost(baseUrl: string): string {
  try {
    return new URL(baseUrl).host;
  } catch {
    return baseUrl;
  }
}
