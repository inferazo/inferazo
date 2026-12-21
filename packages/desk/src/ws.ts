import { createHash } from "node:crypto";
import type http from "node:http";
import type { Duplex } from "node:stream";

/**
 * A small WebSocket server side (RFC 6455) for the desk proxy's terminal: the handshake, masked client frames
 * (text, binary, continuation, ping, close), unmasked server frames. No dependency, so the proxy still runs with
 * `node packages/desk/src/proxy.ts`. Frames over 1 MB close the connection.
 */
const GUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11";
const MAX_FRAME = 1024 * 1024;

export interface WsConn {
  send(data: Buffer | string): void;
  close(code?: number, reason?: string): void;
  onMessage(fn: (data: Buffer, text: boolean) => void): void;
  onClose(fn: () => void): void;
}

/** Answer the upgrade (101) and return the connection, or null after refusing a request that is not a WebSocket. */
export function acceptWebSocket(req: http.IncomingMessage, socket: Duplex, head: Buffer): WsConn | null {
  const key = req.headers["sec-websocket-key"];
  if (
    String(req.headers.upgrade ?? "").toLowerCase() !== "websocket" ||
    typeof key !== "string" ||
    !/^[A-Za-z0-9+/]{22}==$/.test(key) ||
    req.headers["sec-websocket-version"] !== "13"
  ) {
    socket.end("HTTP/1.1 400 Bad Request\r\n\r\n");
    return null;
  }
  const accept = createHash("sha1")
    .update(key + GUID)
    .digest("base64");
  socket.write(
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`,
  );
  return wrap(socket, head);
}

export function frame(opcode: number, payload: Buffer): Buffer {
  const n = payload.length;
  const head = n < 126 ? Buffer.alloc(2) : n < 65536 ? Buffer.alloc(4) : Buffer.alloc(10);
  head[0] = 0x80 | opcode;
  if (n < 126) head[1] = n;
  else if (n < 65536) {
    head[1] = 126;
    head.writeUInt16BE(n, 2);
  } else {
    head[1] = 127;
    head.writeBigUInt64BE(BigInt(n), 2);
  }
  return Buffer.concat([head, payload]);
}

function wrap(socket: Duplex, head: Buffer): WsConn {
  let buf: Buffer = head.length ? Buffer.from(head) : Buffer.alloc(0);
  let parts: Buffer[] = [];
  let partText = false;
  let closed = false;
  const onMsg: ((d: Buffer, t: boolean) => void)[] = [];
  const onEnd: (() => void)[] = [];
  const end = () => {
    if (closed) return;
    closed = true;
    for (const f of onEnd) f();
    socket.destroy();
  };
  const conn: WsConn = {
    send(data) {
      if (closed) return;
      const b = typeof data === "string" ? Buffer.from(data) : data;
      socket.write(frame(typeof data === "string" ? 1 : 2, b));
    },
    close(code = 1000, reason = "") {
      if (closed) return;
      const p = Buffer.alloc(2 + Buffer.byteLength(reason));
      p.writeUInt16BE(code, 0);
      p.write(reason, 2);
      socket.write(frame(8, p));
      end();
    },
    onMessage(fn) {
      onMsg.push(fn);
    },
    onClose(fn) {
      onEnd.push(fn);
    },
  };
  const parse = () => {
    for (;;) {
      if (buf.length < 2) return;
      const b0 = buf[0] ?? 0;
      const b1 = buf[1] ?? 0;
      const fin = (b0 & 0x80) !== 0;
      const op = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let at = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        at = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        const big = buf.readBigUInt64BE(2);
        if (big > BigInt(MAX_FRAME)) return conn.close(1009, "too big");
        len = Number(big);
        at = 10;
      }
      if (!masked) return conn.close(1002, "client frames must be masked");
      if (len > MAX_FRAME) return conn.close(1009, "too big");
      if (buf.length < at + 4 + len) return;
      const mask = buf.subarray(at, at + 4);
      const data = Buffer.from(buf.subarray(at + 4, at + 4 + len));
      for (let i = 0; i < data.length; i++) data[i] = (data[i] ?? 0) ^ (mask[i % 4] ?? 0);
      buf = buf.subarray(at + 4 + len);
      if (op === 8) return end();
      if (op === 9) {
        socket.write(frame(10, data));
        continue;
      }
      if (op === 10) continue;
      if (op === 1 || op === 2) {
        parts = [data];
        partText = op === 1;
      } else if (op === 0) parts.push(data);
      else return conn.close(1002, "bad opcode");
      if (parts.reduce((n, p) => n + p.length, 0) > MAX_FRAME) return conn.close(1009, "too big");
      if (fin) {
        const msg = Buffer.concat(parts);
        parts = [];
        for (const f of onMsg) f(msg, partText);
      }
    }
  };
  socket.on("data", (c: Buffer) => {
    buf = buf.length ? Buffer.concat([buf, c]) : c;
    parse();
  });
  socket.on("close", end);
  // A peer that only half-closes (FIN, no close frame; upgrade sockets allow half-open) is gone too.
  socket.on("end", end);
  socket.on("error", end);
  queueMicrotask(parse);
  return conn;
}
