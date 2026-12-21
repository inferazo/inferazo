import http from "node:http";
import type net from "node:net";

/**
 * The preview of a code workspace: the project's dev server, reached through the unix socket iz-supervise opens in
 * the project's /sock folder (the container has no network), shown at
 *
 *     /ask/code/preview/<projectId>/<key>/...
 *
 * next.config.ts rewrites that path to this small server (127.0.0.1:CODE_PREVIEW_PORT, started by
 * instrumentation.ts in the web process), so HTTP and websockets (Vite/Next HMR) go through the web app's own port
 * and nginx needs no change. The key is random, made each time the workspace starts, and handed out only by the
 * signed-in API to people who can open the project; it dies with the workspace (15 minutes idle at most).
 *
 * The preview runs code nobody reviewed, on the app's own host. So on that host every response gets
 * `Content-Security-Policy: sandbox allow-scripts ...` without allow-same-origin: the page runs as an opaque origin
 * and cannot read the app's cookies or storage or call the app's API as the person. Requests from it carry no
 * cookies, which is why the key is in the path. Set-Cookie from the preview is dropped (it could otherwise set
 * cookies on the app's host), the person's cookies are never forwarded into the sandbox, and a small script gives
 * the page in-memory localStorage/sessionStorage/document.cookie, which an opaque origin lacks.
 * With CODE_PREVIEW_DOMAIN set (wildcard DNS + certificate, docs/code-workspace.md) previews are served from
 * p-<id>.<domain>, a different origin, and need none of that.
 */
export interface PreviewTarget {
  tenantId: string;
  key: string;
  sock: string;
  /** Strip /ask/code/preview/<id>/<key> before forwarding (servers that cannot take a base path). */
  stripBase: boolean;
  port: number;
  touch(): void;
}

export const PREVIEW_PREFIX = "/ask/code/preview/";

export function previewBase(projectId: string, key: string): string {
  return `${PREVIEW_PREFIX}${projectId}/${key}/`;
}

type Registry = Map<string, PreviewTarget>;
const G = globalThis as unknown as { __izPreview?: Registry };
export function previewRegistry(): Registry {
  if (!G.__izPreview) G.__izPreview = new Map();
  return G.__izPreview;
}

/**
 * The project, key and the rest of a preview path. Next's rewrite drops a trailing slash ("/…/<key>/" arrives as
 * "/…/<key>"), so the rest is at least "/" and the dev server always sees its base with the slash.
 */
export function parsePreviewPath(url: string): { projectId: string; key: string; rest: string } | null {
  const m = /^\/ask\/code\/preview\/([A-Za-z0-9-]{8,64})\/([A-Za-z0-9_-]{16,64})(\/[^?#]*)?(\?[^#]*)?$/.exec(url);
  if (!m?.[1] || !m[2]) return null;
  return { projectId: m[1], key: m[2], rest: (m[3] ?? "/") + (m[4] ?? "") };
}

/** In-memory stand-ins for storage and cookies, for pages served as an opaque origin (CSP sandbox). */
export const STORAGE_SHIM = `<script>(function(){try{window.localStorage.length;return}catch(e){}function S(){var d=Object.create(null);return{getItem:function(k){return k in d?d[k]:null},setItem:function(k,v){d[k]=String(v)},removeItem:function(k){delete d[k]},clear:function(){d=Object.create(null)},key:function(i){return Object.keys(d)[i]||null},get length(){return Object.keys(d).length}}}try{Object.defineProperty(window,"localStorage",{value:S(),configurable:true});Object.defineProperty(window,"sessionStorage",{value:S(),configurable:true})}catch(e){}try{var c="";Object.defineProperty(document,"cookie",{get:function(){return c},set:function(v){var p=String(v).split(";")[0];c=c?c+"; "+p:p},configurable:true})}catch(e){}})();</script>`;

export function injectShim(html: string): string {
  const m = /<head(\s[^>]*)?>/i.exec(html);
  if (m) return html.slice(0, m.index + m[0].length) + STORAGE_SHIM + html.slice(m.index + m[0].length);
  return STORAGE_SHIM + html;
}

const SANDBOX_CSP = "sandbox allow-scripts allow-forms allow-modals allow-popups allow-downloads allow-pointer-lock";

/** Headers the preview may not send back to the browser, and the ones we add. */
export function responseHeaders(
  h: http.IncomingHttpHeaders,
  o: { isolated: boolean; frameAncestors: string },
): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = { ...h };
  for (const k of ["set-cookie", "clear-site-data", "x-frame-options", "service-worker-allowed", "content-length"]) {
    delete out[k];
  }
  const csp = [`frame-ancestors ${o.frameAncestors}`];
  if (!o.isolated) csp.push(SANDBOX_CSP);
  const existing = out["content-security-policy"];
  (out as Record<string, string | string[]>)["content-security-policy"] = [
    ...(existing ? (Array.isArray(existing) ? existing.map(String) : [String(existing)]) : []),
    csp.join("; "),
  ];
  out["access-control-allow-origin"] = "*";
  out["referrer-policy"] = "no-referrer";
  out["x-content-type-options"] = "nosniff";
  return out;
}

/** Request headers passed into the sandbox: never the person's cookies or the proxy's forwarding headers. */
export function requestHeaders(h: http.IncomingHttpHeaders, port: number): http.OutgoingHttpHeaders {
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(h)) {
    if (v === undefined) continue;
    if (/^(cookie|authorization|origin|referer|host|connection|upgrade|accept-encoding|forwarded)$/i.test(k)) continue;
    if (/^(x-forwarded-|x-real-ip|sec-fetch-|x-middleware|x-invoke|x-matched)/i.test(k)) continue;
    out[k] = v;
  }
  out.host = `localhost:${port}`;
  out["accept-encoding"] = "identity";
  return out;
}

function page(res: http.ServerResponse, status: number, title: string, text: string, refresh = false) {
  res.writeHead(status, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
    "content-security-policy": "sandbox; default-src 'none'; style-src 'unsafe-inline'",
  });
  res.end(
    `<!doctype html><meta charset="utf-8">${refresh ? '<meta http-equiv="refresh" content="3">' : ""}<title>${title}</title><body style="font:15px system-ui;color:#444;padding:2rem"><h2 style="font-weight:600">${title}</h2><p>${text}</p></body>`,
  );
}

export interface PreviewServerOptions {
  registry?: Registry;
  /** Origins allowed to frame previews (default 'self'). */
  frameAncestors?: string;
  /** Previews served from a separate origin (CODE_PREVIEW_DOMAIN): the Host ends with this. */
  isolatedDomain?: string;
}

export function createPreviewServer(o: PreviewServerOptions = {}): http.Server {
  const reg = () => o.registry ?? previewRegistry();
  const ancestors = o.frameAncestors ?? "'self'";
  const isolated = (req: http.IncomingMessage) =>
    !!o.isolatedDomain && String(req.headers["x-forwarded-host"] ?? req.headers.host ?? "").endsWith(o.isolatedDomain);

  const find = (url: string) => {
    const hit = parsePreviewPath(url);
    if (!hit) return null;
    const t = reg().get(hit.projectId);
    if (!t || t.key !== hit.key) return { hit, t: null };
    return { hit, t };
  };

  const server = http.createServer((req, res) => {
    const f = find(req.url ?? "");
    if (!f) return page(res, 404, "Not a preview address", "Open the project in Ask → Code.");
    if (!f.t)
      return page(
        res,
        404,
        "This preview has stopped",
        "Workspaces stop after 15 minutes without use, and each start makes a new preview address. Open the project in Ask → Code to start it again.",
      );
    const t = f.t;
    t.touch();
    const path = t.stripBase ? f.hit.rest : `${PREVIEW_PREFIX}${f.hit.projectId}/${f.hit.key}${f.hit.rest}`;
    const iso = isolated(req);
    const up = http.request(
      { socketPath: t.sock, method: req.method, path, headers: requestHeaders(req.headers, t.port), timeout: 120_000 },
      (ur) => {
        const headers = responseHeaders(ur.headers, { isolated: iso, frameAncestors: ancestors });
        const type = String(ur.headers["content-type"] ?? "");
        if (!iso && type.includes("text/html") && !ur.headers["content-encoding"]) {
          const chunks: Buffer[] = [];
          let n = 0;
          ur.on("data", (c: Buffer) => {
            n += c.length;
            chunks.push(c);
          });
          ur.on("end", () => {
            const body =
              n > 5_000_000 ? Buffer.concat(chunks) : Buffer.from(injectShim(Buffer.concat(chunks).toString("utf8")));
            res.writeHead(ur.statusCode ?? 502, headers);
            res.end(body);
          });
          return;
        }
        res.writeHead(ur.statusCode ?? 502, headers);
        ur.pipe(res);
      },
    );
    up.on("timeout", () => up.destroy(new Error("timeout")));
    up.on("error", () => {
      if (res.headersSent) return res.end();
      page(
        res,
        502,
        "Starting the preview…",
        "The dev server is not answering yet. This page tries again every 3 seconds.",
        true,
      );
    });
    req.pipe(up);
  });

  server.on("upgrade", (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    socket.on("error", () => {});
    const f = find(req.url ?? "");
    if (!f?.t) {
      socket.end("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
      return;
    }
    const t = f.t;
    const path = t.stripBase ? f.hit.rest : `${PREVIEW_PREFIX}${f.hit.projectId}/${f.hit.key}${f.hit.rest}`;
    const headers = requestHeaders(req.headers, t.port);
    headers.connection = "Upgrade";
    headers.upgrade = String(req.headers.upgrade ?? "websocket");
    headers.origin = `http://localhost:${t.port}`;
    const up = http.request({ socketPath: t.sock, method: req.method ?? "GET", path, headers });
    up.on("upgrade", (ures, usock, uhead) => {
      const lines = [`HTTP/1.1 ${ures.statusCode ?? 101} ${ures.statusMessage ?? "Switching Protocols"}`];
      for (let i = 0; i < ures.rawHeaders.length; i += 2) {
        const k = ures.rawHeaders[i] ?? "";
        if (/^set-cookie$/i.test(k)) continue;
        lines.push(`${k}: ${ures.rawHeaders[i + 1]}`);
      }
      socket.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (uhead.length) socket.write(uhead);
      if (head.length) usock.write(head);
      usock.pipe(socket);
      socket.pipe(usock);
      usock.on("error", () => socket.destroy());
      socket.on("close", () => usock.destroy());
    });
    up.on("response", (r) => {
      socket.end(`HTTP/1.1 ${r.statusCode ?? 502} Refused\r\nconnection: close\r\n\r\n`);
    });
    up.on("error", () => socket.end("HTTP/1.1 502 Bad Gateway\r\nconnection: close\r\n\r\n"));
    up.end();
  });
  return server;
}

let started: http.Server | null = null;

/** Start the preview server once per process (instrumentation.ts). */
export function startPreviewServer(env: Record<string, string | undefined> = process.env): http.Server | null {
  if (started) return started;
  const port = Number(env.CODE_PREVIEW_PORT ?? 3091);
  const appUrl = env.APP_URL ?? env.BETTER_AUTH_URL;
  let ancestors = "'self'";
  try {
    if (appUrl) ancestors = `'self' ${new URL(appUrl).origin}`;
  } catch {}
  started = createPreviewServer({ frameAncestors: ancestors, isolatedDomain: env.CODE_PREVIEW_DOMAIN || undefined });
  started.on("error", (e) =>
    console.error(JSON.stringify({ tenant_id: "-", msg: "preview server", error: e.message })),
  );
  started.listen(port, "127.0.0.1");
  return started;
}
