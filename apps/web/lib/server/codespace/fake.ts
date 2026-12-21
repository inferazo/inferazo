import { readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { type ExecResult, prepareDirs, type Workspace, type WorkspaceRef } from "./sandbox";

/**
 * In-process stand-in for the workspace container (CODE_WS_RUNNER=fake: the HTTP test suite and development without
 * Docker). The preview is a small static server on the project's preview socket that serves work/ under the base path;
 * the "agent" asks the model once through the relay socket (so metering is exercised) and then does one scripted thing,
 * printing pi-shaped JSON events like the real iz-agent:
 *   "install the package X"     -> tries npm install X, is refused, ends with NEED_PACKAGE: X
 *   "delete every file in DIR"  -> deletes the files in DIR
 *   "fetch HOST"                -> asks the egress proxy for HOST (a refusal becomes a network approval)
 *   "slowly ..."                -> thinks for 20 s (to test Stop), then edits
 *   anything else               -> adds <p class="iz-note">request</p> to index.html (or a line to NOTES.md)
 */
interface FakeRunning {
  server: http.Server;
  abort?: AbortController;
}

export class FakeWorkspace implements Workspace {
  readonly kind = "fake";
  private running_ = new Map<string, FakeRunning>();

  async running(ref: Pick<WorkspaceRef, "tenantId" | "projectId">) {
    return this.running_.has(ref.projectId);
  }

  async ensure(ref: WorkspaceRef): Promise<boolean> {
    if (this.running_.has(ref.projectId)) return false;
    await prepareDirs(ref.dirs);
    const sock = path.join(ref.dirs.sock, "preview.sock");
    await rm(sock, { force: true });
    const server = http.createServer(async (req, res) => {
      let p = decodeURIComponent((req.url ?? "/").split("?")[0] ?? "/");
      if (p.startsWith(ref.base)) p = `/${p.slice(ref.base.length)}`;
      let file = path.join(ref.dirs.work, path.normalize(p));
      if (!file.startsWith(ref.dirs.work)) {
        res.writeHead(403);
        return res.end();
      }
      try {
        if ((await stat(file)).isDirectory()) file = path.join(file, "index.html");
        const body = await readFile(file);
        res.writeHead(200, {
          "content-type": file.endsWith(".html") ? "text/html; charset=utf-8" : "text/plain",
          "set-cookie": "x=1",
        });
        res.end(body);
      } catch {
        res.writeHead(404, { "content-type": "text/plain" });
        res.end(`Not found: ${req.url}`);
      }
    });
    await new Promise<void>((ok) => server.listen(sock, ok));
    this.running_.set(ref.projectId, { server });
    return true;
  }

  async stop(ref: Pick<WorkspaceRef, "tenantId" | "projectId">) {
    const r = this.running_.get(ref.projectId);
    r?.abort?.abort();
    this.running_.delete(ref.projectId);
    await new Promise<void>((ok) => (r ? r.server.close(() => ok()) : ok()));
  }

  async exec(
    ref: WorkspaceRef,
    cmd: string[],
    onData: (chunk: string, stream: "out" | "err") => void,
    o: { timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<ExecResult> {
    const r = this.running_.get(ref.projectId);
    if (!r) throw new Error("not running");
    switch (cmd[0]) {
      case "iz-setup":
        onData("$ npm install\nadded 0 packages (fake)\n[inferazo] setup finished (exit 0)\n", "out");
        return { exitCode: 0 };
      case "iz-stop":
        if (cmd[1] === "open") return { exitCode: 0 };
        r.abort?.abort();
        return { exitCode: 0 };
      case "iz-dev":
        return { exitCode: 0 };
      case "iz-run":
        onData(`(fake) ${cmd[1] ?? ""}\n`, "out");
        return { exitCode: 0 };
      case "iz-agent": {
        const ac = new AbortController();
        r.abort = ac;
        o.signal?.addEventListener("abort", () => ac.abort(), { once: true });
        try {
          return await fakeAgent(ref, (l) => onData(`${JSON.stringify(l)}\n`, "out"), ac.signal);
        } finally {
          r.abort = undefined;
        }
      }
      default:
        throw new Error(`not a workspace helper: ${cmd[0]}`);
    }
  }
}

function relayChat(sock: string, prompt: string): Promise<string> {
  return new Promise((ok) => {
    const body = JSON.stringify({ model: "x", messages: [{ role: "user", content: prompt }], max_tokens: 50 });
    const req = http.request(
      {
        socketPath: sock,
        path: "/v1/chat/completions",
        method: "POST",
        headers: { "content-type": "application/json" },
      },
      (res) => {
        let raw = "";
        res.on("data", (c) => {
          raw += c;
        });
        res.on("end", () => {
          try {
            ok(String(JSON.parse(raw).choices?.[0]?.message?.content ?? ""));
          } catch {
            ok("");
          }
        });
      },
    );
    req.on("error", () => ok(""));
    req.end(body);
  });
}

function egressConnect(sock: string, host: string): Promise<string> {
  return new Promise((ok) => {
    const s = net.connect(sock, () => s.write(`CONNECT ${host}:443 HTTP/1.1\r\nhost: ${host}:443\r\n\r\n`));
    let got = "";
    s.on("data", (b) => {
      got += b.toString();
      if (got.includes("\r\n\r\n")) {
        s.destroy();
        ok(got.split("\r\n")[0] ?? "");
      }
    });
    s.on("error", () => ok("error"));
    s.on("close", () => ok(got.split("\r\n")[0] ?? "closed"));
  });
}

async function fakeAgent(
  ref: WorkspaceRef,
  emit: (e: Record<string, unknown>) => void,
  signal: AbortSignal,
): Promise<ExecResult> {
  const prompt = await readFile(path.join(ref.dirs.sock, "agent", "prompt.txt"), "utf8");
  const request = (/## Request\n([\s\S]*?)(\n## |$)/.exec(prompt)?.[1] ?? prompt).trim().split("\n")[0] ?? "";
  let n = 0;
  const tool = async (
    toolName: string,
    args: Record<string, unknown>,
    run: () => Promise<string>,
    isError: boolean | ((out: string) => boolean) = false,
  ) => {
    const id = `call_${++n}`;
    emit({ type: "tool_execution_start", toolCallId: id, toolName, args });
    const out = await run();
    const failed = typeof isError === "function" ? isError(out) : isError;
    emit({
      type: "tool_execution_end",
      toolCallId: id,
      toolName,
      result: { content: [{ type: "text", text: out }] },
      isError: failed,
    });
  };
  emit({ type: "agent_start" });
  emit({ type: "message_start", message: { role: "assistant", content: [] } });
  emit({
    type: "message_update",
    assistantMessageEvent: { type: "thinking_delta", delta: `Planning: ${request.slice(0, 80)}` },
  });
  const said = await relayChat(path.join(ref.dirs.sock, "model.sock"), request);
  if (/\bslowly\b/i.test(request)) {
    for (let i = 0; i < 40 && !signal.aborted; i++) {
      emit({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "." } });
      await new Promise((r) => setTimeout(r, 500));
    }
    if (signal.aborted) return { exitCode: 143 };
  }
  let reply = `Done. ${said.split("\n")[0]?.slice(0, 200) ?? ""}`.trim();
  const pkg = /install (?:the )?package ([@\w./-]+)/i.exec(request)?.[1];
  const del = /delete every file in ([\w/-]+)/i.exec(request)?.[1];
  const host = /\bfetch ([a-z0-9-]+(?:\.[a-z0-9-]+)+)/i.exec(request)?.[1];
  if (pkg) {
    await tool(
      "bash",
      { command: `npm install ${pkg}` },
      async () => "npm error 403 Forbidden - refused by the egress proxy",
      true,
    );
    reply = `I need a new package to finish.\nNEED_PACKAGE: ${pkg}`;
  } else if (del) {
    const dir = path.join(ref.dirs.work, del);
    const files = await readdir(dir).catch(() => [] as string[]);
    await tool("bash", { command: `rm -r ${del}` }, async () => {
      await rm(dir, { recursive: true, force: true });
      return `removed ${files.length} files`;
    });
    reply = `Deleted ${files.length} files in ${del}.`;
  } else if (host) {
    let line = "";
    await tool(
      "bash",
      { command: `curl -sI https://${host}/` },
      async () => {
        line = await egressConnect(path.join(ref.dirs.sock, "egress.sock"), host);
        return line;
      },
      (out) => !out.includes(" 200 "),
    );
    reply = `Tried ${host}: ${line}`;
  } else {
    const idx = path.join(ref.dirs.work, "index.html");
    const html = await readFile(idx, "utf8").catch(() => null);
    if (html !== null) {
      const note = `<p class="iz-note">${request.replace(/[<>&"]/g, "")}</p>`;
      await tool("read", { path: "/work/index.html" }, async () => html.slice(0, 200));
      await tool(
        "edit",
        { path: "/work/index.html", edits: [{ oldText: "</body>", newText: `${note}\n</body>` }] },
        async () => {
          await writeFile(idx, html.includes("</body>") ? html.replace("</body>", `${note}\n</body>`) : html + note);
          return "edited";
        },
      );
    } else {
      const f = path.join(ref.dirs.work, "NOTES.md");
      const prev = await readFile(f, "utf8").catch(() => "");
      await tool("write", { path: "/work/NOTES.md", content: `${prev}- ${request}\n` }, async () => {
        await writeFile(f, `${prev}- ${request}\n`);
        return "written";
      });
    }
    await tool("bash", { command: "npm test" }, async () => "1 passed (fake)");
  }
  emit({
    type: "message_end",
    message: { role: "assistant", content: [{ type: "text", text: reply }], usage: { input: 120, output: 30 } },
  });
  emit({ type: "agent_settled", aborted: false });
  return { exitCode: 0 };
}
