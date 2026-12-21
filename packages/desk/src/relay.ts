import type http from "node:http";
import type { Duplex } from "node:stream";
import { FRAME, Mux, PROTOCOL_VERSION, type RelayStream, verifyTicket } from "./relay-protocol.ts";
import { acceptWebSocket, type WsConn } from "./ws.ts";

/**
 * The server end of Inferazo Connect ("Route Bot's traffic through this computer"), inside the desk egress proxy.
 *
 * A person runs the Inferazo Connect client on their own computer. It opens ONE outbound WebSocket to
 * wss://<app>/connect/tunnel (nginx → the egress proxy's connect port) and sends a hello with a ticket the web app
 * signed for that device (relay-protocol.ts; the device token never comes here). The hub keeps one tunnel per device.
 *
 * When a desktop whose session the web app registered with a route ({tenant, user, devices}) opens a site, the egress
 * proxy first applies all of its own rules, then asks pick() for a tunnel of THAT user in THAT workspace among the
 * devices the web app listed, and opens a stream through it: the website sees the person's own internet address.
 * Caps per tunnel: concurrent streams, new streams per minute, inbound bandwidth (credit held back). Revoking a
 * device in the web app drops its tunnel here (DELETE /__relay on the control port) and its next ticket is refused.
 */
export interface Route {
  tenantId: string;
  userId: string;
  /** Device ids the web app says are this person's and not revoked. */
  devices: string[];
}

export interface RelayHubOptions {
  key: Buffer;
  maxStreams?: number;
  maxNewPerMinute?: number;
  /** Inbound bytes per second per tunnel (0 = no cap). */
  maxBytesPerSec?: number;
  openTimeoutMs?: number;
  pingMs?: number;
  /** A tunnel is dropped after this long (the client reconnects with a new ticket, so revocations are re-checked). */
  maxAgeMs?: number;
  helloTimeoutMs?: number;
  log?: (msg: string, f?: Record<string, unknown>) => void;
}

export interface Tunnel {
  deviceId: string;
  userId: string;
  tenantId: string;
  name: string;
  platform: string;
  version: string;
  connectedAt: number;
  lastSeen: number;
  /** Streams opened since it connected (the "connections routed" count). */
  routed: number;
  refused: number;
  bytesIn: number;
  bytesOut: number;
  conn: WsConn;
  mux: Mux;
  nextId: number;
  pending: Map<number, { ok: (s: RelayStream) => void; no: (e: Error) => void; timer: NodeJS.Timeout }>;
  opens: number[];
  meter: { tokens: number; last: number };
}

export class RelayRefused extends Error {
  readonly reason: string;
  constructor(reason: string) {
    super(`refused by the connected computer: ${reason}`);
    this.reason = reason;
  }
}
export class RelayUnavailable extends Error {}

export function createRelayHub(o: RelayHubOptions) {
  const tunnels = new Map<string, Tunnel>();
  const maxStreams = o.maxStreams ?? 64;
  const maxNew = o.maxNewPerMinute ?? 600;
  const rate = o.maxBytesPerSec ?? 8 * 1024 * 1024;
  const log = o.log ?? (() => {});

  const delayFor = (t: Tunnel) => (n: number) => {
    if (!rate) return 0;
    const now = Date.now();
    t.meter.tokens = Math.min(rate, t.meter.tokens + ((now - t.meter.last) * rate) / 1000);
    t.meter.last = now;
    t.meter.tokens -= n;
    return t.meter.tokens >= 0 ? 0 : Math.ceil((-t.meter.tokens / rate) * 1000);
  };

  function drop(deviceId: string, why: string): boolean {
    const t = tunnels.get(deviceId);
    if (!t) return false;
    tunnels.delete(deviceId);
    for (const p of t.pending.values()) {
      clearTimeout(p.timer);
      p.no(new RelayUnavailable(why));
    }
    t.pending.clear();
    t.mux.closeAll();
    try {
      t.conn.send(JSON.stringify({ t: "bye", why }));
      t.conn.close(1000, why.slice(0, 60));
    } catch {}
    log("connect tunnel closed", { device: deviceId, why });
    return true;
  }

  /** A WebSocket that may become a tunnel: it has helloTimeoutMs to present a valid ticket. */
  function accept(conn: WsConn) {
    let t: Tunnel | null = null;
    const hello = setTimeout(() => {
      if (!t) conn.close(4001, "no hello");
    }, o.helloTimeoutMs ?? 10_000);
    hello.unref?.();
    conn.onClose(() => {
      clearTimeout(hello);
      if (t && tunnels.get(t.deviceId) === t) drop(t.deviceId, "disconnected");
    });
    conn.onMessage((data, text) => {
      if (t) t.lastSeen = Date.now();
      if (text) {
        let m: Record<string, unknown> = {};
        try {
          m = JSON.parse(data.toString("utf8"));
        } catch {
          return conn.close(4002, "bad message");
        }
        if (m.t === "pong" || m.t === "ping") {
          if (m.t === "ping") conn.send(JSON.stringify({ t: "pong" }));
          return;
        }
        if (m.t === "hello" && !t) {
          const tk = verifyTicket(o.key, m.ticket);
          if (!tk) {
            conn.send(JSON.stringify({ t: "bye", why: "ticket" }));
            return conn.close(4003, "ticket");
          }
          clearTimeout(hello);
          if (tunnels.has(tk.d)) drop(tk.d, "replaced by a newer connection");
          const c = (m.client ?? {}) as Record<string, unknown>;
          const nt: Tunnel = {
            deviceId: tk.d,
            userId: tk.u,
            tenantId: tk.t,
            name: tk.n,
            platform: String(c.platform ?? "").slice(0, 40),
            version: String(c.version ?? "").slice(0, 40),
            connectedAt: Date.now(),
            lastSeen: Date.now(),
            routed: 0,
            refused: 0,
            bytesIn: 0,
            bytesOut: 0,
            conn,
            mux: null as unknown as Mux,
            nextId: 1,
            pending: new Map(),
            opens: [],
            meter: { tokens: rate, last: Date.now() },
          };
          nt.mux = new Mux((b) => conn.send(b), delayFor(nt));
          t = nt;
          tunnels.set(tk.d, nt);
          conn.send(JSON.stringify({ t: "welcome", v: PROTOCOL_VERSION, device: tk.d, maxStreams }));
          log("connect tunnel open", { device: tk.d, tenant_id: tk.t });
          return;
        }
        return;
      }
      if (!t) return conn.close(4001, "hello first");
      const f = data.length >= 5 ? { type: data[0] ?? 0, id: data.readUInt32BE(1), payload: data.subarray(5) } : null;
      if (!f) return;
      if (f.type === FRAME.OPENED || f.type === FRAME.REFUSED) {
        const p = t.pending.get(f.id);
        if (!p) return;
        t.pending.delete(f.id);
        clearTimeout(p.timer);
        if (f.type === FRAME.OPENED) {
          t.routed++;
          const s = t.mux.make(f.id);
          const tt = t;
          s.on("close", () => {
            tt.bytesIn += s.bytesIn;
            tt.bytesOut += s.bytesOut;
          });
          p.ok(s);
        } else {
          t.refused++;
          p.no(new RelayRefused(f.payload.toString("utf8").slice(0, 40) || "refused"));
        }
        return;
      }
      if (f.type === FRAME.OPEN) return t.mux.frame(FRAME.RESET, f.id); // only the server opens streams
      if (!t.mux.route(f.type, f.id, f.payload) && f.type !== FRAME.RESET) t.mux.frame(FRAME.RESET, f.id);
    });
  }

  function handleUpgrade(req: http.IncomingMessage, socket: Duplex, head: Buffer) {
    const conn = acceptWebSocket(req, socket, head);
    if (conn) accept(conn);
  }

  /** This person's tunnel to use (the newest of the listed devices), or null: then the server's own network is used. */
  function pick(route: Route | null | undefined): Tunnel | null {
    if (!route) return null;
    let best: Tunnel | null = null;
    for (const id of route.devices) {
      const t = tunnels.get(id);
      if (!t || t.userId !== route.userId || t.tenantId !== route.tenantId) continue;
      if (!best || t.connectedAt > best.connectedAt) best = t;
    }
    return best;
  }

  /** Open host:port through the tunnel. RelayRefused: the client said no; RelayUnavailable: busy, gone or slow. */
  function open(t: Tunnel, host: string, port: number): Promise<RelayStream> {
    if (tunnels.get(t.deviceId) !== t) return Promise.reject(new RelayUnavailable("gone"));
    const now = Date.now();
    t.opens = t.opens.filter((x) => now - x < 60_000);
    if (t.mux.streams.size + t.pending.size >= maxStreams)
      return Promise.reject(new RelayUnavailable("too many connections"));
    if (t.opens.length >= maxNew) return Promise.reject(new RelayUnavailable("too many new connections"));
    t.opens.push(now);
    const id = t.nextId;
    t.nextId = (t.nextId + 2) % 0xffffffff || 1;
    return new Promise((ok, no) => {
      const timer = setTimeout(() => {
        t.pending.delete(id);
        no(new RelayUnavailable("no answer"));
      }, o.openTimeoutMs ?? 15_000);
      timer.unref?.();
      t.pending.set(id, { ok, no, timer });
      t.mux.frame(FRAME.OPEN, id, Buffer.from(JSON.stringify({ host, port })));
    });
  }

  const pinger = setInterval(() => {
    const now = Date.now();
    const ping = o.pingMs ?? 25_000;
    for (const t of [...tunnels.values()]) {
      if (now - t.lastSeen > ping * 3) drop(t.deviceId, "no answer");
      else if (now - t.connectedAt > (o.maxAgeMs ?? 12 * 3600_000)) drop(t.deviceId, "reconnect");
      else t.conn.send(JSON.stringify({ t: "ping" }));
    }
  }, o.pingMs ?? 25_000);
  pinger.unref?.();

  const summary = (t: Tunnel) => ({
    deviceId: t.deviceId,
    userId: t.userId,
    tenantId: t.tenantId,
    name: t.name,
    platform: t.platform,
    version: t.version,
    connectedAt: t.connectedAt,
    lastSeen: t.lastSeen,
    routed: t.routed,
    refused: t.refused,
    active: t.mux.streams.size,
    bytesIn: t.bytesIn + [...t.mux.streams.values()].reduce((n, s) => n + s.bytesIn, 0),
    bytesOut: t.bytesOut + [...t.mux.streams.values()].reduce((n, s) => n + s.bytesOut, 0),
  });

  return {
    tunnels,
    accept,
    handleUpgrade,
    pick,
    open,
    drop,
    list(f: { tenantId?: string; userId?: string } = {}) {
      return [...tunnels.values()]
        .filter((t) => (!f.tenantId || t.tenantId === f.tenantId) && (!f.userId || t.userId === f.userId))
        .map(summary);
    },
    close() {
      clearInterval(pinger);
      for (const id of [...tunnels.keys()]) drop(id, "server stopping");
    },
  };
}

export type RelayHub = ReturnType<typeof createRelayHub>;
