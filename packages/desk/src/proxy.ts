import http from "node:http";
import { Duplex } from "node:stream";
// Relative, so `node packages/desk/src/proxy.ts` runs in the image without a package install.
import { execOpen, execResize, execStream, proxySocket } from "../../docker-proxy/src/client.ts";
import { type ViewClaims, verifyView, viewKey } from "./token.ts";
import { acceptWebSocket } from "./ws.ts";

/**
 * The desk proxy: the only way a browser reaches an agent computer's screen. Containers have no network,
 * so the proxy opens a byte pipe into the container: an exec of
 *   socat STDIO TCP:127.0.0.1:6080
 * over the Docker Engine API, through the Docker socket proxy (packages/docker-proxy)
 * (websockify serving noVNC inside) and speaks plain HTTP and WebSocket over it.
 *
 * URL: /desk/<token>/<path>. The token (packages/desk/src/token.ts) is signed by the web app for one tenant,
 * one computer and one container, expires in 10 minutes, and says whether the screen is view-only; noVNC's
 * view_only flag is forced from the token, so a view link cannot take over. Responses may be framed only by
 * the web app (frame-ancestors), never by other sites.
 *
 * Run: node packages/desk/src/proxy.ts (Node 24 strips the types), behind the same host as the web app at /desk/.
 */
export type PipeOpener = (claims: ViewClaims) => Duplex;

/** The interactive terminal inside the desk: `desk-run --shell` with a TTY (Landlock-confined bash, desk user). */
export type ShellOpener = (
  claims: ViewClaims,
  size: { cols: number; rows: number },
) => Promise<{ stream: Duplex; resize(cols: number, rows: number): Promise<void> }>;

export function dockerShell(socketPath = proxySocket()): ShellOpener {
  return async (c, size) => {
    const { id, stream } = await execOpen({
      socketPath,
      container: c.k,
      cmd: ["desk-run", "--shell"],
      user: "65534",
      tty: true,
      consoleSize: [size.rows, size.cols],
    });
    return { stream, resize: (cols, rows) => execResize(socketPath, id, rows, cols) };
  };
}

/** The page's messages (packages/terminal's protocol): keys typed, or a new size. */
function terminalMessage(text: string): { t: "in"; d: string } | { t: "resize"; cols: number; rows: number } | null {
  try {
    const m = JSON.parse(text) as Record<string, unknown>;
    if (m.t === "in" && typeof m.d === "string" && m.d.length <= 65536) return { t: "in", d: m.d };
    const cols = Math.floor(Number(m.cols));
    const rows = Math.floor(Number(m.rows));
    if (m.t === "resize" && cols >= 10 && cols <= 500 && rows >= 3 && rows <= 200) return { t: "resize", cols, rows };
  } catch {}
  return null;
}

/** noVNC inside the desk: an exec of socat over the Engine API, through the Docker socket proxy. */
export function dockerPipe(socketPath = proxySocket()): PipeOpener {
  return (c) => {
    const d = new PassThroughDuplex();
    execStream({ socketPath, container: c.k, cmd: ["socat", "STDIO", "TCP:127.0.0.1:6080"] }).then(
      (s) => d.attach(s),
      (e) => d.destroy(e),
    );
    return d;
  };
}

/** A Duplex that stands in for a stream that is still opening (the PipeOpener must answer at once). */
export function lazyDuplex(open: Promise<Duplex>): Duplex {
  const d = new PassThroughDuplex();
  open.then(
    (s) => d.attach(s),
    (e) => d.destroy(e as Error),
  );
  return d;
}

/** A Duplex that buffers until the exec stream is open, then forwards both ways. */
class PassThroughDuplex extends Duplex {
  private inner?: Duplex;
  private pending: { chunk: Buffer; cb: (e?: Error | null) => void }[] = [];
  attach(s: Duplex) {
    this.inner = s;
    s.on("data", (b: Buffer) => this.push(b));
    s.on("end", () => this.push(null));
    s.on("error", (e) => this.destroy(e));
    for (const p of this.pending.splice(0)) s.write(p.chunk, p.cb);
  }
  override _read() {}
  override _write(chunk: Buffer, _enc: BufferEncoding, cb: (e?: Error | null) => void) {
    if (this.inner) this.inner.write(chunk, cb);
    else this.pending.push({ chunk, cb });
  }
  override _final(cb: (e?: Error | null) => void) {
    this.inner?.end();
    cb();
  }
  override _destroy(err: Error | null, cb: (e?: Error | null) => void) {
    this.inner?.destroy();
    cb(err);
  }
}

function parse(url: string, key: Buffer): { claims: ViewClaims; rest: string } | null {
  const m = /^\/desk\/([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)(\/[^?#]*)?(\?.*)?$/.exec(url);
  if (!m?.[1]) return null;
  const claims = verifyView(m[1], key);
  if (!claims) return null;
  let rest = (m[2] ?? "/") + (m[3] ?? "");
  // view-only comes from the token, not the page
  if (/^\/vnc(_lite)?\.html/.test(rest)) {
    const u = new URL(rest, "http://x");
    u.searchParams.set("view_only", claims.v ? "1" : "0");
    rest = u.pathname + u.search;
  }
  if (rest.includes("..")) return null;
  return { claims, rest };
}

export function createDeskProxy(o: {
  key: Buffer;
  pipe: PipeOpener;
  shell?: ShellOpener;
  frameAncestors?: string;
}): http.Server {
  const ancestors = o.frameAncestors ?? "'self'";
  // noVNC's page loads ~40 small static files. Each request through a fresh exec pipe is slow and, all at once,
  // some fail (seen 17 Dec: ERR_NETWORK_CHANGED for a dozen files when the screen opened inside the app). The files
  // are the same in every desk (same image), so they are fetched a few at a time and kept in memory.
  const cache = new Map<string, { status: number; headers: http.OutgoingHttpHeaders; body: Buffer }>();
  let active = 0;
  const queue: (() => void)[] = [];
  const slot = () =>
    new Promise<() => void>((ok) => {
      const go = () => {
        active++;
        ok(() => {
          active--;
          queue.shift()?.();
        });
      };
      if (active < 4) go();
      else queue.push(go);
    });
  const send = (res: http.ServerResponse, hit: { status: number; headers: http.OutgoingHttpHeaders; body: Buffer }) => {
    res.writeHead(hit.status, {
      ...hit.headers,
      "content-security-policy": `frame-ancestors ${ancestors}`,
      "cache-control": "no-store",
      "content-length": hit.body.length,
    });
    res.end(hit.body);
  };
  const server = http.createServer(async (req, res) => {
    const hit = parse(req.url ?? "", o.key);
    if (!hit || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(hit ? 405 : 403, { "content-type": "text/plain" });
      res.end(
        hit
          ? "Method not allowed"
          : "This screen link is not valid or has expired. Open it again from Agent computers.",
      );
      return;
    }
    const key = hit.rest.split("?")[0] ?? "/";
    const cached = cache.get(key);
    if (cached) return send(res, cached);
    const release = await slot();
    const up = http.request(
      {
        createConnection: () => o.pipe(hit.claims) as never,
        method: "GET",
        path: hit.rest,
        headers: { host: "localhost", accept: req.headers.accept ?? "*/*", connection: "close" },
      },
      (pres) => {
        const chunks: Buffer[] = [];
        pres.on("data", (b: Buffer) => chunks.push(b));
        pres.on("error", () => {
          release();
          if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
          res.end();
        });
        pres.on("end", () => {
          release();
          const h = { ...pres.headers };
          delete h["x-frame-options"];
          delete h["transfer-encoding"];
          delete h["content-length"];
          delete h.connection;
          const got = { status: pres.statusCode ?? 502, headers: h, body: Buffer.concat(chunks) };
          // pages are not cached (the test proxy and noVNC both vary them by query); scripts, styles, images are
          if (got.status === 200 && !key.endsWith(".html") && got.body.length < 4 * 1024 * 1024) cache.set(key, got);
          send(res, got);
        });
      },
    );
    up.on("error", () => {
      release();
      if (!res.headersSent) res.writeHead(502, { "content-type": "text/plain" });
      res.end("The computer's screen did not answer. Is it running?");
    });
    up.end();
  });
  server.on("upgrade", (req, socket, head) => {
    const hit = parse(req.url ?? "", o.key);
    if (!hit) {
      socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
      return;
    }
    if (/^\/terminal(\?|$)/.test(hit.rest)) {
      // Only an admin's take-over link that carries the terminal claim; never a view link.
      if (!o.shell || hit.claims.v || hit.claims.s !== true) {
        socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
        return;
      }
      const q = new URL(hit.rest, "http://x").searchParams;
      const cols = Math.min(500, Math.max(10, Math.floor(Number(q.get("cols")) || 100)));
      const rows = Math.min(200, Math.max(3, Math.floor(Number(q.get("rows")) || 30)));
      const ws = acceptWebSocket(req, socket, head);
      if (!ws) return;
      const shell = o.shell;
      void shell(hit.claims, { cols, rows }).then(
        ({ stream, resize }) => {
          stream.on("data", (b: Buffer) => ws.send(b));
          const done = () => {
            ws.send(JSON.stringify({ t: "exit" }));
            ws.close();
          };
          stream.on("end", done);
          stream.on("close", done);
          stream.on("error", done);
          ws.onMessage((data, text) => {
            if (!text) return;
            const m = terminalMessage(data.toString("utf8"));
            if (m?.t === "in") stream.write(m.d);
            else if (m?.t === "resize") void resize(m.cols, m.rows).catch(() => {});
          });
          ws.onClose(() => stream.destroy());
        },
        (e) => {
          ws.send(JSON.stringify({ t: "error", d: String((e as Error).message).slice(0, 200) }));
          ws.close(1011);
        },
      );
      return;
    }
    const pipe = o.pipe(hit.claims);
    const lines = [`GET ${hit.rest} HTTP/1.1`, "Host: localhost"];
    for (const [k, v] of Object.entries(req.headers)) {
      if (k === "host" || k === "cookie" || k === "authorization" || v === undefined) continue;
      lines.push(`${k}: ${Array.isArray(v) ? v.join(", ") : v}`);
    }
    pipe.write(`${lines.join("\r\n")}\r\n\r\n`);
    if (head.length) pipe.write(head);
    socket.pipe(pipe).pipe(socket);
    const end = () => {
      socket.destroy();
      pipe.destroy();
    };
    socket.on("error", end);
    pipe.on("error", end);
    socket.on("close", end);
    pipe.on("close", end);
  });
  return server;
}

// Only when run as this file (`node proxy.ts`): never when bundled into another program (the desk host's bundle shares
// one import.meta.url across every module it contains).
if (import.meta.url === `file://${process.argv[1]}` && /\/proxy\.ts$/.test(process.argv[1] ?? "")) {
  const port = Number(process.env.DESK_PROXY_PORT ?? 3090);
  const host = process.env.DESK_PROXY_HOST ?? "127.0.0.1";
  createDeskProxy({
    key: viewKey(),
    pipe: dockerPipe(),
    shell: dockerShell(),
    frameAncestors: process.env.DESK_FRAME_ANCESTORS,
  }).listen(port, host, () =>
    console.log(JSON.stringify({ tenant_id: "-", level: "info", msg: "desk proxy listening", port })),
  );
}
