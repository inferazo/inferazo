import http from "node:http";
import type { ViewClaims } from "@inferazo/desk";
import { encodeFrame, exitFrame, FRAME, readJsonLine } from "@inferazo/desk/guest-protocol";
import { AUTH_HEADER, DESK_ID, NonceCache, STREAM_ROUTES, verifyRequest } from "@inferazo/desk/host-protocol";
import { createDeskProxy, lazyDuplex } from "@inferazo/desk/proxy";
import type { Alerts } from "./alerts.ts";
import { cleanSpec, HttpishError, type VmManager } from "./vms.ts";

/**
 * The desk host's API (docs/security/desk-isolation.md), served on a unix socket that only the web container can
 * open (its directory is bind-mounted there; group izdesk-api). Every request is signed (host-protocol.ts). It can
 * start, stop and drive desktops, move their files, read the alerts, and pass the web app's egress-policy calls to
 * the egress proxy's control socket. Nothing else: no shell on the host, no Docker, no database, no app secrets.
 */
export interface ApiOptions {
  secret: string;
  vms: VmManager;
  alerts: Alerts;
  /** The egress proxy's control socket (DESK_EGRESS_CONTROL_SOCKET); its own bearer token comes from the web app. */
  egressSocket?: string;
}

const MAX_JSON = 8 * 1024 * 1024;
const MAX_UPLOAD = 200 * 1024 * 1024;
const MAX_HOME = 8 * 1024 * 1024 * 1024;
const EGRESS_PATHS = /^\/(__desk|__events|__robots|__relay)(\?|$)/;

function readBody(req: http.IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const parts: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > max) {
        reject(new HttpishError(413, "too big"));
        req.destroy();
        return;
      }
      parts.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(parts)));
    req.on("error", reject);
  });
}

/** The request body as chunks, at most `max` bytes in all. */
async function* limited(req: http.IncomingMessage, max: number): AsyncIterable<Buffer> {
  let n = 0;
  for await (const c of req as AsyncIterable<Buffer>) {
    n += c.length;
    if (n > max) throw new HttpishError(413, "too big");
    yield c;
  }
}

const json = (res: http.ServerResponse, status: number, body: unknown) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};

export function createDeskHostApi(o: ApiOptions): http.Server {
  const nonces = new NonceCache();
  let lastRefusedAlert = 0;
  const refused = (why: string, route: string) => {
    if (Date.now() - lastRefusedAlert < 60_000) return;
    lastRefusedAlert = Date.now();
    o.alerts.raise("refused", `${why}: ${route.slice(0, 120)}`);
  };

  return http.createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const route = `${method} ${url}`;
    try {
      const stream = STREAM_ROUTES.some((r) => r.test(route));
      const body = stream ? undefined : await readBody(req, MAX_JSON);
      const auth = verifyRequest(
        o.secret,
        req.headers[AUTH_HEADER] as string | undefined,
        method,
        url,
        stream ? "stream" : body,
        nonces,
      );
      if (!auth.ok) {
        refused(auth.why, route);
        return json(res, 401, { error: auth.why });
      }
      const u = new URL(url, "http://desk-host");
      const p = u.pathname;
      const b = () => (body?.length ? (JSON.parse(body.toString("utf8")) as Record<string, any>) : {});

      if (method === "GET" && p === "/v1/health") return json(res, 200, { ok: true, vm: true, ...o.vms.status() });
      if (method === "GET" && p === "/v1/alerts")
        return json(res, 200, { alerts: o.alerts.recent(u.searchParams.get("since") ?? undefined) });
      if (p.startsWith("/v1/egress/")) return egress(req, res, url.slice("/v1/egress".length), body);
      if (method === "POST" && p === "/v1/desks") return json(res, 200, await o.vms.start(cleanSpec(b().spec)));
      if (method === "POST" && p === "/v1/homes") {
        const j = b();
        await o.vms.ensureHome(String(j.volume ?? ""), Number(j.quotaBytes));
        return json(res, 200, { ok: true });
      }
      const home = /^\/v1\/homes\/([A-Za-z0-9_.-]+)$/.exec(p);
      if (method === "DELETE" && home?.[1]) {
        await o.vms.removeHome(home[1]);
        return json(res, 200, { ok: true });
      }

      const m = /^\/v1\/desks\/([A-Za-z0-9_.-]+)(\/[a-z-]+)?$/.exec(p);
      const id = m?.[1] ?? "";
      if (!m || !DESK_ID.test(id)) return json(res, 404, { error: "not found" });
      const what = m[2] ?? "";
      if (method === "GET" && what === "") return json(res, 200, { running: await o.vms.running(id) });
      if (method === "POST" && what === "/stop") {
        await o.vms.stop(id);
        return json(res, 200, { ok: true });
      }
      if (method === "POST" && what === "/call") {
        const j = b();
        const args = j.args && typeof j.args === "object" ? (j.args as Record<string, unknown>) : {};
        try {
          return json(res, 200, await o.vms.session(id).call(String(j.tool ?? ""), args));
        } catch (e) {
          return json(res, 422, { error: (e as Error).message.slice(0, 2000) });
        }
      }
      if (method === "GET" && what === "/recording") {
        const r = await o.vms.execCollect(id, ["deskctl", "recording"], 200 * 1024 * 1024, 180_000).catch(() => null);
        if (!r || r.out.length <= 1000) {
          res.writeHead(204).end();
          return;
        }
        res.writeHead(200, { "content-type": "video/mp4", "content-length": r.out.length });
        return res.end(r.out);
      }
      if (method === "GET" && what === "/downloads") {
        const name = u.searchParams.get("name") ?? "";
        return pipeOut(res, id, ["deskctl", "cat-download", name], 6 * 3_600_000);
      }
      if (method === "GET" && what === "/home") return pipeOut(res, id, ["deskctl", "home-snapshot"], 30 * 60_000);
      if (method === "PUT" && what === "/uploads") {
        const name = u.searchParams.get("name") ?? "";
        const parts: Buffer[] = [];
        const code = await o.vms.exec(id, ["deskctl", "put-upload", name], {
          stdin: limited(req, MAX_UPLOAD),
          onChunk: (c) => void parts.push(c),
          timeoutMs: 120_000,
        });
        const path = Buffer.concat(parts).toString("utf8").trim();
        if (code !== 0 || !path.startsWith("/tmp/uploads/")) return json(res, 500, { error: "upload failed" });
        return json(res, 200, { path });
      }
      if (method === "PUT" && what === "/home") {
        const code = await o.vms.exec(id, ["deskctl", "home-restore"], {
          stdin: limited(req, MAX_HOME),
          onChunk: () => {},
          timeoutMs: 30 * 60_000,
        });
        if (code !== 0) return json(res, 500, { error: `the snapshot could not be restored (exit ${code})` });
        return json(res, 200, { ok: true });
      }
      if (method === "GET" && what === "/home-size") {
        const r = await o.vms.execCollect(id, ["deskctl", "home-size"], 4096, 120_000);
        return json(res, 200, { bytes: Number(r.out.toString("utf8").trim()) || 0 });
      }
      if (method === "POST" && what === "/home-clean") {
        await o.vms.execCollect(id, ["deskctl", "home-clean-apps"], 4096, 120_000);
        return json(res, 200, { ok: true });
      }
      if (method === "GET" && what === "/status") {
        const after = Math.max(0, Math.floor(Number(u.searchParams.get("after")) || 0));
        const r = await o.vms.execCollect(id, ["deskctl", "status", String(after)], 4 * 1024 * 1024, 15_000);
        const j = JSON.parse(r.out.toString("utf8") || "{}") as Record<string, unknown>;
        return json(res, 200, {
          files: Array.isArray(j.files) ? j.files : [],
          requests: Array.isArray(j.requests) ? j.requests : [],
          next: Number(j.next ?? after),
        });
      }
      if (method === "POST" && what === "/selftest") {
        // The escape test's probes (infra/desk-host/escape-test.sh): fixed checks as root in the guest.
        const j = b();
        const list = (v: unknown) =>
          Array.isArray(v)
            ? v.filter((x): x is string => typeof x === "string" && /^[\w.:[\]-]{3,80}$/.test(x)).slice(0, 64)
            : [];
        const s = await o.vms.open(id, {
          op: "selftest",
          tcp: list(j.tcp),
          proxy: typeof j.proxy === "string" ? j.proxy : undefined,
          via_proxy: list(j.via_proxy),
        });
        return json(res, 200, await readJsonLine(s, 120_000).finally(() => s.destroy()));
      }
      if (method === "POST" && what === "/run") {
        // The bot terminal: output as frames, then the exit code (guest-protocol.ts framing).
        const j = b();
        const t = Math.min(120, Math.max(1, Math.floor(Number(j.timeoutS) || 30)));
        const argv = [
          "desk-run",
          "--timeout",
          String(t),
          "--cwd",
          String(j.cwd ?? "/home/desk"),
          "--",
          String(j.cmd ?? ""),
        ];
        res.writeHead(200, { "content-type": "application/octet-stream" });
        const code = await o.vms
          .exec(id, argv, {
            timeoutMs: (t + 20) * 1000,
            onChunk: (c) => {
              for (let i = 0; i < c.length; i += 65536) res.write(encodeFrame(FRAME.OUTPUT, c.subarray(i, i + 65536)));
            },
          })
          .catch(() => 124);
        return res.end(exitFrame(code));
      }
      return json(res, 404, { error: "not found" });
    } catch (e) {
      const status = e instanceof HttpishError ? e.status : 500;
      if (!res.headersSent) json(res, status, { error: (e as Error).message.slice(0, 500) });
      else res.destroy();
    }
  });

  async function pipeOut(res: http.ServerResponse, id: string, argv: string[], timeoutMs: number) {
    let started = false;
    const code = await o.vms.exec(id, argv, {
      timeoutMs,
      onChunk: async (c) => {
        if (!started) {
          started = true;
          res.writeHead(200, { "content-type": "application/octet-stream" });
        }
        if (!res.write(c)) await new Promise((r) => res.once("drain", r));
      },
    });
    if (code !== 0) {
      if (!started) return json(res, 404, { error: `${argv[1]} failed (exit ${code})` });
      return res.destroy();
    }
    if (!started) res.writeHead(200, { "content-type": "application/octet-stream" });
    res.end();
  }

  function egress(req: http.IncomingMessage, res: http.ServerResponse, path: string, body?: Buffer) {
    if (!o.egressSocket || !EGRESS_PATHS.test(path)) return json(res, 404, { error: "not found" });
    const up = http.request(
      {
        socketPath: o.egressSocket,
        method: req.method,
        path,
        headers: {
          authorization: String(req.headers.authorization ?? ""),
          "content-type": "application/json",
          ...(body?.length ? { "content-length": body.length } : {}),
        },
      },
      (r) => {
        res.writeHead(r.statusCode ?? 502, { "content-type": String(r.headers["content-type"] ?? "application/json") });
        r.pipe(res);
      },
    );
    up.on("error", () => json(res, 502, { error: "the egress proxy did not answer" }));
    up.end(body?.length ? body : undefined);
  }
}

/**
 * The live screen and the terminal (packages/desk/src/proxy.ts, the same pages and view tokens as before), now
 * reaching a desktop through its vsock channel. nginx routes /desk/ to this listener (a unix socket). A token is
 * honoured only for a desktop that is running here and belongs to the token's workspace.
 */
export function createViewServer(o: { key: Buffer; vms: VmManager; frameAncestors?: string }): http.Server {
  const owned = (c: ViewClaims) => {
    const d = o.vms.desks.get(c.k);
    if (!d || d.tenantId !== c.t) throw new Error("no such desktop");
    return d;
  };
  return createDeskProxy({
    key: o.key,
    frameAncestors: o.frameAncestors,
    pipe: (c) =>
      lazyDuplex(
        (async () => {
          owned(c);
          return o.vms.open(c.k, { op: "vnc" });
        })(),
      ),
    shell: async (c, size) => {
      owned(c);
      return o.vms.shell(c.k, size.cols, size.rows);
    },
  });
}
