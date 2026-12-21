import { lookup } from "node:dns/promises";
import { chmod, rm } from "node:fs/promises";
import http from "node:http";
import net from "node:net";

/**
 * A code workspace's only way out to the internet: an HTTP proxy on a unix socket in the project's /sock folder
 * (iz-supervise maps it to 127.0.0.1:3128 and the container's HTTP(S)_PROXY points there; the container itself has no
 * network). One server per running workspace, in the web process.
 *
 *   - package registries (npm, PyPI): only while the registry window is open — the setup of the project's own
 *     dependencies, or the agent turn right after a person approved a new package. Otherwise refused, and the turn
 *     ends with an approval card.
 *   - GitHub and GitLab (API and git over https): always.
 *   - hosts a person allowed for this project (an approval card after the agent was refused).
 *   - everything else: refused with a 403 that says why; each refusal is reported (onDecision) so the web app can ask.
 * https goes through CONNECT to port 443 only; plain http only GET/HEAD. Private and local addresses are refused
 * (DNS is resolved here, and the connection goes to the checked address), unless allowPrivate (on-prem intranet).
 */
export const REGISTRY_HOSTS = [
  "registry.npmjs.org",
  "registry.yarnpkg.com",
  "pypi.org",
  "files.pythonhosted.org",
] as const;
export const GIT_HOSTS = [
  "github.com",
  "api.github.com",
  "codeload.github.com",
  "objects.githubusercontent.com",
  "raw.githubusercontent.com",
  "gitlab.com",
] as const;

export interface EgressPolicy {
  registryOpen: boolean;
  extraHosts: string[];
  allowPrivate?: boolean;
}

export type EgressKind = "registry" | "git" | "approved" | "other";

export interface EgressDecision {
  host: string;
  port: number;
  kind: EgressKind;
  allowed: boolean;
  reason?: string;
}

// Kept in step with packages/desk/src/egress.ts (the web app cannot import it: that package uses .ts import paths).
export function isPrivateAddress(ip: string): boolean {
  if (net.isIP(ip) === 4) {
    const [a = 0, b = 0] = ip.split(".").map(Number);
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
  const v = ip.toLowerCase();
  if (v === "::" || v === "::1") return true;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(v);
  if (mapped?.[1]) return isPrivateAddress(mapped[1]);
  return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v);
}

const HOST_RE = /^[a-z0-9.-]{1,253}$/;

/** "example.com" matches only itself; "*.example.com" matches its subdomains and itself. */
export function hostMatches(host: string, list: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (!HOST_RE.test(h)) return false;
  return list.some((a) => {
    const p = a.toLowerCase().trim();
    if (p.startsWith("*.")) return h === p.slice(2) || h.endsWith(p.slice(1));
    return h === p;
  });
}

/** A host a person may allow: a plain public-looking name, optionally *.suffix. */
export function normaliseHost(v: unknown): string | null {
  const s = String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\.$/, "");
  return /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(s) && s.length <= 253 ? s : null;
}

export function classify(host: string, p: EgressPolicy): { kind: EgressKind; allowed: boolean; reason?: string } {
  if (hostMatches(host, REGISTRY_HOSTS)) {
    return p.registryOpen
      ? { kind: "registry", allowed: true }
      : { kind: "registry", allowed: false, reason: "installing packages needs a person's approval" };
  }
  if (hostMatches(host, GIT_HOSTS)) return { kind: "git", allowed: true };
  if (hostMatches(host, p.extraHosts)) return { kind: "approved", allowed: true };
  return { kind: "other", allowed: false, reason: `${host} is not on this project's allow-list` };
}

export interface EgressOptions {
  policy: () => EgressPolicy;
  onDecision?: (d: EgressDecision) => void;
  /** Test hook: resolve a host (default: DNS). */
  resolve?: (host: string) => Promise<string[]>;
  /** Test hook: where to really connect (default: the resolved address). */
  connect?: (host: string, port: number) => net.Socket;
}

async function resolveAll(host: string): Promise<string[]> {
  if (net.isIP(host)) return [host];
  return (await lookup(host, { all: true })).map((a) => a.address);
}

export async function startEgress(
  socketPath: string,
  o: EgressOptions,
): Promise<{ close(): Promise<void>; server: http.Server }> {
  const resolve = o.resolve ?? resolveAll;

  async function decide(host: string, port: number): Promise<{ ok: true; ip: string } | { ok: false; why: string }> {
    const p = o.policy();
    const c = classify(host, p);
    if (!c.allowed) {
      o.onDecision?.({ host, port, kind: c.kind, allowed: false, reason: c.reason });
      return { ok: false, why: c.reason ?? "refused" };
    }
    let ips: string[];
    try {
      ips = await resolve(host);
    } catch {
      return { ok: false, why: `${host} does not resolve` };
    }
    const ip = ips.find((a) => p.allowPrivate || !isPrivateAddress(a));
    if (!ip) {
      o.onDecision?.({ host, port, kind: c.kind, allowed: false, reason: "private address" });
      return { ok: false, why: `${host} resolves to a private address` };
    }
    o.onDecision?.({ host, port, kind: c.kind, allowed: true });
    return { ok: true, ip };
  }

  const deny = (res: http.ServerResponse, why: string) => {
    res.writeHead(403, { "content-type": "text/plain; charset=utf-8", "x-inferazo-egress": "refused" });
    res.end(`Refused by the Inferazo workspace egress proxy: ${why}.\n`);
  };

  const server = http.createServer(async (req, res) => {
    // Plain-http proxy requests carry an absolute URL.
    let u: URL;
    try {
      u = new URL(req.url ?? "");
    } catch {
      return deny(res, "this is a proxy; send absolute http:// URLs or CONNECT");
    }
    if (u.protocol !== "http:") return deny(res, "only http:// here; https goes through CONNECT");
    if (req.method !== "GET" && req.method !== "HEAD") return deny(res, "plain http allows GET and HEAD only");
    const port = Number(u.port || 80);
    const d = await decide(u.hostname, port);
    if (!d.ok) return deny(res, d.why);
    const headers = { ...req.headers };
    delete headers["proxy-authorization"];
    delete headers["proxy-connection"];
    const up = http.request(
      {
        host: d.ip,
        port,
        method: req.method,
        path: u.pathname + u.search,
        headers: { ...headers, host: u.host },
        timeout: 60_000,
      },
      (ur) => {
        res.writeHead(ur.statusCode ?? 502, ur.headers);
        ur.pipe(res);
      },
    );
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("upstream error\n");
    });
    up.end();
  });

  server.on("connect", async (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => {});
    const m = /^([A-Za-z0-9.-]{1,253}):(\d{1,5})$/.exec(req.url ?? "");
    const host = m?.[1]?.toLowerCase() ?? "";
    const port = Number(m?.[2] ?? 0);
    if (!m || port !== 443) {
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nOnly CONNECT to port 443 is allowed.\n");
      return;
    }
    const d = await decide(host, port);
    if (!d.ok) {
      socket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\nx-inferazo-egress: refused\r\n\r\nRefused by the Inferazo workspace egress proxy: ${d.why}.\n`,
      );
      return;
    }
    const up = o.connect ? o.connect(host, port) : net.connect(port, d.ip);
    up.setTimeout(300_000, () => up.destroy());
    up.once("connect", () => {
      socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
      if (head.length) up.write(head);
      up.pipe(socket);
      socket.pipe(up);
    });
    up.on("error", () => socket.destroy());
    socket.on("close", () => up.destroy());
  });

  await rm(socketPath, { force: true });
  await new Promise<void>((ok, bad) => {
    server.once("error", bad);
    server.listen(socketPath, ok);
  });
  await chmod(socketPath, 0o666);
  return {
    server,
    close: () =>
      new Promise<void>((ok) => {
        server.close(() => ok());
        server.closeAllConnections?.();
      }).then(() => rm(socketPath, { force: true })),
  };
}
