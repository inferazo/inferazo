import { lookup } from "node:dns/promises";
import { chmodSync, unlinkSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import type { Duplex } from "node:stream";
import {
  DEMO_HOST,
  DEMO_ROBOTS_TXT,
  type DemoEvent,
  type DemoState,
  demoRequest,
  freshState,
  parseCookies,
  sendDemo,
  setDemoSecret,
} from "./demo-sites.ts";
import {
  cleanTypes,
  DEFAULT_DOWNLOAD_TYPES,
  DOWNLOAD_LIMITS,
  downloadName,
  fileTypeOf,
  isDownloadResponse,
} from "./file-types.ts";
import { classifyHost, hostAllowed, isBrowserService, isInfraHost, isNeverAddress, isPrivateAddress } from "./hosts.ts";
import { cleanLocalList, localKey, matchLocal } from "./local-addresses.ts";
import { createRelayHub, type RelayHub, RelayRefused, type Route } from "./relay.ts";
import { ticketKey } from "./relay-protocol.ts";

export { hostAllowed, isPrivateAddress };

/**
 * The desk egress proxy: the only way out of an agent computer. Desktops sit on an internal Docker network with no
 * route out (compose network `desk`, internal: true); their browser is started with --proxy-server pointing here.
 *
 *   - http://demo.inferazo.test/...   our own demo sites (demo-sites.ts), with a separate copy of the data per desktop
 *   - other hosts                     open web (open: true, as Grok Bot's computer; Inferazo Cloud and installs by
 *                                     default): any public host except the desktop's deny list, our own services and
 *                                     internal names, plain http on ports 80/8080 only; otherwise only when on the
 *                                     allow-list for that desktop (hostnames, or *.suffix; no length
 *                                     limit): any method over plain http (forms: GET, HEAD, POST, PUT, PATCH,
 *                                     DELETE), CONNECT to port 443 for https. Never a private address unless the
 *                                     install allows it (DESK_EGRESS_ALLOW_PRIVATE=1) AND the desktop's admin ticked
 *                                     "Allow internal sites" (internal: true); never loopback, link-local (cloud
 *                                     metadata) or one of our own services, in any mode. Names are resolved here and
 *                                     the connection goes to the address that was checked (no DNS rebinding).
 *   - writes                          every non-GET request over plain http is an event (method, host, path without
 *                                     the query, size in bytes; never the body). https writes are logged by deskctl's
 *                                     watcher in the desktop (the tunnel is opaque here).
 *   - anything else                   a 403 page that says the computer may not open it
 *   - cookies                         stripped both ways (no logins), except (on-prem, saved logins) for the hosts
 *                                     the web app lists as the desktop's cookieHosts (a saved session or a saved
 *                                     password for that bot), and while a person has control (Take over: they may
 *                                     sign in themselves). Those hosts may also be sent forms (POST) over plain http.
 *                                     https is a tunnel the proxy cannot read: there Chromium's own, per-desktop cookie
 *                                     jar (wiped with the desktop) is what holds a login.
 *   - downloads                       a plain-http response that is a file (attachment, archive, office or medical
 *                                     file) passes only when its type is on the desktop's list and it is no bigger
 *                                     than maxFileBytes: refused up front by Content-Length, cut off while streaming
 *                                     when it runs over (nothing is buffered). https downloads are checked the same
 *                                     way by deskctl's watcher (Chromium's download events).
 *   - Inferazo Connect                when the web app gave the desktop a route (its person switched on "Route Bot's
 *                                     traffic through this computer" and has a computer connected), https to public
 *                                     sites goes out through that person's own computer (relay.ts), after every rule
 *                                     here; with no tunnel up it goes from the server. Addresses on the person's
 *                                     "Allowed local addresses" list go ONLY through their computer, and only after
 *                                     the person approved that address for this task (localApproved). See
 *                                     docs/guides/own-connection.md.
 *   - transfer budget                 all bytes into a desktop (pages, tunnels, files) count against budgetBytes; past
 *                                     it, connections are cut. With https opaque, this is what caps what a desktop
 *                                     (or its terminal) can pull in, whatever the route.
 *
 * Allow-lists are per desktop (by its address on the desk network): the web app registers one when it starts a
 * desktop (PUT /__desk on the control port, with a bearer token) and removes it when the desktop stops. A desktop
 * nobody registered gets DESK_EGRESS_DEFAULT_ALLOW (default: none, only the demo sites).
 * Every decision is an event; the control port serves them (GET /__events?ip=&since=) so the web app can check a
 * trial task from what the demo site received.
 *
 * Ports: DESK_EGRESS_PORT (3128, on the desk network) and DESK_EGRESS_CONTROL_PORT (3129, on the app network).
 * Run: node packages/desk/src/egress.ts
 */
export interface EgressOptions {
  controlToken: string;
  defaultAllow?: string[];
  /** The install may allow private addresses (on-prem); each desktop still needs internal: true. */
  allowPrivate?: boolean;
  /** More of our own hosts no desktop may open (DESK_INFRA_HOSTS). */
  infraHosts?: string[];
  /**
   * Addresses no desktop may reach whatever the site policy says: the server's own public addresses
   * (DESK_EGRESS_DENY_IPS). Public addresses pass the private-address check, so the server's own would otherwise be
   * reachable on any open port.
   */
  denyAddresses?: string[];
  /** Test hook: resolve a host (default: DNS). */
  resolve?: (host: string) => Promise<string[]>;
  /** Test hook: the address actually dialled for a checked address (default: itself). */
  dial?: (addr: string) => string;
  maxEvents?: number;
  /** Inferazo Connect tunnels (the person's own computer as the way out). */
  relay?: RelayHub;
}

interface Desk {
  /** The open web (minus deny, our services, internal names and private addresses) instead of the allow-list. */
  open: boolean;
  allow: string[];
  /** Hosts this desktop may never open, open web or not (the admin's deny list, the app's own host). */
  deny: string[];
  state: DemoState;
  /** Hosts whose cookies pass (saved logins of the bot driving this desktop). */
  cookieHosts: string[];
  /** A person has the mouse and keyboard (Take over). */
  person: boolean;
  /** Private (office) addresses allowed for this desktop (an install's "Allow internal sites"). */
  internal: boolean;
  /** Largest file a download may be. */
  maxFileBytes: number;
  /** File types (file-types.ts ids) that may be downloaded. */
  types: string[];
  /** Bytes this desktop may receive in all (0 = no limit), and what it has received. */
  budgetBytes: number;
  usedBytes: number;
  budgetHit: boolean;
  /** Inferazo Connect: whose computer this desktop's traffic may go out through (null: the server's network). */
  route: Route | null;
  /** That person's allowed local addresses, and the ones they approved for this task ("host:port"). */
  local: string[];
  localApproved: string[];
}

/** Whether this desktop may open host at all (by name; the address is checked again when it connects). */
export function deskMay(
  d: Pick<Desk, "allow"> & Partial<Pick<Desk, "open" | "deny" | "internal">>,
  host: string,
  infraHosts: string[] = [],
): boolean {
  if (!d.open) return hostAllowed(host, d.allow);
  return (
    classifyHost(host, {
      open: true,
      allow: d.allow,
      deny: d.deny ?? [],
      internal: d.internal === true,
      infraHosts,
    }) === "allowed"
  );
}

/** Whether cookies (and forms) may pass for this host on this desktop. */
export function keepsCookies(
  d: Pick<Desk, "cookieHosts" | "person" | "allow"> & Partial<Pick<Desk, "open" | "deny" | "internal">>,
  host: string,
): boolean {
  if (d.person) return host === DEMO_HOST || deskMay(d, host);
  return hostAllowed(host, d.cookieHosts);
}

/** Site names, *.wildcards, one-word intranet names and IPv4 addresses; no length limit. */
export function normaliseAllow(list: unknown): string[] {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => String(x).trim().toLowerCase())
    .filter((x) => /^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(x) && !/^\*\.[a-z0-9-]+$/.test(x));
}

function deskLimits(b: { maxFileBytes?: unknown; types?: unknown; budgetBytes?: unknown }) {
  const max = Number(b.maxFileBytes);
  const budget = Number(b.budgetBytes);
  return {
    maxFileBytes:
      Number.isFinite(max) && max > 0
        ? Math.min(max, DOWNLOAD_LIMITS.onpremMaxMb * 1024 * 1024)
        : DOWNLOAD_LIMITS.defaultMb * 1024 * 1024,
    types: b.types === undefined ? [...DEFAULT_DOWNLOAD_TYPES] : cleanTypes(b.types),
    budgetBytes: Number.isFinite(budget) && budget > 0 ? budget : 0,
  };
}

const mb = (n: number) => `${Math.round((n / 1024 / 1024) * 10) / 10} MB`;

/** Cookie hosts must be sites the desktop may open (or the demo host): a saved login never widens where it goes. */
function cookieHostsFor(list: unknown, may: (h: string) => boolean): string[] {
  const raw = Array.isArray(list) ? list.map((x) => String(x).trim().toLowerCase()) : [];
  return raw.filter((h) => h === DEMO_HOST || (/^[a-z0-9.-]+$/.test(h) && may(h)));
}

const clientIp = (req: { socket: net.Socket }) => (req.socket.remoteAddress ?? "").replace(/^::ffff:/, "");

function blockedPage(host: string, d: Pick<Desk, "allow" | "open">): string {
  const list = d.allow.length ? d.allow.join(", ") : "none";
  const why = d.open
    ? "This computer opens public websites only: not internal or private addresses, our own services, or sites its workspace blocked."
    : `Agent computers reach only the sites their workspace allows. Here that is the demo sites (http://${DEMO_HOST}/) and: ${list.replace(/[<>&"]/g, "")}.`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Not allowed</title><style>body{font:16px/1.5 sans-serif;max-width:640px;margin:80px auto;color:#222}</style></head>
<body><h1>This computer can't open ${host.replace(/[<>&"]/g, "")}</h1><p>${why}</p></body></html>`;
}

/** The route the web app gave (who, which devices), or null. */
function cleanRoute(v: unknown): Route | null {
  if (!v || typeof v !== "object") return null;
  const r = v as Record<string, unknown>;
  const s = (x: unknown) => (typeof x === "string" && x.length > 0 && x.length < 200 ? x : null);
  const tenantId = s(r.tenantId);
  const userId = s(r.userId);
  const devices = Array.isArray(r.devices) ? r.devices.map(s).filter((x): x is string => !!x) : [];
  return tenantId && userId && devices.length ? { tenantId, userId, devices: devices.slice(0, 20) } : null;
}

function localPage(host: string, port: number, why: string): string {
  const where = `${host}:${port}`.replace(/[<>&"]/g, "");
  const say =
    why === "local_approval"
      ? `Opening ${where} needs a person's OK first: use the open_local_address tool with "${where}". Nothing was opened.`
      : why === "local_offline"
        ? `${where} is on the person's own network, and their computer is not connected right now (Inferazo Connect).`
        : `The person's computer did not open ${where} (${why.replace(/[<>&"]/g, "")}).`;
  return `<!doctype html><html><head><meta charset="utf-8"><title>Local address</title><style>body{font:16px/1.5 sans-serif;max-width:640px;margin:80px auto;color:#222}</style></head>
<body><h1>${where}</h1><p>${say}</p></body></html>`;
}

function refusedFile(why: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>Download refused</title><style>body{font:16px/1.5 sans-serif;max-width:640px;margin:80px auto;color:#222}</style></head>
<body><h1>This file was not downloaded</h1><p>${why.replace(/[<>&"]/g, "")}</p><p>An admin sets the largest file and the file types in Settings → Bot's computer.</p></body></html>`;
}

export function createEgress(o: EgressOptions) {
  const desks = new Map<string, Desk>();
  const infra = o.infraHosts ?? [];
  const denied = new Set((o.denyAddresses ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
  const dial = o.dial ?? ((a: string) => a);
  const may = (d: Desk, host: string) => deskMay({ ...d, internal: d.internal && !!o.allowPrivate }, host, infra);
  const newDesk = (
    allow: string[],
    b: {
      open?: unknown;
      deny?: unknown;
      cookieHosts?: unknown;
      internal?: unknown;
      maxFileBytes?: unknown;
      types?: unknown;
      budgetBytes?: unknown;
    },
  ): Desk => {
    const d: Desk = {
      open: b.open === true,
      allow,
      deny: normaliseAllow(b.deny),
      state: freshState(),
      cookieHosts: [],
      person: false,
      internal: b.internal === true,
      ...deskLimits(b),
      usedBytes: 0,
      budgetHit: false,
      route: null,
      local: [],
      localApproved: [],
    };
    d.cookieHosts = cookieHostsFor(b.cookieHosts, (h) => may(d, h));
    return d;
  };
  const events: DemoEvent[] = [];
  const maxEvents = o.maxEvents ?? 20_000;
  const resolve = o.resolve ?? (async (h: string) => (await lookup(h, { all: true })).map((a) => a.address));

  const desk = (ip: string) => {
    let d = desks.get(ip);
    if (!d) {
      d = newDesk(o.defaultAllow ?? [], {});
      desks.set(ip, d);
    }
    return d;
  };
  const record = (e: Omit<DemoEvent, "at">) => {
    events.push({ ...e, at: Date.now() });
    if (events.length > maxEvents) events.splice(0, events.length - maxEvents);
  };

  /**
   * The address to connect to, checked now (at connect time): every answer must be allowed, and the connection then
   * goes to that very address, never to a second lookup (so DNS rebinding cannot swap in an inside address).
   */
  async function checkedTarget(host: string, d: Desk): Promise<string | null> {
    if (isInfraHost(host, infra)) return null;
    try {
      const addrs = net.isIP(host) ? [host] : await resolve(host);
      if (!addrs.length) return null;
      if (addrs.some(isNeverAddress)) return null;
      if (addrs.some((a) => denied.has(a.toLowerCase().replace(/^::ffff:/, "")))) return null;
      if (!(o.allowPrivate && d.internal) && addrs.some(isPrivateAddress)) return null;
      return addrs[0] ?? null;
    } catch {
      return null;
    }
  }

  /** robots.txt of a host, cached an hour: its text, "" when there is none (4xx), null when it could not be read. */
  const robotsCache = new Map<string, { at: number; text: string | null }>();
  async function robotsOf(host: string, d: Desk): Promise<string | null> {
    const hit = robotsCache.get(host);
    if (hit && Date.now() - hit.at < 3_600_000) return hit.text;
    const addr = await checkedTarget(host, d);
    if (!addr) return null;
    const get = (secure: boolean) =>
      new Promise<string | null>((resolve) => {
        const lib = secure ? https : http;
        const r = lib.get(
          {
            host: dial(addr),
            port: secure ? 443 : 80,
            path: "/robots.txt",
            headers: { host, "user-agent": "InferazoBot (robots.txt check)" },
            ...(secure ? { servername: host } : {}),
            timeout: 5000,
          },
          (res) => {
            const code = res.statusCode ?? 0;
            if (code >= 400 && code < 500) {
              res.resume();
              return resolve("");
            }
            if (code !== 200) {
              res.resume();
              return resolve(null);
            }
            let got = "";
            res.setEncoding("utf8");
            res.on("data", (c: string) => {
              got += c;
              if (got.length > 512 * 1024) res.destroy();
            });
            res.on("end", () => resolve(got));
            res.on("close", () => resolve(got || null));
          },
        );
        r.on("timeout", () => r.destroy());
        r.on("error", () => resolve(null));
      });
    const text = (await get(true)) ?? (await get(false));
    robotsCache.set(host, { at: Date.now(), text });
    if (robotsCache.size > 2000) robotsCache.delete(robotsCache.keys().next().value as string);
    return text;
  }

  /** Count bytes into a desktop; false once it has used its budget (the caller cuts the connection). */
  function spend(ip: string, d: Desk, n: number, host: string): boolean {
    d.usedBytes += n;
    if (!d.budgetBytes || d.usedBytes <= d.budgetBytes) return true;
    if (!d.budgetHit) {
      d.budgetHit = true;
      record({ ip, kind: "blocked", host, path: `(transfer limit ${mb(d.budgetBytes)} reached)`, reason: "budget" });
    }
    return false;
  }

  /**
   * Inferazo Connect, the one hook into the way out: a stream through the person's own computer when this desktop has
   * a route and that person's tunnel is up; null means "use the server's own network". Called only after every rule
   * above has passed.
   */
  async function viaRelay(
    d: Desk,
    host: string,
    port: number,
  ): Promise<{ stream: Duplex; device: string } | { refused: string } | null> {
    const t = o.relay?.pick(d.route);
    if (!t || !o.relay) return null;
    try {
      return { stream: await o.relay.open(t, host, port), device: t.deviceId };
    } catch (e) {
      return e instanceof RelayRefused ? { refused: e.reason } : null;
    }
  }

  /** A listed local address: only through the person's computer, only once approved; else why not. */
  async function localOut(d: Desk, host: string, port: number): Promise<{ stream: Duplex; device: string } | string> {
    if (!o.relay?.pick(d.route)) return "local_offline";
    if (!d.localApproved.includes(localKey(host, port))) return "local_approval";
    const r = await viaRelay(d, host, port);
    if (!r) return "local_offline";
    if ("refused" in r) return `relay_${r.refused}`;
    return r;
  }
  const isLocal = (d: Desk, host: string, port: number) => !!d.route && !!matchLocal(d.local, host, port);

  const proxy = http.createServer((req, res) => {
    req.socket.on("error", () => req.socket.destroy());
    const ip = clientIp(req);
    let url: URL;
    try {
      url = new URL(req.url?.startsWith("http") ? req.url : `http://${req.headers.host ?? DEMO_HOST}${req.url ?? "/"}`);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const host = url.hostname.toLowerCase();
    const method = req.method ?? "GET";
    const d = desk(ip);
    // Chrome's own background services: refused and not recorded (never a step, a download line or a link chip)
    if (isBrowserService(host)) {
      res.writeHead(403).end();
      return;
    }
    if (host === DEMO_HOST) {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => {
        size += c.length;
        if (size <= 64 * 1024) chunks.push(c);
      });
      req.on("end", () => {
        const form: Record<string, string> = {};
        if (method === "POST")
          for (const [k, v] of new URLSearchParams(Buffer.concat(chunks).toString("utf8"))) form[k] = v.slice(0, 500);
        record({ ip, kind: "request", method, host, path: url.pathname + url.search });
        const keep = keepsCookies(d, host);
        const reply = demoRequest(
          method,
          url,
          form,
          d.state,
          (e) => record({ ...e, ip }),
          keep ? parseCookies(req.headers.cookie) : {},
        );
        if (!keep && reply.headers?.["set-cookie"]) {
          const { "set-cookie": _drop, ...rest } = reply.headers;
          reply.headers = rest;
        }
        sendDemo(res, reply, method === "HEAD");
      });
      return;
    }
    const keep = keepsCookies(d, host);
    const port = Number(url.port || 80);
    const local = isLocal(d, host, port);
    const allowed =
      url.protocol === "http:" &&
      ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"].includes(method) &&
      (local ||
        (may(d, host) &&
          // the open web: plain http on the web's own ports only (no mail, database or admin ports on public hosts)
          (!d.open || ["", "80", "8080"].includes(url.port)))) &&
      !(d.budgetBytes && d.usedBytes > d.budgetBytes);
    if (!allowed) {
      record({ ip, kind: "blocked", method, host, path: url.pathname });
      res.writeHead(403, { "content-type": "text/html; charset=utf-8" }).end(blockedPage(host, d));
      return;
    }
    const write = !["GET", "HEAD", "OPTIONS"].includes(method);
    // Public plain-http pages go from the server (the relay carries only TLS to public sites); a listed local
    // address goes only through the person's computer (never resolved or dialled here).
    const out: Promise<{ addr: string | null; stream?: Duplex; device?: string; why?: string }> = local
      ? localOut(d, host, port).then((r) => (typeof r === "string" ? { addr: null, why: r } : { addr: host, ...r }))
      : checkedTarget(host, d).then((addr) => ({ addr }));
    void out.then(({ addr, stream, device, why }) => {
      if (!addr) {
        record({
          ip,
          kind: "blocked",
          method,
          host,
          path: local ? `:${port}` : url.pathname,
          ...(why ? { reason: why } : {}),
        });
        res
          .writeHead(403, { "content-type": "text/html; charset=utf-8" })
          .end(why ? localPage(host, port, why) : blockedPage(host, d));
        return;
      }
      record({ ip, kind: "request", method, host, path: url.pathname, ...(device ? { device } : {}) });
      let sent = 0;
      const headers = { ...req.headers };
      delete headers["proxy-connection"];
      delete headers["proxy-authorization"];
      if (!keep) delete headers.cookie;
      const up = http.request(
        {
          ...(stream ? { createConnection: () => stream as net.Socket } : { host: dial(addr) }),
          port,
          method,
          path: url.pathname + url.search,
          headers: { ...headers, host: url.host },
        },
        (pres) => {
          if (write) record({ ip, kind: "write", method, host, path: url.pathname, size: sent });
          const cd = String(pres.headers["content-disposition"] ?? "");
          const ct = String(pres.headers["content-type"] ?? "");
          const h = { ...pres.headers };
          if (!keep) delete h["set-cookie"];
          const file = (pres.statusCode ?? 0) < 300 && isDownloadResponse(cd, ct);
          const name = file ? downloadName(cd, url.pathname) : "";
          const type = file ? fileTypeOf(name, ct) : null;
          const refuse = (why: string, reason: string) => {
            record({ ip, kind: "blocked", method, host, path: url.pathname, name, type: type ?? "", reason });
            pres.destroy();
            res.writeHead(403, { "content-type": "text/html; charset=utf-8" }).end(refusedFile(why));
          };
          if (file && (!type || !d.types.includes(type)))
            return refuse(`${name}: this kind of file is not on the computer's list of file types.`, "type");
          const length = Number(pres.headers["content-length"] ?? Number.NaN);
          if (file && Number.isFinite(length) && length > d.maxFileBytes)
            return refuse(`${name} is ${mb(length)}; the largest file allowed is ${mb(d.maxFileBytes)}.`, "size");
          res.writeHead(pres.statusCode ?? 502, h);
          // Stream through, counting: nothing is held in memory, and a file that runs over its limit is cut off
          // (the browser sees a failed download; the partial file is deleted by deskctl's watcher).
          let got = 0;
          pres.on("data", (c: Buffer) => {
            got += c.length;
            const over = file && got > d.maxFileBytes;
            if (over || !spend(ip, d, c.length, host)) {
              if (over)
                record({
                  ip,
                  kind: "blocked",
                  method,
                  host,
                  path: url.pathname,
                  name,
                  type: type ?? "",
                  reason: "size",
                });
              pres.unpipe(res);
              pres.destroy();
              res.destroy();
            }
          });
          pres.on("end", () => {
            if (file)
              record({ ip, kind: "download", method, host, path: url.pathname, name, type: type ?? "", size: got });
          });
          pres.pipe(res);
        },
      );
      up.setTimeout(20_000, () => up.destroy(new Error("timeout")));
      up.on("error", () => {
        if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
        res.end("The site did not answer.");
      });
      if (method === "GET" || method === "HEAD") up.end();
      else {
        req.on("data", (c: Buffer) => {
          sent += c.length;
        });
        req.pipe(up);
      }
    });
  });

  proxy.on("clientError", (_e, socket) => socket.destroy());
  proxy.on("connect", (req, socket: net.Socket) => {
    socket.on("error", () => socket.destroy());
    const ip = clientIp(req);
    const [host = "", portStr = "443"] = String(req.url ?? "").split(":");
    const port = Number(portStr);
    const d = desk(ip);
    if (isBrowserService(host)) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    const deny = (reason?: string) => {
      record({ ip, kind: "blocked", method: "CONNECT", host, path: `:${port}`, ...(reason ? { reason } : {}) });
      socket.end("HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nNot allowed from agent computers.\r\n");
    };
    /** Pipe the desktop's tunnel to a stream that is already open (the person's computer), counting bytes in. */
    const joined = (up: Duplex, device: string) => {
      record({ ip, kind: "request", method: "CONNECT", host, path: `:${port}`, device });
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      up.on("data", (c: Buffer) => {
        if (!spend(ip, d, c.length, host)) {
          up.destroy();
          socket.destroy();
        }
      });
      up.pipe(socket);
      socket.pipe(up);
      const end = () => {
        up.destroy();
        socket.destroy();
      };
      up.on("error", end);
      up.on("close", () => socket.destroy());
      socket.on("error", end);
      socket.on("close", () => up.destroy());
    };
    if (d.budgetBytes && d.usedBytes > d.budgetBytes) return deny();
    if (isLocal(d, host, port)) {
      void localOut(d, host, port).then((r) => (typeof r === "string" ? deny(r) : joined(r.stream, r.device)));
      return;
    }
    if (port !== 443 || !may(d, host)) return deny();
    void checkedTarget(host, d).then(async (addr) => {
      if (!addr) return deny();
      const r = await viaRelay(d, host, 443);
      if (r && "refused" in r) return deny(`relay_${r.refused}`);
      if (r) return joined(r.stream, r.device);
      record({ ip, kind: "request", method: "CONNECT", host, path: ":443" });
      const up = net.connect(443, dial(addr), () => {
        socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        up.on("data", (c: Buffer) => {
          if (!spend(ip, d, c.length, host)) {
            up.destroy();
            socket.destroy();
          }
        });
        up.pipe(socket);
        socket.pipe(up);
      });
      up.setTimeout(120_000, () => up.destroy());
      const end = () => {
        up.destroy();
        socket.destroy();
      };
      up.on("error", end);
      socket.on("error", end);
    });
  });

  const control = http.createServer((req, res) => {
    req.socket.on("error", () => req.socket.destroy());
    const json = (status: number, body: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.headers.authorization !== `Bearer ${o.controlToken}` || !o.controlToken)
      return json(401, { error: "unauthorised" });
    const url = new URL(req.url ?? "/", "http://control");
    if (req.method === "GET" && url.pathname === "/__events") {
      const ip = url.searchParams.get("ip") ?? "";
      const since = Number(url.searchParams.get("since") ?? 0);
      return json(200, { events: events.filter((e) => e.ip === ip && e.at >= since) });
    }
    if (req.method === "GET" && url.pathname === "/__robots") {
      // robots.txt for the agent loop (packages/desk/src/robots.ts): fetched here, under the desktop's own site
      // policy and the same checked-address rule, so asking for it can never reach what the desktop may not.
      const ip = url.searchParams.get("ip") ?? "";
      const host = (url.searchParams.get("host") ?? "").toLowerCase();
      if (host === DEMO_HOST) return json(200, { robots: DEMO_ROBOTS_TXT });
      const d = desk(ip);
      if (!/^[a-z0-9.-]{1,253}$/.test(host) || !may(d, host)) return json(200, { robots: null, blocked: true });
      void robotsOf(host, d).then((robots) => json(200, { robots }));
      return;
    }
    if (url.pathname === "/__desk") {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        let b: {
          ip?: string;
          open?: unknown;
          deny?: unknown;
          allow?: unknown;
          cookieHosts?: unknown;
          person?: unknown;
          internal?: unknown;
          maxFileBytes?: unknown;
          types?: unknown;
          budgetBytes?: unknown;
          route?: unknown;
          local?: unknown;
          localApprove?: unknown;
        } = {};
        try {
          b = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        } catch {}
        // "caller": the address this control request came from (the web app registering its own allow-list, e.g. the
        // provider egress for hosted search APIs, where it is the proxy's only client).
        const ip = b.ip === "caller" ? clientIp(req) : String(b.ip ?? url.searchParams.get("ip") ?? "");
        if (!net.isIP(ip)) return json(400, { error: "ip" });
        if (req.method === "PUT") {
          // A new desktop at this address starts with fresh demo data and its own allow-list.
          const allow = normaliseAllow(b.allow);
          const nd = newDesk(allow, b);
          desks.set(ip, nd);
          return json(200, {
            ok: true,
            open: nd.open,
            deny: nd.deny,
            allow: nd.allow,
            internal: nd.internal && !!o.allowPrivate,
            maxFileBytes: nd.maxFileBytes,
            types: nd.types,
            budgetBytes: nd.budgetBytes,
          });
        }
        if (req.method === "PATCH") {
          // Saved logins changed, or a person took over / gave back. Demo data and the allow-list stay.
          const d = desks.get(ip);
          if (!d) return json(404, { error: "no such desktop" });
          if (b.cookieHosts !== undefined) d.cookieHosts = cookieHostsFor(b.cookieHosts, (h) => may(d, h));
          if (b.person !== undefined) d.person = b.person === true;
          // Inferazo Connect: whose computer this desktop may go out through, their local list, an approval.
          if (b.route !== undefined) {
            d.route = cleanRoute(b.route);
            d.localApproved = [];
          }
          if (b.local !== undefined) d.local = cleanLocalList(b.local).entries;
          if (typeof b.localApprove === "string") {
            const [h = "", p = ""] = b.localApprove.split(/:(?=\d+$)/);
            if (!matchLocal(d.local, h, Number(p))) return json(400, { error: "not on the local list" });
            const k = localKey(h, Number(p));
            if (!d.localApproved.includes(k)) d.localApproved.push(k);
          }
          return json(200, {
            ok: true,
            cookieHosts: d.cookieHosts,
            person: d.person,
            routed: !!o.relay?.pick(d.route),
            local: d.local,
            localApproved: d.localApproved,
          });
        }
        if (req.method === "DELETE") {
          desks.delete(ip);
          return json(200, { ok: true });
        }
        json(405, { error: "method" });
      });
      return;
    }
    // Inferazo Connect: the tunnels that are up (a person's devices list), and dropping one (device removed).
    if (url.pathname === "/__relay") {
      if (req.method === "GET")
        return json(200, {
          tunnels:
            o.relay?.list({
              tenantId: url.searchParams.get("tenant") ?? undefined,
              userId: url.searchParams.get("user") ?? undefined,
            }) ?? [],
        });
      if (req.method === "DELETE") {
        const id = url.searchParams.get("device") ?? "";
        const t = o.relay?.tunnels.get(id);
        if (t && t.tenantId !== url.searchParams.get("tenant")) return json(404, { error: "no such device" });
        return json(200, { dropped: o.relay?.drop(id, "removed") ?? false });
      }
      return json(405, { error: "method" });
    }
    if (url.pathname === "/health") return json(200, { ok: true });
    json(404, { error: "not found" });
  });

  return { proxy, control, desks, events };
}

/** Listen on host:port, or on a unix socket path (made fresh, with this mode). */
export function listenOn(server: net.Server, at: string, mode = 0o660, cb?: () => void) {
  if (at.startsWith("/")) {
    try {
      unlinkSync(at);
    } catch {}
    server.listen(at, () => {
      chmodSync(at, mode);
      cb?.();
    });
    return;
  }
  const i = at.lastIndexOf(":");
  server.listen(Number(at.slice(i + 1)), at.slice(0, i).replace(/^\[|\]$/g, "") || "0.0.0.0", cb);
}

// Only when run as this file or its bundle (desk-egress.mjs on the desk host), never when bundled into another program.
if (import.meta.url === `file://${process.argv[1]}` && /(\/egress\.ts|desk-egress\.mjs)$/.test(process.argv[1] ?? "")) {
  const token = process.env.DESK_EGRESS_TOKEN ?? "";
  if (!token) {
    console.error("Set DESK_EGRESS_TOKEN");
    process.exit(1);
  }
  setDemoSecret(token);
  const relay = createRelayHub({
    key: ticketKey(token),
    maxStreams: Number(process.env.CONNECT_MAX_STREAMS ?? 64),
    maxNewPerMinute: Number(process.env.CONNECT_MAX_NEW_PER_MINUTE ?? 600),
    maxBytesPerSec: Number(process.env.CONNECT_MAX_MBPS ?? 64) * 125_000,
    log: (msg, f) => console.log(JSON.stringify({ tenant_id: "-", level: "info", msg, ...f })),
  });
  const e = createEgress({
    relay,
    controlToken: token,
    defaultAllow: normaliseAllow((process.env.DESK_EGRESS_DEFAULT_ALLOW ?? "").split(",")),
    allowPrivate: process.env.DESK_EGRESS_ALLOW_PRIVATE === "1",
    infraHosts: (process.env.DESK_INFRA_HOSTS ?? "").split(",").filter(Boolean),
    denyAddresses: (process.env.DESK_EGRESS_DENY_IPS ?? "").split(",").filter(Boolean),
  });
  // Where each part listens: host:port or a unix socket path. On the desk host (docs/security/desk-isolation.md) the
  // proxy listens on the desk bridge's address only, and control and Connect on unix sockets, so the service needs
  // no loopback access (its systemd unit denies it every private and loopback address).
  const proxyAt = process.env.DESK_EGRESS_LISTEN ?? `0.0.0.0:${process.env.DESK_EGRESS_PORT ?? 3128}`;
  const controlAt = process.env.DESK_EGRESS_CONTROL_LISTEN ?? `0.0.0.0:${process.env.DESK_EGRESS_CONTROL_PORT ?? 3129}`;
  const connectAt = process.env.DESK_EGRESS_CONNECT_LISTEN ?? `0.0.0.0:${process.env.DESK_EGRESS_CONNECT_PORT ?? 3130}`;
  listenOn(e.proxy, proxyAt);
  // Inferazo Connect's tunnels come in here (nginx routes wss://<app>/connect/tunnel to this port). Nothing else.
  const connect = http.createServer((_req, res) => res.writeHead(404).end());
  connect.on("upgrade", (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    if (new URL(req.url ?? "/", "http://x").pathname !== "/connect/tunnel") return socket.destroy();
    relay.handleUpgrade(req, socket, head);
  });
  listenOn(connect, connectAt, 0o666);
  listenOn(e.control, controlAt, 0o660, () =>
    console.log(
      JSON.stringify({
        tenant_id: "-",
        level: "info",
        msg: "desk egress listening",
        proxy: proxyAt,
        control: controlAt,
        connect: connectAt,
      }),
    ),
  );
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.on(sig, () => process.exit(0));
}
