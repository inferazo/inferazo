import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { type Client, fakeRequests, newTenant, signIn } from "./helpers";

/**
 * M5 coding area over HTTP (saas server with CODING_IN_SAAS=1 and the in-process fake runner): connect a local
 * bare repository with a fake GitHub API, run a task, follow up, answer a package request, approve (new branch +
 * pull request, main untouched, nothing merged), tenant isolation and roles.
 */
const saas = inject("saas");
const onprem = inject("onprem");
const fake = inject("fakeLlm");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;
const TOKEN = "ghp_itTOKENnotreal42";

let tmp: string;
let bare: string;
const forgeCalls: { method: string; url: string; body: any; auth?: string }[] = [];
let forge: http.Server;
let forgeBase = "";

const mainSha = () => execFileSync("git", ["--git-dir", bare, "rev-parse", "main"]).toString().trim();

async function settle(c: Client, id: string) {
  for (let i = 0; i < 120; i++) {
    const t = await c.json("GET", `/api/code/tasks/${id}`);
    if (!["queued", "running", "approving"].includes(t.task.status)) return t;
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error("task did not settle");
}

beforeAll(async () => {
  tmp = mkdtempSync(path.join(os.tmpdir(), "iz-it-code-"));
  bare = path.join(tmp, "app.git");
  const seed = path.join(tmp, "seed");
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(path.join(seed, "README.md"), "# Client portal\n");
  execFileSync("git", ["add", "-A"], { cwd: seed });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: seed, env });
  execFileSync("git", ["push", "-q", bare, "main"], { cwd: seed });
  forge = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => {
      raw += c;
    });
    req.on("end", () => {
      forgeCalls.push({
        method: req.method ?? "",
        url: req.url ?? "",
        body: raw ? JSON.parse(raw) : null,
        auth: req.headers.authorization,
      });
      res.setHeader("content-type", "application/json");
      if (req.method === "POST" && req.url === "/repos/acme/portal/pulls") {
        res.statusCode = 201;
        return res.end(JSON.stringify({ number: 12, html_url: "https://github.example/acme/portal/pull/12" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => forge.listen(0, "127.0.0.1", r));
  forgeBase = `http://127.0.0.1:${(forge.address() as { port: number }).port}`;
});
afterAll(() => {
  forge.close();
  rmSync(tmp, { recursive: true, force: true });
});

describe("saas: coding area", () => {
  let A: Client;
  let B: Client;
  let M: Client;
  let repoId = "";
  let taskId = "";

  it("admin connects a repository; the token is stored sealed and never returned", async () => {
    ({ c: A } = await newTenant(base, outbox, "ann@code-a.example", "Code A"));
    const s = await A.json("GET", "/api/code/settings");
    expect(s).toMatchObject({ runsHere: true, config: { agent: "pi", internet: "none" } });
    expect(s.agents.find((a: any) => a.id === "opencode").installed).toBe(false);
    const bad = await A.post("/api/code/repos", {
      provider: "github",
      fullName: "acme/x",
      cloneUrl: "https://u:p@github.com/acme/x.git",
      token: "t",
    });
    expect(bad.status).toBe(400);
    const r = await A.json(
      "POST",
      "/api/code/repos",
      { provider: "github", fullName: "acme/portal", cloneUrl: `file://${bare}`, apiBase: forgeBase, token: TOKEN },
      201,
    );
    expect(r.repo).toMatchObject({
      fullName: "acme/portal",
      defaultBranch: "main",
      hasToken: true,
      tokenHint: "…al42",
    });
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    repoId = r.repo.id;
    const list = await A.json("GET", "/api/code/repos");
    expect(JSON.stringify(list)).not.toContain(TOKEN);
    expect(
      (
        await A.post("/api/code/repos", {
          provider: "github",
          fullName: "acme/portal",
          cloneUrl: `file://${bare}`,
          apiBase: forgeBase,
          token: TOKEN,
        })
      ).status,
    ).toBe(409);
  });

  it("a task runs in the sandbox, records steps and a diff, and its model calls go through ZDR routing", async () => {
    await fetch(`${fake}/__reset`);
    const t = await A.json("POST", "/api/code/tasks", { repoId, prompt: "Add a note about phone validation" }, 201);
    taskId = t.id;
    const d = await settle(A, taskId);
    expect(d.task.status).toBe("ready");
    expect(d.task.branch).toMatch(/^inferazo\/add-a-note-about-phone-validation-/);
    expect(d.task.diffStats).toEqual({ files: 1, added: 1, removed: 0 });
    expect(d.task.diff).toContain("+- Add a note about phone validation");
    const agent = d.events.find((e: any) => e.kind === "agent");
    expect(agent.meta.steps.map((s: any) => s.summary)).toContain("edited INFERAZO_NOTES.md");
    const reqs = await fakeRequests(fake);
    expect(reqs.length).toBeGreaterThan(0);
    expect(reqs.at(-1).body.provider).toMatchObject({ zdr: true, data_collection: "deny" });
    expect(JSON.stringify(reqs)).not.toContain(TOKEN);
    const log = (await A.json("GET", "/api/activity")).activity as any[];
    expect(log.map((x) => x.action)).toContain("code.task_start");
    expect(log.find((x) => x.action === "model.call" && x.detail.use === "code")).toBeTruthy();
  });

  it("follow-ups continue in the same work tree", async () => {
    await A.json("POST", `/api/code/tasks/${taskId}/messages`, { text: "Also allow extensions like x204" }, 202);
    const d = await settle(A, taskId);
    expect(d.task.status).toBe("ready");
    expect(d.task.diffStats.added).toBe(2);
    expect(d.events.filter((e: any) => e.kind === "user")).toHaveLength(2);
  });

  it("a package request waits for a person; without a mirror only 'no' is possible", async () => {
    await A.json("POST", `/api/code/tasks/${taskId}/messages`, { text: "Use the package libphonenumber-js" }, 202);
    let d = await settle(A, taskId);
    expect(d.task.status).toBe("needs_you");
    const req = d.events.find((e: any) => e.kind === "request");
    expect(req.meta).toMatchObject({ package: "libphonenumber-js", decision: null });
    expect((await A.post(`/api/code/tasks/${taskId}/approve`)).status).toBe(409);
    const allow = await A.post(`/api/code/tasks/${taskId}/requests/${req.id}`, { allow: true });
    expect(allow.status).toBe(403);
    await A.json("POST", `/api/code/tasks/${taskId}/requests/${req.id}`, { allow: false }, 202);
    d = await settle(A, taskId);
    expect(d.task.status).toBe("ready");
    expect(d.events.find((e: any) => e.id === req.id).meta.decision).toBe("declined");
  });

  it("tenant B cannot see, read, continue, approve or discard A's task, nor use or remove A's repository", async () => {
    ({ c: B } = await newTenant(base, outbox, "bob@code-b.example", "Code B"));
    expect((await B.json("GET", "/api/code/tasks")).tasks).toEqual([]);
    expect((await B.json("GET", "/api/code/repos")).repos).toEqual([]);
    expect((await B.get(`/api/code/tasks/${taskId}`)).status).toBe(404);
    expect((await B.post(`/api/code/tasks/${taskId}/messages`, { text: "hi" })).status).toBe(404);
    expect((await B.post(`/api/code/tasks/${taskId}/approve`)).status).toBe(404);
    expect((await B.del(`/api/code/tasks/${taskId}`)).status).toBe(404);
    expect((await B.post("/api/code/tasks", { repoId, prompt: "steal" })).status).toBe(404);
    expect((await B.del(`/api/code/repos/${repoId}`)).status).toBe(404);
    expect((await A.json("GET", `/api/code/tasks/${taskId}`)).task.status).toBe("ready");
  });

  it("members start their own tasks but cannot change settings or repositories, or open others' tasks", async () => {
    await A.json("POST", "/api/admin/invitations", { email: "mo@code-a.example", role: "member" }, 201);
    const { invitations } = await A.json("GET", "/api/admin/members");
    M = await signIn(base, outbox, "mo@code-a.example");
    await M.json("POST", "/api/invitations/accept", {
      id: invitations.find((i: any) => i.email === "mo@code-a.example").id,
    });
    expect((await M.req("PUT", "/api/code/settings", { internet: "mirror" })).status).toBe(403);
    expect(
      (await M.post("/api/code/repos", { provider: "git", fullName: "a/b", cloneUrl: `file://${bare}` })).status,
    ).toBe(403);
    expect((await M.del(`/api/code/repos/${repoId}`)).status).toBe(403);
    expect((await M.get(`/api/code/tasks/${taskId}`)).status).toBe(404);
    expect((await M.json("GET", "/api/code/repos")).repos).toHaveLength(1);
    const mine = await M.json("POST", "/api/code/tasks", { repoId, prompt: "Member task" }, 201);
    await settle(M, mine.id);
    expect((await M.json("GET", "/api/code/tasks")).tasks.map((t: any) => t.id)).toEqual([mine.id]);
    expect((await A.json("GET", "/api/code/tasks")).tasks).toHaveLength(2);
    await M.json("DELETE", `/api/code/tasks/${mine.id}`);
    expect((await M.json("GET", `/api/code/tasks/${mine.id}`)).task.status).toBe("discarded");
    expect((await M.post(`/api/code/tasks/${mine.id}/approve`)).status).toBe(409);
  });

  it("approving pushes only the new inferazo/ branch and opens a pull request; main is untouched and nothing merges", async () => {
    const before = mainSha();
    const r = await A.json("POST", `/api/code/tasks/${taskId}/approve`);
    expect(r.mrUrl).toBe("https://github.example/acme/portal/pull/12");
    const d = await A.json("GET", `/api/code/tasks/${taskId}`);
    expect(d.task.status).toBe("approved");
    const pushed = execFileSync("git", ["--git-dir", bare, "show", `${d.task.branch}:INFERAZO_NOTES.md`]).toString();
    expect(pushed).toContain("Also allow extensions like x204");
    expect(mainSha()).toBe(before);
    const pr = forgeCalls.filter((c) => c.url.endsWith("/pulls"));
    expect(pr).toHaveLength(1);
    expect(pr[0]?.body).toMatchObject({ head: d.task.branch, base: "main" });
    expect(pr[0]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(forgeCalls.some((c) => /merge/.test(c.url) || c.method === "PUT")).toBe(false);
    expect((await A.post(`/api/code/tasks/${taskId}/approve`)).status).toBe(409);
    expect((await A.post(`/api/code/tasks/${taskId}/messages`, { text: "more" })).status).toBe(409);
  });

  it("only admins choose the model; Inferazo Cloud offers its ZDR models", async () => {
    const s = await A.json("GET", "/api/code/settings");
    expect(s.models.map((m: any) => m.model)).toEqual([
      "qwen/qwen4-35b-a3b",
      "google/gemma-4-26b-a4b-it",
      "mistralai/mistral-5-nano",
      "deepseek/deepseek-v4.1-flash-1214",
      "google/gemma-4-31b-it",
      "mistralai/mistral-5-flash",
      "moonshotai/kimi-k3.1-pro",
      "moonshotai/kimi-k3",
    ]);
    const saved = await A.json("PUT", "/api/code/settings", { model: "google/gemma-4-26b-a4b-it" });
    expect(saved.config.model).toBe("google/gemma-4-26b-a4b-it");
    expect((await M.json("GET", "/api/code/settings")).models).toEqual([]);
  });
});

describe("onprem: coding area", () => {
  it("runs here with the server's own model", async () => {
    const c = await signIn(onprem.APP_URL as string, onprem.MAIL_OUTBOX_DIR as string, "dana@harbor.example").catch(
      () => null,
    );
    // The onprem owner is created by api-onprem.test.ts; when this file runs alone there is no workspace.
    const r = await c?.get("/api/code/settings");
    if (!c || !r || r.status === 403) return;
    const s = await r.json();
    expect(s.runsHere).toBe(true);
    expect(s.model).toMatchObject({ model: "local-qwen", sourceName: "This server" });
  });
});
