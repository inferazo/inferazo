import http from "node:http";
import net from "node:net";
import {
  CODE_ROLE,
  checkCreate,
  checkExec,
  checkVolumeCreate,
  DESK_HOME_ROLE,
  DESK_VOLUME_ROLE,
  deskHomeOf,
  deskVolumeOf,
  PROXY_LABEL,
  type ProxyPolicy,
  RENDER_ROLE,
  Refused,
  route,
} from "./policy.ts";

/**
 * The HTTP side of the Docker socket proxy (see policy.ts for what is allowed). It listens on a unix socket
 * (or a port on an internal network) and forwards allowed calls to the real Docker socket, which only this
 * process mounts. Hijacked streams (attach, exec start: `docker run -i`, `docker exec -i`) are piped raw after the
 * same checks.
 */
export interface ProxyOptions {
  policy: ProxyPolicy;
  /** The real Docker Engine socket. */
  upstream: string;
  log?: (line: Record<string, unknown>) => void;
}

const MAX_BODY = 1024 * 1024;

function upstreamJson(o: ProxyOptions, method: string, path: string): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const r = http.request({ socketPath: o.upstream, method, path, timeout: 15_000 }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", () => {
        const text = Buffer.concat(chunks).toString("utf8");
        let body: unknown = null;
        try {
          body = text ? JSON.parse(text) : null;
        } catch {
          body = text;
        }
        resolve({ status: res.statusCode ?? 0, body });
      });
    });
    r.on("timeout", () => r.destroy(new Error("docker did not answer")));
    r.on("error", reject);
    r.end();
  });
}

function readBody(req: http.IncomingMessage): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let n = 0;
    req.on("data", (c: Buffer) => {
      n += c.length;
      if (n > MAX_BODY) {
        reject(new Refused("request body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parse(buf: Buffer): unknown {
  if (buf.length === 0) return {};
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    throw new Refused("the body must be JSON");
  }
}

class NotFound extends Error {}

export function createDockerProxy(o: ProxyOptions): http.Server {
  const execIds = new Map<string, number>();
  const log = o.log ?? ((l) => console.log(JSON.stringify({ tenant_id: "-", service: "docker-proxy", ...l })));

  const prune = () => {
    const now = Date.now();
    for (const [k, t] of execIds) if (now - t > 24 * 3_600_000) execIds.delete(k);
  };

  async function ownContainer(id: string): Promise<Record<string, string>> {
    const r = await upstreamJson(o, "GET", `/containers/${encodeURIComponent(id)}/json`);
    if (r.status === 404) throw new NotFound(`No such container: ${id}`);
    if (r.status >= 300) throw new Error(`inspect failed: ${r.status}`);
    const labels = (r.body?.Config?.Labels ?? {}) as Record<string, string>;
    if (labels[PROXY_LABEL] !== "1") throw new Refused("only sandboxes created through this proxy can be managed");
    return labels;
  }

  async function checkImageAndNetwork(body: Record<string, any>): Promise<void> {
    const want = o.policy.images.find((i) => i.name === body.Image);
    if (want?.id) {
      const r = await upstreamJson(o, "GET", `/images/${encodeURIComponent(String(body.Image))}/json`);
      const id = String(r.body?.Id ?? "");
      if (id !== want.id && id !== `sha256:${want.id.replace(/^sha256:/, "")}`)
        throw new Refused(`image ${body.Image} is not the pinned build`);
    }
    const netName = String(body.HostConfig?.NetworkMode ?? "");
    if (netName !== "none") {
      const r = await upstreamJson(o, "GET", `/networks/${encodeURIComponent(netName)}`);
      if (r.status !== 200 || r.body?.Internal !== true)
        throw new Refused(`network ${netName} is not an internal network`);
    }
  }

  /**
   * Agent computers per tenant (policy.desk.perTenant) and on the whole server (policy.desk.total): counts desks,
   * running or not. The web app keeps its own, lower cap (COMPUTERS_MAX_RUNNING) and queues; this is the backstop.
   */
  async function checkDeskCount(body: Record<string, any>): Promise<void> {
    const max = o.policy.desk.perTenant;
    const total = o.policy.desk.total;
    if (body.Labels?.["inferazo.role"] !== "desk") return;
    if (max > 0) {
      const filters = JSON.stringify({
        label: [`${PROXY_LABEL}=1`, "inferazo.role=desk", `inferazo.tenant=${body.Labels["inferazo.tenant"]}`],
      });
      const r = await upstreamJson(o, "GET", `/containers/json?all=1&filters=${encodeURIComponent(filters)}`);
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`container list failed: ${r.status}`);
      if (r.body.length >= max)
        throw new Refused(`this workspace already has ${r.body.length} agent computer(s); the limit is ${max}`);
    }
    if (total > 0) {
      const filters = JSON.stringify({ label: [`${PROXY_LABEL}=1`, "inferazo.role=desk"] });
      const r = await upstreamJson(o, "GET", `/containers/json?all=1&filters=${encodeURIComponent(filters)}`);
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`container list failed: ${r.status}`);
      if (r.body.length >= total)
        throw new Refused(`this server already runs ${r.body.length} agent computer(s); the limit is ${total}`);
    }
  }

  /** Running code workspaces per tenant (policy.code.perTenant). The web app stops the older one first. */
  async function checkCodeCount(body: Record<string, any>): Promise<void> {
    const max = o.policy.code.perTenant;
    if (body.Labels?.["inferazo.role"] !== CODE_ROLE || !(max > 0)) return;
    const filters = JSON.stringify({
      label: [`${PROXY_LABEL}=1`, `inferazo.role=${CODE_ROLE}`, `inferazo.tenant=${body.Labels["inferazo.tenant"]}`],
    });
    const r = await upstreamJson(o, "GET", `/containers/json?filters=${encodeURIComponent(filters)}`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`container list failed: ${r.status}`);
    if (r.body.length >= max)
      throw new Refused(`this workspace already has ${r.body.length} running code project(s); the limit is ${max}`);
  }

  /** A downloads or home volume made through this proxy (its labels), or Refused/NotFound. */
  async function ownVolume(name: string): Promise<Record<string, string>> {
    const r = await upstreamJson(o, "GET", `/volumes/${encodeURIComponent(name)}`);
    if (r.status === 404) throw new NotFound(`No such volume: ${name}`);
    if (r.status >= 300) throw new Error(`volume inspect failed: ${r.status}`);
    const labels = (r.body?.Labels ?? {}) as Record<string, string>;
    if (labels[PROXY_LABEL] !== "1" || ![DESK_VOLUME_ROLE, DESK_HOME_ROLE].includes(labels["inferazo.role"] ?? ""))
      throw new Refused("only desk volumes created through this proxy can be used");
    return labels;
  }

  /** A desk may mount only its own tenant's downloads and home volumes, and only when no other container has them. */
  async function checkDeskVolume(body: Record<string, any>): Promise<void> {
    for (const name of [deskVolumeOf(body), deskHomeOf(body)]) {
      if (!name) continue;
      const labels = await ownVolume(name).catch((e) => {
        throw e instanceof NotFound ? new Refused(`volume ${name} does not exist`) : e;
      });
      if (labels["inferazo.tenant"] !== body.Labels?.["inferazo.tenant"])
        throw new Refused("a desk may mount only its own workspace's volumes");
      const filters = JSON.stringify({ volume: [name] });
      const r = await upstreamJson(o, "GET", `/containers/json?all=1&filters=${encodeURIComponent(filters)}`);
      if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`container list failed: ${r.status}`);
      if (r.body.length > 0) throw new Refused(`volume ${name} is already in use`);
    }
  }

  /** Downloads volumes one tenant may hold at once (one per desk, plus one being cleaned up); home volumes apart. */
  async function checkVolumeCount(body: Record<string, any>): Promise<void> {
    const role = body.Labels["inferazo.role"];
    const max = role === DESK_HOME_ROLE ? o.policy.desk.homesPerTenant : o.policy.desk.perTenant;
    if (!(max > 0)) return;
    const filters = JSON.stringify({
      label: [`${PROXY_LABEL}=1`, `inferazo.role=${role}`, `inferazo.tenant=${body.Labels["inferazo.tenant"]}`],
    });
    const r = await upstreamJson(o, "GET", `/volumes?filters=${encodeURIComponent(filters)}`);
    const n = Array.isArray(r.body?.Volumes) ? r.body.Volumes.length : 0;
    if (r.status !== 200) throw new Error(`volume list failed: ${r.status}`);
    const limit = role === DESK_HOME_ROLE ? max : max + 1;
    if (n >= limit) throw new Refused(`this workspace already has ${n} ${role} volume(s)`);
  }

  /** Renders running per tenant (policy.render.perTenant); the web app queues the rest. */
  async function checkRenderCount(body: Record<string, any>): Promise<void> {
    const max = o.policy.render.perTenant;
    if (body.Labels?.["inferazo.role"] !== RENDER_ROLE || !(max > 0)) return;
    const filters = JSON.stringify({
      label: [`${PROXY_LABEL}=1`, `inferazo.role=${RENDER_ROLE}`, `inferazo.tenant=${body.Labels["inferazo.tenant"]}`],
    });
    const r = await upstreamJson(o, "GET", `/containers/json?filters=${encodeURIComponent(filters)}`);
    if (r.status !== 200 || !Array.isArray(r.body)) throw new Error(`container list failed: ${r.status}`);
    if (r.body.length >= max)
      throw new Refused(`this workspace already has ${r.body.length} render(s) running; the limit is ${max}`);
  }

  function forward(req: http.IncomingMessage, res: http.ServerResponse, body?: Buffer, onJson?: (j: any) => void) {
    const headers = { ...req.headers };
    if (body) headers["content-length"] = String(body.length);
    delete headers["transfer-encoding"];
    const up = http.request({ socketPath: o.upstream, method: req.method, path: req.url, headers }, (ur) => {
      if (onJson && (ur.statusCode ?? 500) < 300) {
        const chunks: Buffer[] = [];
        ur.on("data", (c: Buffer) => chunks.push(c));
        ur.on("end", () => {
          const buf = Buffer.concat(chunks);
          try {
            onJson(JSON.parse(buf.toString("utf8")));
          } catch {}
          res.writeHead(ur.statusCode ?? 500, ur.headers);
          res.end(buf);
        });
        return;
      }
      res.writeHead(ur.statusCode ?? 500, ur.headers);
      ur.pipe(res);
    });
    up.on("error", (e) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `docker-proxy: upstream error ${e.message}` }));
    });
    if (body) up.end(body);
    else req.pipe(up);
  }

  function refuse(res: http.ServerResponse, status: number, message: string, req: http.IncomingMessage) {
    log({ level: "warn", msg: "refused", method: req.method, path: req.url, why: message });
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify({ message: `refused by inferazo docker-proxy: ${message}` }));
  }

  /** Decide a request; returns what to do, or throws Refused/NotFound. */
  async function decide(req: http.IncomingMessage): Promise<{ body?: Buffer; onJson?: (j: any) => void }> {
    const r = route(req.method ?? "GET", req.url ?? "/");
    switch (r.kind) {
      case "ping":
        return {};
      case "create": {
        const checked = checkCreate(parse(await readBody(req)), o.policy);
        await checkImageAndNetwork(checked as Record<string, any>);
        await checkDeskCount(checked as Record<string, any>);
        await checkCodeCount(checked as Record<string, any>);
        await checkDeskVolume(checked as Record<string, any>);
        await checkRenderCount(checked as Record<string, any>);
        return { body: Buffer.from(JSON.stringify(checked)) };
      }
      case "volume-create": {
        const checked = checkVolumeCreate(parse(await readBody(req)));
        await checkVolumeCount(checked as Record<string, any>);
        return { body: Buffer.from(JSON.stringify(checked)) };
      }
      case "volume":
        await ownVolume(r.name);
        return {};
      case "container":
        await ownContainer(r.id);
        return {};
      case "exec-create": {
        const labels = await ownContainer(r.id);
        const buf = await readBody(req);
        checkExec(parse(buf), labels, o.policy);
        return {
          body: buf,
          onJson: (j) => {
            prune();
            if (typeof j?.Id === "string") execIds.set(j.Id, Date.now());
          },
        };
      }
      case "exec":
        if (!execIds.has(r.id)) throw new Refused("unknown exec session");
        return {};
      case "image-read":
        if (!o.policy.images.some((i) => i.name === r.name)) throw new Refused(`image ${r.name} is not allowed`);
        return {};
      case "network-read":
        if (!o.policy.networks.includes(r.name)) throw new Refused(`network ${r.name} is not allowed`);
        return {};
      default:
        throw new Refused(r.why);
    }
  }

  const server = http.createServer(async (req, res) => {
    try {
      const d = await decide(req);
      forward(req, res, d.body, d.onJson);
    } catch (e) {
      if (e instanceof Refused) refuse(res, 403, e.message, req);
      else if (e instanceof NotFound) refuse(res, 404, e.message, req);
      else refuse(res, 502, (e as Error).message, req);
    }
  });

  // attach and exec start hijack the connection: check, then pipe raw bytes both ways.
  server.on("upgrade", async (req: http.IncomingMessage, socket: net.Socket, head: Buffer) => {
    const r = route(req.method ?? "GET", req.url ?? "/");
    try {
      if (r.kind === "container" && r.action === "attach") await ownContainer(r.id);
      else if (r.kind === "exec" && r.action === "start") {
        if (!execIds.has(r.id)) throw new Refused("unknown exec session");
      } else throw new Refused(`upgrade on ${req.method} ${req.url} is refused`);
    } catch (e) {
      log({ level: "warn", msg: "refused", method: req.method, path: req.url, why: (e as Error).message });
      socket.end(
        `HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\n\r\n${JSON.stringify({ message: `refused by inferazo docker-proxy: ${(e as Error).message}` })}`,
      );
      return;
    }
    const up = net.connect(o.upstream, () => {
      const lines = [`${req.method} ${req.url} HTTP/1.1`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      up.write(`${lines.join("\r\n")}\r\n\r\n`);
      if (head.length) up.write(head);
      socket.pipe(up);
      up.pipe(socket);
    });
    const close = () => {
      socket.destroy();
      up.destroy();
    };
    up.on("error", close);
    socket.on("error", close);
    up.on("close", () => socket.end());
    socket.on("close", () => up.end());
  });

  return server;
}
