import { mkdtempSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  encodeFrame,
  exitFrame,
  FRAME,
  FROM_HOST,
  FrameReader,
  GUEST_PORT,
  type GuestOp,
} from "@inferazo/desk/guest-protocol";
import type { Launcher, LaunchRequest } from "../src/vms.ts";

/**
 * A stand-in for a desktop VM: Firecracker's vsock unix socket (the CONNECT handshake) and the guest agent's
 * protocol (infra/desk/desk-agent.py), with a canned deskctl. `evil` makes it break the protocol the way a
 * compromised guest might.
 */
export class FakeGuest {
  readonly server: net.Server;
  readonly socketPath: string;
  env: Record<string, string> | null = null;
  uploads = new Map<string, Buffer>();
  home = Buffer.from("home-tar");
  evil: "none" | "bad-frame" | "huge-line" | "root-shell" = "none";
  ops: string[] = [];

  constructor(dir: string) {
    this.socketPath = path.join(dir, `v-${Math.random().toString(36).slice(2)}.sock`);
    this.server = net.createServer((c) => this.conn(c));
  }

  listen() {
    return new Promise<void>((r) => this.server.listen(this.socketPath, r));
  }

  close() {
    this.server.close();
  }

  private conn(c: net.Socket) {
    let buf = Buffer.alloc(0);
    let stage: "connect" | "header" = "connect";
    const onData = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        const line = buf.subarray(0, nl).toString();
        buf = buf.subarray(nl + 1);
        if (stage === "connect") {
          if (line !== `CONNECT ${GUEST_PORT}`) return c.destroy();
          c.write("OK 1073741824\n");
          stage = "header";
          continue;
        }
        c.off("data", onData);
        const op = JSON.parse(line) as GuestOp;
        this.ops.push(op.op);
        void this.handle(c, op, buf);
        return;
      }
    };
    c.on("data", onData);
    c.on("error", () => {});
  }

  private async handle(c: net.Socket, op: GuestOp, rest: Buffer) {
    const answer = (o: unknown) => c.end(`${JSON.stringify(o)}\n`);
    if (op.op === "config") {
      this.env = op.env;
      return answer({ ok: true });
    }
    if (op.op === "ready") return answer({ ok: true, ready: true });
    if (op.op === "ps") {
      if (this.evil === "huge-line") return c.end(Buffer.alloc(5 * 1024 * 1024, 0x61));
      const procs = [
        { pid: 1, ppid: 0, uid: 0, comm: "izdesk-init" },
        { pid: 2, ppid: 0, uid: 0, comm: "kthreadd" },
        { pid: 40, ppid: 1, uid: 0, comm: "python3" },
        { pid: 80, ppid: 40, uid: 65534, comm: "chromium" },
      ];
      if (this.evil === "root-shell") procs.push({ pid: 99, ppid: 80, uid: 0, comm: "sh" });
      return answer({ ok: true, procs, agent: 40 });
    }
    if (op.op === "vnc") {
      // a tiny HTTP server standing in for noVNC
      const reply = () =>
        c.end(
          "HTTP/1.1 200 OK\r\ncontent-type: text/html\r\ncontent-length: 11\r\nconnection: close\r\n\r\nnoVNC page.",
        );
      if (rest.length) reply();
      else c.once("data", reply);
      return;
    }
    if (op.op === "mcp") return this.mcp(c, rest);
    if (op.op === "exec") return this.exec(c, op.argv, rest);
    if (op.op === "shell") {
      const reader = new FrameReader(FROM_HOST);
      c.on("data", (d: Buffer) => {
        for (const f of reader.push(d)) {
          if (f.type === FRAME.STDIN) c.write(encodeFrame(FRAME.OUTPUT, Buffer.from(`echo:${f.payload.toString()}`)));
          if (f.type === FRAME.RESIZE)
            c.write(encodeFrame(FRAME.OUTPUT, Buffer.from(`resized:${f.payload.toString()}`)));
        }
      });
      c.write(encodeFrame(FRAME.OUTPUT, Buffer.from(`$ (${op.cols}x${op.rows}) `)));
      return;
    }
    c.destroy();
  }

  /** Just enough MCP (newline-delimited JSON-RPC) for DeskctlSession: initialize and tools/call. */
  private mcp(c: net.Socket, rest: Buffer) {
    let buf = rest;
    const send = (m: unknown) => c.write(`${JSON.stringify(m)}\n`);
    const on = (d: Buffer) => {
      buf = Buffer.concat([buf, d]);
      for (;;) {
        const nl = buf.indexOf(10);
        if (nl < 0) return;
        const m = JSON.parse(buf.subarray(0, nl).toString()) as { id?: number; method: string; params?: any };
        buf = buf.subarray(nl + 1);
        if (m.method === "initialize")
          send({
            jsonrpc: "2.0",
            id: m.id,
            result: {
              protocolVersion: m.params.protocolVersion,
              capabilities: { tools: {} },
              serverInfo: { name: "fake-deskctl", version: "1" },
            },
          });
        else if (m.method === "tools/call") {
          const tool = m.params.name as string;
          if (tool === "fail")
            send({
              jsonrpc: "2.0",
              id: m.id,
              result: { isError: true, content: [{ type: "text", text: "Error: nope" }] },
            });
          else
            send({
              jsonrpc: "2.0",
              id: m.id,
              result: {
                content: [
                  { type: "text", text: `ok: ${tool} ${JSON.stringify(m.params.arguments)}` },
                  { type: "text", text: JSON.stringify({ url: "about:blank" }) },
                ],
              },
            });
        }
      }
    };
    c.on("data", on);
    if (rest.length) on(Buffer.alloc(0));
  }

  private exec(c: net.Socket, argv: string[], rest: Buffer) {
    const reader = new FrameReader(FROM_HOST);
    const stdin: Buffer[] = [];
    const out = (s: string | Buffer) => c.write(encodeFrame(FRAME.OUTPUT, Buffer.from(s)));
    const done = (code: number) => c.end(exitFrame(code));
    const run = () => {
      if (this.evil === "bad-frame") return c.end(encodeFrame(FRAME.STDIN, Buffer.from("x")));
      const [cmd, sub, arg] = argv;
      if (cmd === "desk-run") {
        const line = argv[6] ?? "";
        if (line.startsWith("exit ")) return done(Number(line.slice(5)));
        out(`ran: ${line}\n`);
        return done(0);
      }
      switch (sub) {
        case "status":
          out(
            JSON.stringify({
              files: [{ name: "a.pdf", size: 3, state: "completed" }],
              requests: [],
              next: Number(arg) + 1,
            }),
          );
          return done(0);
        case "home-size":
          out("4096\n");
          return done(0);
        case "home-clean-apps":
          return done(0);
        case "put-upload":
          this.uploads.set(arg ?? "", Buffer.concat(stdin));
          out(`/tmp/uploads/${arg}\n`);
          return done(0);
        case "cat-download":
          if (arg !== "a.pdf") return done(1);
          out("PDF");
          return done(0);
        case "recording":
          out(Buffer.alloc(2000, 1));
          return done(0);
        case "home-snapshot":
          out(this.home);
          return done(0);
        case "home-restore":
          this.home = Buffer.concat(stdin);
          return done(0);
        default:
          return done(127);
      }
    };
    const feed = (d: Buffer) => {
      for (const f of reader.push(d)) {
        if (f.type === FRAME.STDIN) stdin.push(Buffer.from(f.payload));
        if (f.type === FRAME.STDIN_EOF) return run();
      }
    };
    c.on("data", feed);
    if (rest.length) feed(rest);
  }
}

/** The root helper, faked: a FakeGuest per VM. */
export class FakeLauncher implements Launcher {
  readonly dir = mkdtempSync(path.join(os.tmpdir(), "izdh-"));
  readonly guests = new Map<string, FakeGuest>();
  readonly started: LaunchRequest[] = [];
  indicators: string[] = [];
  nextEvil: FakeGuest["evil"] = "none";
  async start(r: LaunchRequest) {
    this.started.push(r);
    const g = new FakeGuest(this.dir);
    g.evil = this.nextEvil;
    await g.listen();
    this.guests.set(r.id, g);
    return { vsock: g.socketPath };
  }
  async stop(_slot: number, id: string) {
    this.guests.get(id)?.close();
    this.guests.delete(id);
  }
  async running(_slot: number, id: string) {
    return this.guests.has(id);
  }
  async check() {
    return this.indicators;
  }
  /** A VM dies on its own. */
  crash(id: string) {
    void this.stop(0, id);
  }
}
