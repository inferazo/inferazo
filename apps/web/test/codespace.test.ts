import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { zipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { codeWorkspaceNotice } from "../lib/privacy";
import { installedNames } from "../lib/server/codespace/agent";
import { classify, isPrivateAddress, startEgress } from "../lib/server/codespace/egress";
import { openPullRequest, signState, verifyState } from "../lib/server/codespace/forge";
import { PiStream } from "../lib/server/codespace/pi-stream";
import {
  createPreviewServer,
  injectShim,
  type PreviewTarget,
  parsePreviewPath,
  previewBase,
  responseHeaders,
} from "../lib/server/codespace/preview";
import { codeWorkspaceSpec, workspaceEnv } from "../lib/server/codespace/sandbox";
import {
  accept,
  changes,
  initRepo,
  projectDirs,
  restore,
  safeRel,
  snapshot,
  snapshotDiff,
} from "../lib/server/codespace/snapshots";
import { TEMPLATES } from "../lib/server/codespace/templates";
import { ZipError, zipEntries } from "../lib/server/codespace/zip";

let tmp = "";
beforeAll(async () => {
  tmp = await mkdtemp(path.join(tmpdir(), "iz-cws-"));
});
afterAll(async () => {
  await rm(tmp, { recursive: true, force: true });
});

describe("code workspace: sandbox spec", () => {
  it("is exactly what the docker proxy accepts, with the limits", () => {
    const dirs = projectDirs("t1", "11111111-2222-3333-4444-555555555555", "/codespace");
    const spec = codeWorkspaceSpec(
      {
        image: "inferazo/code-workspace:latest",
        socketPath: "/x",
        volume: "inferazo_codespace",
        volumeDir: "/codespace",
      },
      {
        tenantId: "t1",
        projectId: "11111111-2222-3333-4444-555555555555",
        dirs,
        base: "/ask/code/preview/p/k/",
        port: 5173,
      },
    );
    const policy = policyFromEnv({
      DOCKER_PROXY_CODE_IMAGES: "inferazo/code-workspace:latest",
      DOCKER_PROXY_SCRATCH_VOLUMES: "inferazo_codespace",
    });
    expect(() => checkCreate(spec, policy)).not.toThrow();
    expect(spec.HostConfig.Memory).toBe(1024 * 1024 * 1024);
    expect(spec.HostConfig.NanoCpus).toBe(1e9);
    expect(spec.HostConfig.NetworkMode).toBe("none");
    expect(spec.HostConfig.PidsLimit).toBeLessThanOrEqual(512);
  });

  it("gives the sandbox no secrets in its environment", () => {
    const env = workspaceEnv({
      tenantId: "t1",
      projectId: "p1",
      dirs: projectDirs("t1", "p1", "/c"),
      base: "/b/",
      port: 1,
    }).join("\n");
    expect(env).not.toMatch(/KEY|TOKEN|SECRET|PASSWORD|DATABASE_URL/i);
    expect(env).toContain("HTTPS_PROXY=http://127.0.0.1:3128");
  });
});

describe("code workspace: egress allow-list", () => {
  it("opens the registries only when allowed, git hosts always, others after approval", () => {
    const shut = { registryOpen: false, extraHosts: [] };
    expect(classify("registry.npmjs.org", shut)).toMatchObject({ kind: "registry", allowed: false });
    expect(classify("files.pythonhosted.org", { ...shut, registryOpen: true })).toMatchObject({ allowed: true });
    expect(classify("api.github.com", shut)).toMatchObject({ kind: "git", allowed: true });
    expect(classify("gitlab.com", shut)).toMatchObject({ kind: "git", allowed: true });
    expect(classify("openrouter.ai", shut)).toMatchObject({ kind: "other", allowed: false });
    expect(classify("evil.github.com.example", shut).allowed).toBe(false);
    expect(classify("api.example.com", { ...shut, extraHosts: ["api.example.com"] })).toMatchObject({ allowed: true });
    for (const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.17.0.1",
      "192.168.1.1",
      "169.254.169.254",
      "::1",
      "fd00::1",
      "100.100.7.9",
    ])
      expect(isPrivateAddress(ip), ip).toBe(true);
    expect(isPrivateAddress("140.82.112.3")).toBe(false);
  });

  it("refuses CONNECT to a host off the list and to a listed name that resolves inside", async () => {
    const sock = path.join(tmp, "egress.sock");
    const seen: string[] = [];
    const eg = await startEgress(sock, {
      policy: () => ({ registryOpen: false, extraHosts: [] }),
      onDecision: (d) => seen.push(`${d.host}:${d.allowed}`),
      resolve: async (h) => (h === "github.com" ? ["10.0.0.5"] : ["93.184.216.34"]),
    });
    const ask = (host: string) =>
      new Promise<string>((resolve) => {
        const c = net.createConnection(sock);
        c.on("connect", () => c.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\n\r\n`));
        c.once("data", (b) => {
          resolve(b.toString().split("\r\n")[0] ?? "");
          c.destroy();
        });
      });
    expect(await ask("evil.example.com")).toMatch(/403/);
    expect(await ask("registry.npmjs.org")).toMatch(/403/);
    expect(await ask("github.com")).toMatch(/403/);
    expect(seen).toContain("evil.example.com:false");
    await eg.close();
  });
});

describe("code workspace: preview", () => {
  it("parses only well-formed preview paths", () => {
    const base = previewBase("11111111-2222-3333-4444-555555555555", "abcdefghijklmnopqrstuv");
    expect(parsePreviewPath(`${base}src/App.jsx?t=1`)).toMatchObject({ rest: "/src/App.jsx?t=1" });
    expect(parsePreviewPath("/ask/code/preview/../../api/x")).toBeNull();
    expect(parsePreviewPath("/ask/code/preview/p/short/")).toBeNull();
  });

  it("drops cookies and framing headers, sandboxes the page, and shims storage", () => {
    const h = responseHeaders(
      { "set-cookie": ["a=b"], "x-frame-options": "DENY", "content-type": "text/html" },
      { isolated: false, frameAncestors: "'self'" },
    );
    expect(h["set-cookie"]).toBeUndefined();
    expect(String(h["content-security-policy"])).toMatch(/sandbox allow-scripts/);
    expect(String(h["content-security-policy"])).not.toMatch(/allow-same-origin/);
    expect(String(h["content-security-policy"])).toMatch(/frame-ancestors 'self'/);
    expect(injectShim("<html><head><title>x</title></head></html>")).toMatch(/<head><script>/);
  });

  it("serves a project's dev server through its unix socket, with the key, and refuses without it", async () => {
    const devSock = path.join(tmp, "preview.sock");
    const dev = http.createServer((req, res) => {
      res.setHeader("set-cookie", "session=leak");
      res.setHeader("content-type", "text/html");
      res.end(`<html><head></head><body>path=${req.url} cookie=${req.headers.cookie ?? "none"}</body></html>`);
    });
    await new Promise<void>((r) => dev.listen(devSock, r));
    const id = "11111111-2222-3333-4444-555555555555";
    const key = "abcdefghijklmnopqrstuv";
    const reg = new Map<string, PreviewTarget>([
      [id, { tenantId: "t1", key, sock: devSock, stripBase: false, port: 5173, touch() {} }],
    ]);
    const srv = createPreviewServer({ registry: reg });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
    const port = (srv.address() as net.AddressInfo).port;
    const ok = await fetch(`http://127.0.0.1:${port}${previewBase(id, key)}about`, {
      headers: { cookie: "better-auth.session_token=s" },
    });
    const body = await ok.text();
    expect(ok.status).toBe(200);
    expect(body).toContain(`path=${previewBase(id, key)}about`);
    expect(body).toContain("cookie=none");
    expect(ok.headers.get("set-cookie")).toBeNull();
    const bad = await fetch(`http://127.0.0.1:${port}${previewBase(id, "zzzzzzzzzzzzzzzzzzzzzz")}`);
    expect(bad.status).toBe(404);
    srv.close();
    dev.close();
  });
});

describe("code workspace: snapshots, changes and revert", () => {
  it("records a task's diff, shows changes, accepts and reverts per file", async () => {
    const d = projectDirs("t1", "p-snap", tmp);
    const { mkdir } = await import("node:fs/promises");
    await mkdir(d.work, { recursive: true });
    await writeFile(path.join(d.work, "index.html"), "<h1>Hi</h1>\n");
    await writeFile(path.join(d.work, "a.txt"), "a\n");
    await initRepo(d, "Template");
    const before = await snapshot(d, "t1/before");
    await writeFile(path.join(d.work, "index.html"), "<h1>Hi</h1>\n<p>new</p>\n");
    await writeFile(path.join(d.work, "b.txt"), "b\n");
    await rm(path.join(d.work, "a.txt"));
    const after = await snapshot(d, "t1/after");
    const diff = await snapshotDiff(d, before, after);
    expect(diff.map((f) => `${f.status} ${f.path}`).sort()).toEqual(["A b.txt", "D a.txt", "M index.html"]);
    expect(diff.find((f) => f.path === "index.html")?.diff).toContain("+<p>new</p>");
    // Accept one, revert the others.
    await accept(d, ["index.html"], "accept");
    expect((await changes(d)).map((f) => f.path).sort()).toEqual(["a.txt", "b.txt"]);
    await restore(d, ["a.txt", "b.txt"]);
    expect(await changes(d)).toEqual([]);
    expect(await readFile(path.join(d.work, "a.txt"), "utf8")).toBe("a\n");
    await expect(readFile(path.join(d.work, "b.txt"))).rejects.toThrow();
    expect(await readFile(path.join(d.work, "index.html"), "utf8")).toContain("<p>new</p>");
  });

  it("refuses paths outside the project", () => {
    for (const p of ["../x", "a/../../b", ".git/config", "src/.git/hooks/x", ""]) expect(() => safeRel(p), p).toThrow();
    expect(safeRel("src/App.jsx")).toBe("src/App.jsx");
    // A leading slash means the project root, never the host's.
    expect(safeRel("/etc/passwd")).toBe("etc/passwd");
  });
});

describe("code workspace: zip upload", () => {
  it("unwraps one top folder, skips node_modules and .git, refuses escaping paths", () => {
    const z = zipSync({
      "app/index.html": new TextEncoder().encode("<p>x</p>"),
      "app/node_modules/x/index.js": new Uint8Array([1]),
      "app/.git/HEAD": new Uint8Array([1]),
    });
    expect([...zipEntries(z).keys()]).toEqual(["index.html"]);
    expect(() => zipEntries(zipSync({ "../evil.sh": new Uint8Array([1]) }))).toThrow(ZipError);
    expect(() => zipEntries(new Uint8Array([1, 2, 3]))).toThrow(ZipError);
  });
});

describe("code workspace: agent stream", () => {
  it("turns pi's JSON events into steps, thinking and the reply", () => {
    const seen: string[] = [];
    const s = new PiStream({
      thinking: (t) => seen.push(`think:${t}`),
      stepStart: (x) => seen.push(`start:${x.summary}`),
      stepEnd: (x) => seen.push(`end:${x.failed ? "fail" : "ok"}`),
    });
    const ev = (o: unknown) => `${JSON.stringify(o)}\n`;
    s.push(ev({ type: "message_update", assistantMessageEvent: { type: "thinking_delta", delta: "plan" } }));
    s.push(
      ev({
        type: "tool_execution_start",
        toolCallId: "1",
        toolName: "edit",
        args: { path: "/work/src/App.jsx", oldText: "a", newText: "b" },
      }),
    );
    s.push(
      ev({
        type: "tool_execution_end",
        toolCallId: "1",
        toolName: "edit",
        result: { content: [{ type: "text", text: "ok" }] },
        isError: false,
      }),
    );
    s.push(ev({ type: "tool_execution_start", toolCallId: "2", toolName: "bash", args: { command: "npm test" } }));
    const half = ev({
      type: "tool_execution_end",
      toolCallId: "2",
      toolName: "bash",
      result: { content: [{ type: "text", text: "1 failed" }] },
      isError: true,
    });
    s.push(half.slice(0, 10));
    s.push(half.slice(10));
    s.push(
      ev({
        type: "message_end",
        message: { role: "assistant", content: [{ type: "text", text: "Done." }], usage: { input: 10, output: 5 } },
      }),
    );
    s.end();
    expect(seen).toContain("think:plan");
    expect(seen).toContain("start:edited src/App.jsx");
    expect(seen).toContain("start:ran npm test");
    expect(seen).toContain("end:fail");
    expect(s.reply).toBe("Done.");
    expect([...s.touched]).toContain("src/App.jsx");
  });

  it("finds the packages an install command asked for", () => {
    expect(
      installedNames(["npm install zod react-hook-form --save", "pip install requests==2.0 -q", "npm test"]),
    ).toEqual(["zod", "react-hook-form", "requests==2.0"]);
    expect(installedNames(["npm install", "pip install -r requirements.txt", "npm ci"])).toEqual([]);
  });
});

describe("code workspace: GitHub and GitLab", () => {
  it("opens a pull request into the default branch from the agent's branch, never logging the token", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    const f = async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      return new Response(JSON.stringify({ html_url: "https://github.com/o/r/pull/7", number: 7 }), { status: 201 });
    };
    const out = await openPullRequest(
      "github",
      { fullName: "o/r", defaultBranch: "main", token: "github_pat_SECRET123" },
      { branch: "inferazo/add-form", title: "Add a form", body: "Body" },
      f,
    );
    expect(out).toEqual({ url: "https://github.com/o/r/pull/7", number: 7 });
    expect(calls[0]?.url).toBe("https://api.github.com/repos/o/r/pulls");
    const sent = JSON.parse(String(calls[0]?.init.body));
    expect(sent).toMatchObject({ head: "inferazo/add-form", base: "main", title: "Add a form" });
    expect(calls[0]?.url).not.toContain("SECRET");
    // A provider error carries no token.
    const err = await openPullRequest(
      "gitlab",
      { fullName: "g/p", defaultBranch: "main", token: "glpat-SECRET456" },
      { branch: "inferazo/x", title: "t", body: "b" },
      async () => new Response(JSON.stringify({ message: "forbidden glpat-SECRET456" }), { status: 403 }),
    ).catch((e) => e as Error);
    expect(String((err as Error).message)).not.toContain("SECRET456");
  });

  it("signs the OAuth state and refuses a changed or expired one", () => {
    const s = signState({ t: "t1", u: "u1", f: "github", n: "nonce", e: Date.now() + 60_000, name: "" }, "k");
    expect(verifyState(s, "k")).toMatchObject({ t: "t1", u: "u1" });
    expect(verifyState(s, "other")).toBeNull();
    expect(verifyState(`${s}x`, "k")).toBeNull();
    expect(verifyState(s, "k", Date.now() + 120_000)).toBeNull();
  });
});

describe("code workspace: templates and privacy", () => {
  it("has the four templates with a preview command each", () => {
    expect(Object.keys(TEMPLATES).sort()).toEqual(["fastapi", "nextjs", "react-vite", "static"]);
    for (const t of Object.values(TEMPLATES)) expect(t.dev?.port).toBeGreaterThan(0);
  });

  it("warns on Inferazo Cloud with the owner's words and not on an install", () => {
    const saas = codeWorkspaceNotice("saas", { model: "qwen/qwen4-35b-a3b" });
    expect(saas.warning).toBe(
      "This is a Inferazo Cloud. Code you connect is processed by Qwen4 through OpenRouter's zero-data-retention providers and stored in your workspace until you delete it. Don't connect code you can't share with a trial.",
    );
    expect(codeWorkspaceNotice("onprem", { model: "local" }).warning).toBeNull();
  });
});
