import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { checkCreate, policyFromEnv } from "@inferazo/docker-proxy";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  assertAgentBranch,
  branchSlug,
  checkoutPaths,
  cloneRepo,
  commitAndPush,
  gitEnv,
  remoteDefaultBranch,
  workDiff,
} from "../lib/server/coding/git";
import { packageRequests, parsePiEvents } from "../lib/server/coding/pi-events";
import { openMergeRequest } from "../lib/server/coding/providers";
import { findUsage, localNoThinking, relayBody, startRelay } from "../lib/server/coding/relay";
import { codeContainerSpec, FakeCodeRunner, piModels } from "../lib/server/coding/runner";

const TOKEN = "ghs_SECRETtoken1234";
const sh = (cwd: string, ...args: string[]) =>
  execFileSync("git", args, { cwd, env: { ...process.env, ...gitEnv() } as NodeJS.ProcessEnv })
    .toString()
    .trim();

/** A recording fake of the GitHub, GitLab and Gitea "open a pull/merge request" APIs. */
async function fakeForge() {
  const calls: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      calls.push({
        method: req.method ?? "",
        url: req.url ?? "",
        headers: req.headers,
        body: raw ? JSON.parse(raw) : null,
      });
      const u = req.url ?? "";
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && /^\/gh\/repos\/[^/]+\/[^/]+\/pulls$/.test(u)) {
        res.statusCode = 201;
        return res.end(JSON.stringify({ number: 7, html_url: "https://github.example/acme/app/pull/7" }));
      }
      if (req.method === "POST" && /^\/gl\/projects\/[^/]+\/merge_requests$/.test(u)) {
        res.statusCode = 201;
        return res.end(JSON.stringify({ iid: 3, web_url: "https://gitlab.example/acme/app/-/merge_requests/3" }));
      }
      if (req.method === "POST" && /^\/gt\/repos\/[^/]+\/[^/]+\/pulls$/.test(u)) {
        res.statusCode = 201;
        return res.end(JSON.stringify({ number: 2, html_url: "https://git.office.example/acme/app/pulls/2" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as { port: number }).port;
  return { base: `http://127.0.0.1:${port}`, calls, close: () => new Promise<void>((r) => server.close(() => r())) };
}

let tmp: string;
let bare: string;
let forge: Awaited<ReturnType<typeof fakeForge>>;

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "iz-code-"));
  bare = path.join(tmp, "acme-app.git");
  const seed = path.join(tmp, "seed");
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(path.join(seed, "README.md"), "# Client portal\n");
  writeFileSync(path.join(seed, "validate.ts"), "export const ok = (p: string) => !!p;\n");
  sh(seed, "add", "-A");
  sh(seed, "commit", "-qm", "initial");
  sh(seed, "push", "-q", bare, "main");
  forge = await fakeForge();
});
afterAll(async () => {
  await forge.close();
  rmSync(tmp, { recursive: true, force: true });
});

const mainSha = () => execFileSync("git", ["--git-dir", bare, "rev-parse", "main"]).toString().trim();

describe("coding: git, the sandbox wall and merge requests", () => {
  const url = () => `file://${bare}`;

  it("reads the default branch and clones with the git dir outside the work tree", async () => {
    expect(await remoteDefaultBranch(url(), { provider: "github", token: TOKEN })).toBe("main");
    const root = path.join(tmp, "task1");
    const base = await cloneRepo(url(), "main", root, { provider: "github", token: TOKEN });
    expect(base).toBe(mainSha());
    const c = checkoutPaths(root);
    // The work tree has only a pointer file; the repository (and its config) is next to it, never mounted.
    expect(readFileSync(path.join(c.work, ".git"), "utf8")).toMatch(/^gitdir: /);
    // The token is not stored anywhere in the repository config.
    expect(readFileSync(path.join(c.gitDir, "config"), "utf8")).not.toContain(TOKEN);
  });

  it("runs a turn, diffs, pushes only a new inferazo/ branch and opens a GitHub pull request", async () => {
    const root = path.join(tmp, "task1");
    const c = checkoutPaths(root);
    const base = mainSha();
    const before = mainSha();
    const turn = await new FakeCodeRunner().runTurn({
      work: c.work,
      sockDir: tmp,
      prompt: "Task: add validation\n\nPerson: add validation to validate.ts",
      model: "m",
      tenantId: "t1",
      taskId: "task1",
    });
    expect(turn.steps.map((s) => s.summary)).toContain("edited INFERAZO_NOTES.md");
    // The agent overwrites the .git pointer (as a hostile agent might); the server ignores it.
    writeFileSync(path.join(c.work, ".git"), "gitdir: /nonexistent\n");
    const d = await workDiff(c, base);
    expect(d.stats.files).toBe(1);
    expect(d.diff).toContain("+- add validation to validate.ts");
    const branch = branchSlug("Phone validation", "abcdef123");
    expect(branch).toBe("inferazo/phone-validation-abcdef");
    const sha = await commitAndPush({
      checkout: c,
      url: url(),
      auth: { provider: "github", token: TOKEN },
      branch,
      defaultBranch: "main",
      message: "Phone validation",
    });
    expect(
      execFileSync("git", ["--git-dir", bare, "rev-parse", `refs/heads/${branch}`])
        .toString()
        .trim(),
    ).toBe(sha);
    expect(mainSha()).toBe(before);
    const mr = await openMergeRequest(
      { provider: "github", fullName: "acme/app", apiBase: `${forge.base}/gh`, defaultBranch: "main", token: TOKEN },
      { branch, title: "Phone validation", body: "b" },
    );
    expect(mr).toEqual({ url: "https://github.example/acme/app/pull/7", number: 7 });
    const pr = forge.calls.at(-1);
    expect(pr?.url).toBe("/gh/repos/acme/app/pulls");
    expect(pr?.body).toMatchObject({ head: branch, base: "main" });
    expect(pr?.headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("refuses main, master, the default branch, other prefixes and an existing branch; never forces", async () => {
    for (const b of ["main", "master", "develop", "feature/x", "inferazo/../main", "refs/heads/main", "inferazo/"]) {
      expect(() => assertAgentBranch(b, "main")).toThrow(/Refusing/);
    }
    expect(() => assertAgentBranch("inferazo/release", "inferazo/release")).toThrow(/protected/);
    const c = checkoutPaths(path.join(tmp, "task1"));
    writeFileSync(path.join(c.work, "more.txt"), "x\n");
    const before = mainSha();
    await expect(
      commitAndPush({
        checkout: c,
        url: url(),
        auth: { provider: "github" },
        branch: "main",
        defaultBranch: "main",
        message: "m",
      }),
    ).rejects.toThrow(/Refusing/);
    await expect(
      commitAndPush({
        checkout: c,
        url: url(),
        auth: { provider: "github" },
        branch: "inferazo/phone-validation-abcdef",
        defaultBranch: "main",
        message: "again",
      }),
    ).rejects.toThrow(/already exists/);
    expect(mainSha()).toBe(before);
  });

  it("opens a GitLab merge request and a Gitea pull request; plain git pushes the branch only", async () => {
    const gl = await openMergeRequest(
      {
        provider: "gitlab",
        fullName: "acme/sub/app",
        apiBase: `${forge.base}/gl`,
        defaultBranch: "main",
        token: "glpat-x",
      },
      { branch: "inferazo/a-1", title: "T", body: "B" },
    );
    expect(gl.number).toBe(3);
    const call = forge.calls.at(-1);
    expect(call?.url).toBe("/gl/projects/acme%2Fsub%2Fapp/merge_requests");
    expect(call?.body).toMatchObject({
      source_branch: "inferazo/a-1",
      target_branch: "main",
      remove_source_branch: false,
    });
    expect(call?.headers["private-token"]).toBe("glpat-x");
    const gt = await openMergeRequest(
      { provider: "gitea", fullName: "acme/app", apiBase: `${forge.base}/gt`, defaultBranch: "trunk", token: "gtk" },
      { branch: "inferazo/a-1", title: "T", body: "B" },
    );
    expect(gt.number).toBe(2);
    expect(forge.calls.at(-1)?.body).toMatchObject({ head: "inferazo/a-1", base: "trunk" });
    const n = forge.calls.length;
    expect(
      await openMergeRequest(
        { provider: "git", fullName: "a/b", defaultBranch: "main" },
        { branch: "inferazo/x", title: "", body: "" },
      ),
    ).toEqual({
      url: null,
      number: null,
    });
    expect(forge.calls.length).toBe(n);
    // Nothing anywhere asked the forge to merge.
    expect(forge.calls.every((x) => x.method === "POST" && !/\/merge$|\/merge\b(?!_requests)/.test(x.url))).toBe(true);
  });
});

describe("coding: sandbox container", () => {
  const turn = { work: "/srv/w", sockDir: "/run/izc-1", prompt: "p", model: "qwen", tenantId: "t1", taskId: "k1" };
  const policy = {
    ...policyFromEnv({}),
    images: [{ name: "inferazo/code-sandbox:1" }],
    networks: ["none", "iz-mirror"],
    scratchRoots: ["/srv", "/run"],
    scratchVolumes: ["inferazo_scratch"],
  };

  it("has no network, a read-only root, no capabilities, caps, uid 65534, and mounts only the work tree and socket folder", () => {
    const c = codeContainerSpec({ image: "inferazo/code-sandbox:1" }, turn);
    const h = c.HostConfig;
    expect(h.NetworkMode).toBe("none");
    expect(h.ReadonlyRootfs).toBe(true);
    expect(h.CapDrop).toEqual(["ALL"]);
    expect(h.SecurityOpt).toEqual(["no-new-privileges:true"]);
    expect(h.PidsLimit).toBe(256);
    expect(h.Memory).toBe(h.MemorySwap);
    expect(h.Init).toBe(true);
    expect(c.User).toBe("65534:65534");
    expect(h.Mounts).toEqual([
      { Type: "bind", Source: "/srv/w", Target: "/work" },
      { Type: "bind", Source: "/run/izc-1", Target: "/sock" },
    ]);
    expect(JSON.stringify(c)).not.toMatch(/docker\.sock|Privileged":true|Binds/);
    // The Docker socket proxy accepts it as is.
    expect(() => checkCreate(c, policy)).not.toThrow();
  });

  it("mounts only its own sub-folders of the scratch volume in production", () => {
    const c = codeContainerSpec(
      { image: "inferazo/code-sandbox:1", scratchVolume: "inferazo_scratch", scratchDir: "/scratch" },
      { ...turn, work: "/scratch/t/abc/code/k1/work", sockDir: "/scratch/runs/izc-1" },
    );
    expect(
      c.HostConfig.Mounts.map((m) => (m as { VolumeOptions?: { Subpath: string } }).VolumeOptions?.Subpath),
    ).toEqual(["t/abc/code/k1/work", "runs/izc-1"]);
    expect(() => checkCreate(c, policy)).not.toThrow();
    expect(() =>
      codeContainerSpec(
        { image: "img", scratchVolume: "inferazo_scratch", scratchDir: "/scratch" },
        { ...turn, work: "/etc" },
      ),
    ).toThrow(/outside the scratch/);
  });

  it("never carries a git credential or model key", () => {
    const a = JSON.stringify(codeContainerSpec({ image: "img" }, turn));
    expect(a).not.toContain(TOKEN);
    expect(a).not.toMatch(/GIT_CONFIG|extraHeader|Authorization|API_KEY|apiKey/i);
    expect(JSON.stringify(piModels("qwen"))).toContain('"apiKey":"relay"');
    // The token reaches git only through the server's own environment for that one command.
    expect(gitEnv({ provider: "github", token: TOKEN }).GIT_CONFIG_VALUE_0).toContain("Basic ");
  });

  it("joins only the mirror network, with registry settings, when a person allowed it", () => {
    const c = codeContainerSpec(
      { image: "img" },
      { ...turn, mirror: { network: "iz-mirror", npmRegistry: "http://mirror:4873" } },
    );
    expect(c.HostConfig.NetworkMode).toBe("iz-mirror");
    expect(c.Env).toContain("npm_config_registry=http://mirror:4873");
  });
});

describe("coding: pi events", () => {
  it("turns pi's json stream into steps and the final answer", () => {
    const lines = [
      { type: "session", version: 3 },
      { type: "tool_execution_start", toolCallId: "a", toolName: "bash", args: { command: "npm test" } },
      { type: "tool_execution_end", toolCallId: "a", toolName: "bash", isError: true },
      { type: "tool_execution_start", toolCallId: "b", toolName: "edit", args: { path: "intake/validate.ts" } },
      {
        type: "message_end",
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Done.\nNEED_PACKAGE: libphonenumber-js" }],
          usage: { input: 10, output: 5, cacheRead: 2 },
        },
      },
      { type: "agent_end" },
    ].map((x) => JSON.stringify(x));
    const o = parsePiEvents(["noise", ...lines].join("\n"));
    expect(o.steps).toEqual([
      { tool: "bash", summary: "ran npm test", failed: true },
      { tool: "edit", summary: "edited intake/validate.ts" },
    ]);
    expect(o.usage).toEqual({ input: 12, output: 5 });
    expect(packageRequests(o.reply)).toEqual(["libphonenumber-js"]);
  });
});

describe("coding: model relay", () => {
  it("pins the model, adds the key and ZDR routing, meters usage, and serves nothing else", async () => {
    const seen: any[] = [];
    const up = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (c) => {
        raw += c;
      });
      req.on("end", () => {
        seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) });
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            id: "g1",
            model: "qwen",
            choices: [{ message: { content: "hi" } }],
            usage: { prompt_tokens: 9, completion_tokens: 2, cost: 0.0001 },
          }),
        );
      });
    });
    await new Promise<void>((r) => up.listen(0, "127.0.0.1", r));
    const sock = path.join(tmp, "m.sock");
    const used: any[] = [];
    const relay = await startRelay(
      sock,
      {
        baseUrl: `http://127.0.0.1:${(up.address() as { port: number }).port}/api/v1`,
        apiKey: "sk-or-x",
        model: "qwen",
        openrouter: true,
      },
      { before: async () => "r1", after: async (t, u) => void used.push([t, u]) },
    );
    const call = (p: string, method: string, body?: unknown) =>
      new Promise<{ status: number; body: string }>((ok) => {
        const r = http.request(
          { socketPath: sock, path: p, method, headers: { "content-type": "application/json" } },
          (res) => {
            let b = "";
            res.on("data", (c) => {
              b += c;
            });
            res.on("end", () => ok({ status: res.statusCode ?? 0, body: b }));
          },
        );
        r.end(body ? JSON.stringify(body) : undefined);
      });
    const r = await call("/v1/chat/completions", "POST", {
      model: "gpt-5",
      messages: [],
      provider: { zdr: false, sort: "price" },
    });
    expect(r.status).toBe(200);
    expect(seen[0].auth).toBe("Bearer sk-or-x");
    expect(seen[0].body.model).toBe("qwen");
    expect(seen[0].body.provider).toEqual({ sort: "price", zdr: true, data_collection: "deny" });
    expect(used[0]).toEqual([
      "r1",
      { model: "qwen", provider: undefined, id: "g1", promptTokens: 9, completionTokens: 2, costUsd: 0.0001 },
    ]);
    expect((await call("/v1/embeddings", "POST", {})).status).toBe(404);
    await relay.close();
    up.close();
  });

  it("refuses a call when the meter says no, and finds usage in a stream", async () => {
    const sock = path.join(tmp, "m2.sock");
    const relay = await startRelay(
      sock,
      { baseUrl: "http://127.0.0.1:9", model: "q", openrouter: false },
      {
        before: async () => {
          throw new Error("Spend cap reached");
        },
      },
    );
    const status = await new Promise<number>((ok) => {
      const r = http.request({ socketPath: sock, path: "/v1/chat/completions", method: "POST" }, (res) =>
        ok(res.statusCode ?? 0),
      );
      r.end("{}");
    });
    expect(status).toBe(402);
    await relay.close();
    expect(relayBody({ stream: true }, { baseUrl: "", model: "q", openrouter: false })).toMatchObject({
      stream_options: { include_usage: true },
    });
    // No-thinking: passed as is to a local server, turned into OpenRouter's own switch there.
    const nt = { chat_template_kwargs: { enable_thinking: false } };
    expect(relayBody(nt, { baseUrl: "", model: "q", openrouter: false })).toMatchObject(nt);
    const or = relayBody(nt, { baseUrl: "", model: "q", openrouter: true });
    expect(or.chat_template_kwargs).toBeUndefined();
    expect(or.reasoning).toEqual({ enabled: false });
    // A local Ollama ignores the chat-template field: it is found by /api/version and gets reasoning_effort none.
    const ollama = async (u: string) =>
      u.endsWith("/api/version") ? Response.json({ version: "0.40.21" }) : new Response("", { status: 404 });
    const lt = { baseUrl: "http://ollama-fake:11434/v1", model: "q", openrouter: false };
    expect(await localNoThinking(relayBody(nt, lt), lt, ollama)).toMatchObject({ ...nt, reasoning_effort: "none" });
    expect(await localNoThinking({ model: "q" }, lt, ollama)).toEqual({ model: "q" });
    const llama = async (u: string) =>
      u.endsWith("/models") ? Response.json({ data: [{ owned_by: "llamacpp" }] }) : new Response("", { status: 404 });
    const ct = { baseUrl: "http://llama-fake:8080/v1", model: "q", openrouter: false };
    expect((await localNoThinking(relayBody(nt, ct), ct, llama)).reasoning_effort).toBeUndefined();
    const sse =
      'data: {"choices":[]}\n\ndata: {"model":"q","usage":{"prompt_tokens":3,"completion_tokens":4,"cost":0.5}}\n\ndata: [DONE]\n';
    expect(findUsage(sse, "q")).toMatchObject({ promptTokens: 3, completionTokens: 4, costUsd: 0.5 });
  });
});

describe("coding: Inferazo Cloud", () => {
  it("runs only on the office's server unless the operator switches it on", async () => {
    const { resetConfigCache } = await import("@inferazo/core");
    const old = { ...process.env };
    try {
      process.env.INFERAZO_MODE = "saas";
      process.env.APP_SECRET = "unit-secret-unit-secret-unit-secret";
      resetConfigCache();
      const { runsHere, assertRunsHere } = await import("../lib/server/features");
      expect(runsHere("code", {})).toBe(false);
      expect(runsHere("code", { CODING_IN_SAAS: "1" })).toBe(true);
      delete process.env.CODING_IN_SAAS;
      expect(() => assertRunsHere("code")).toThrow(/your own server/);
      process.env.INFERAZO_MODE = "onprem";
      resetConfigCache();
      expect(runsHere("code", {})).toBe(true);
    } finally {
      process.env = old;
      resetConfigCache();
    }
  });
});
