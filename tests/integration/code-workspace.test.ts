import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { zipSync } from "fflate";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import { T } from "./env";
import { type Client, fakeRequests, newTenant } from "./helpers";

/**
 * Ask → Code workspace over HTTP, on the saas server with the in-process fake sandbox (CODE_WS_RUNNER=fake): a
 * template project, an agent task (the fake agent asks the fake model once through the relay, then edits a file),
 * the preview serving the change behind the session's capability URL, the Changes diff, revert, the approval gates
 * (a new package, mass deletes, an unlisted host), Stop, a GitHub repository connected with a token and a pull
 * request opened against a fake GitHub API (never into the default branch), tenant isolation, and the token never
 * appearing in responses, logs or the activity log. The same flow against real Docker is
 * code-workspace.docker.test.ts.
 */
const saas = inject("saas");
const fake = inject("fakeLlm");
const base = saas.APP_URL as string;
const outbox = saas.MAIL_OUTBOX_DIR as string;
const forgeRoot = (saas.CODE_GIT_CLONE_BASE as string).replace(/^file:\/\//, "");
const TOKEN = "github_pat_itWORKSPACEnotreal77";

const forgeCalls: { method: string; url: string; body: any; auth?: string }[] = [];
let forge: http.Server;
let bare = "";

async function until<T>(f: () => Promise<T>, ok: (v: T) => boolean, ms = 30_000): Promise<T> {
  const end = Date.now() + ms;
  let v = await f();
  while (!ok(v)) {
    if (Date.now() > end) throw new Error(`timed out; last: ${JSON.stringify(v).slice(0, 600)}`);
    await new Promise((r) => setTimeout(r, 250));
    v = await f();
  }
  return v;
}

const project = (c: Client, id: string) => c.json("GET", `/api/code/projects/${id}`);
const idle = (c: Client, id: string) =>
  until(
    () => project(c, id),
    (d: any) => !d.sandbox.task && d.tasks[0]?.status !== "running",
  );

beforeAll(async () => {
  const env = {
    ...process.env,
    GIT_AUTHOR_NAME: "t",
    GIT_AUTHOR_EMAIL: "t@t",
    GIT_COMMITTER_NAME: "t",
    GIT_COMMITTER_EMAIL: "t@t",
  };
  bare = path.join(forgeRoot, "acme", "site.git");
  mkdirSync(path.dirname(bare), { recursive: true });
  const seed = path.join(os.tmpdir(), `iz-it-cws-seed-${Date.now()}`);
  execFileSync("git", ["init", "-q", "--bare", "-b", "main", bare]);
  execFileSync("git", ["init", "-q", "-b", "main", seed]);
  writeFileSync(path.join(seed, "index.html"), "<html><body><h1>Acme</h1>\n</body></html>\n");
  writeFileSync(path.join(seed, "README.md"), "# Acme site\n");
  execFileSync("git", ["add", "-A"], { cwd: seed });
  execFileSync("git", ["commit", "-qm", "init"], { cwd: seed, env });
  execFileSync("git", ["push", "-q", bare, "main"], { cwd: seed });
  rmSync(seed, { recursive: true, force: true });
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
      const authed = req.headers.authorization === `Bearer ${TOKEN}`;
      const repo = { full_name: "acme/site", default_branch: "main", private: true, permissions: { push: true } };
      if (req.url === "/user") return res.end(JSON.stringify(authed ? { login: "ann-acme" } : {}));
      if (req.url?.startsWith("/user/repos")) {
        if (!authed) {
          res.statusCode = 401;
          return res.end("{}");
        }
        return res.end(JSON.stringify([repo, { ...repo, full_name: "acme/readonly", permissions: { push: false } }]));
      }
      if (req.url === "/repos/acme/site") return res.end(JSON.stringify(repo));
      if (req.method === "POST" && req.url === "/repos/acme/site/pulls") {
        res.statusCode = 201;
        return res.end(JSON.stringify({ number: 5, html_url: "https://github.example/acme/site/pull/5" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
  });
  await new Promise<void>((r) => forge.listen(T.codeForgePort, "127.0.0.1", r));
});
afterAll(() => {
  forge?.close();
});

describe("saas: code workspace", () => {
  let A: Client;
  let B: Client;
  let tenantA = "";
  let pid = "";
  let previewUrl = "";

  it("shows the trial notice and the four templates", async () => {
    ({ c: A, tenantId: tenantA } = await newTenant(base, outbox, "ann@cws-a.example", "Workspace A"));
    ({ c: B } = await newTenant(base, outbox, "bob@cws-b.example", "Workspace B"));
    const info = await A.json("GET", "/api/code/workspace");
    expect(info).toMatchObject({ enabled: true, mode: "saas", terminal: "log" });
    expect(info.notice.warning).toMatch(/^This is a Inferazo Cloud\. Code you connect is processed by /);
    expect(info.templates.map((t: any) => t.key).sort()).toEqual(["fastapi", "nextjs", "react-vite", "static"]);
    const page = await A.get("/ask/code");
    expect(page.status).toBe(200);
  });

  it("creates a project from a template and starts its sandbox and preview", async () => {
    const p = await A.json("POST", "/api/code/projects", { template: "static", name: "Landing" }, 201);
    pid = p.id;
    const sb = await A.json("POST", `/api/code/projects/${pid}/open`);
    expect(sb.running).toBe(true);
    previewUrl = sb.previewUrl;
    expect(previewUrl).toMatch(new RegExp(`^/ask/code/preview/${pid}/[A-Za-z0-9_-]{16,}/$`));
    const files = await A.json("GET", `/api/code/projects/${pid}/files`);
    expect(files.files.map((f: any) => f.path)).toContain("index.html");
    const r = await fetch(base + previewUrl);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("<script>");
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(r.headers.get("content-security-policy")).toMatch(/sandbox allow-scripts/);
    // Without the key there is no preview, signed in or not.
    expect((await fetch(`${base}/ask/code/preview/${pid}/aaaaaaaaaaaaaaaaaaaaaa/`)).status).toBe(404);
  });

  it("runs an agent task: steps stream, the model call is metered through ZDR, the preview shows the edit", async () => {
    await fetch(`${fake}/__reset`);
    const events: any[] = [];
    const ac = new AbortController();
    const sse = fetch(`${base}/api/code/projects/${pid}/stream`, {
      headers: { cookie: A.cookieHeader(), "x-forwarded-for": A.ip },
      signal: ac.signal,
    }).then(async (res) => {
      const reader = res.body!.getReader();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += new TextDecoder().decode(value);
        for (let i = buf.indexOf("\n\n"); i >= 0; i = buf.indexOf("\n\n")) {
          const line = buf.slice(0, i);
          buf = buf.slice(i + 2);
          const m = /^data: (.*)$/m.exec(line);
          if (m) events.push(JSON.parse(m[1]!));
        }
      }
    });
    await until(
      async () => events.length,
      (n) => n > 0,
    );
    const t = await A.json("POST", `/api/code/projects/${pid}/tasks`, { prompt: "Add a pricing section" }, 202);
    const d = await idle(A, pid);
    ac.abort();
    await sse.catch(() => {});
    expect(d.tasks[0]).toMatchObject({ id: t.id, status: "done" });
    expect(d.tasks[0].diffStats).toMatchObject({ files: 1 });
    expect(d.steps.map((s: any) => s.summary)).toEqual(expect.arrayContaining(["edited index.html", "ran npm test"]));
    expect(d.messages.map((m: any) => m.role)).toEqual(expect.arrayContaining(["user", "agent"]));
    // Live events: the thinking line, each step as it started and ended, the file the agent edited.
    const types = new Set(events.map((e) => e.type));
    for (const k of ["task", "thinking", "step", "file"]) expect(types, k).toContain(k);
    expect(events.find((e) => e.type === "step" && e.state === "running")?.summary).toBeTruthy();
    // The model call went through the relay with OpenRouter ZDR routing, and was metered.
    const calls = await fakeRequests(fake);
    expect(calls.length).toBeGreaterThanOrEqual(1);
    expect(calls.at(-1).body.provider).toMatchObject({ zdr: true, data_collection: "deny" });
    expect(Number(d.tasks[0].costUsd)).toBeGreaterThan(0);
    // The preview serves the edited file.
    const html = await (await fetch(base + previewUrl)).text();
    expect(html).toContain('<p class="iz-note">Add a pricing section</p>');
  });

  it("Changes shows the diff, revert puts the file back, accept keeps it", async () => {
    const ch = await A.json("GET", `/api/code/projects/${pid}/changes`);
    expect(ch.files).toHaveLength(1);
    expect(ch.files[0]).toMatchObject({ path: "index.html", status: "M" });
    expect(ch.files[0].diff).toMatch(/\n\+\s*<p class="iz-note">Add a pricing section<\/p>/);
    const after = await A.json("POST", `/api/code/projects/${pid}/changes`, {
      action: "revert",
      paths: ["index.html"],
    });
    expect(after.files).toEqual([]);
    expect(await (await fetch(base + previewUrl)).text()).not.toContain("iz-note");
    // Edit from the editor, then accept.
    const f = await A.json("GET", `/api/code/projects/${pid}/file?path=index.html`);
    await A.json("PUT", `/api/code/projects/${pid}/file`, {
      path: "index.html",
      content: f.content.replace("</body>", "<footer>hi</footer>\n</body>"),
    });
    expect((await A.json("GET", `/api/code/projects/${pid}/changes`)).files).toHaveLength(1);
    const acc = await A.json("POST", `/api/code/projects/${pid}/changes`, { action: "accept", paths: ["index.html"] });
    expect(acc.files).toEqual([]);
    expect(await (await fetch(base + previewUrl)).text()).toContain("<footer>hi</footer>");
    // Paths outside the project are refused.
    expect((await A.get(`/api/code/projects/${pid}/file?path=../../etc/passwd`)).status).toBe(400);
  });

  it("a new package needs approval; nothing is installed before it", async () => {
    await A.json("POST", `/api/code/projects/${pid}/tasks`, { prompt: "Install the package left-pad and use it" }, 202);
    const d = await idle(A, pid);
    expect(d.tasks[0].status).toBe("needs_you");
    const a = d.approvals.find((x: any) => x.status === "pending" && x.kind === "package");
    expect(a.detail.packages).toEqual(["left-pad"]);
    await A.json("POST", `/api/code/projects/${pid}/approvals/${a.id}`, { decision: "decline" });
    const d2 = await idle(A, pid);
    expect(d2.approvals.find((x: any) => x.id === a.id).status).toBe("declined");
    // A second answer is refused.
    expect((await A.post(`/api/code/projects/${pid}/approvals/${a.id}`, { decision: "approve" })).status).toBe(409);
  });

  it("deleting more than the limit is put back until a person approves", async () => {
    const many = Object.fromEntries(
      Array.from({ length: 12 }, (_, i) => [`old/f${i}.txt`, new TextEncoder().encode(`${i}\n`)]),
    );
    for (const [p, b] of Object.entries(many))
      await A.json("PUT", `/api/code/projects/${pid}/file`, { path: p, content: new TextDecoder().decode(b) });
    await A.json("POST", `/api/code/projects/${pid}/changes`, { action: "accept", paths: Object.keys(many) });
    await A.json("POST", `/api/code/projects/${pid}/tasks`, { prompt: "Delete every file in old" }, 202);
    const d = await idle(A, pid);
    const a = d.approvals.find((x: any) => x.status === "pending" && x.kind === "delete");
    expect(a.detail.count).toBe(12);
    const files = (await A.json("GET", `/api/code/projects/${pid}/files`)).files.map((f: any) => f.path);
    expect(files).toContain("old/f0.txt");
    await A.json("POST", `/api/code/projects/${pid}/approvals/${a.id}`, { decision: "approve" });
    const files2 = (await A.json("GET", `/api/code/projects/${pid}/files`)).files.map((f: any) => f.path);
    expect(files2).not.toContain("old/f0.txt");
  });

  it("a host off the allow-list is refused and asked about", async () => {
    await A.json("POST", `/api/code/projects/${pid}/tasks`, { prompt: "Fetch api.example.com and show it" }, 202);
    const d = await idle(A, pid);
    const a = d.approvals.find((x: any) => x.status === "pending" && x.kind === "network");
    expect(a.detail.host).toBe("api.example.com");
    const step = d.steps.find((s: any) => s.tool === "bash" && /curl/.test(s.input));
    expect(step.output).toMatch(/403/);
    await A.json("POST", `/api/code/projects/${pid}/approvals/${a.id}`, { decision: "decline" });
  });

  it("Stop ends a running task", async () => {
    await A.json("POST", `/api/code/projects/${pid}/tasks`, { prompt: "Think slowly about the layout" }, 202);
    await until(
      () => project(A, pid),
      (d: any) => d.tasks[0]?.status === "running",
    );
    expect((await A.post(`/api/code/projects/${pid}/tasks`, { prompt: "another" })).status).toBe(409);
    await A.json("POST", `/api/code/projects/${pid}/stop`);
    const d = await idle(A, pid);
    expect(d.tasks[0].status).toBe("stopped");
  });

  it("other tenants see nothing of the project", async () => {
    for (const p of [
      `/api/code/projects/${pid}`,
      `/api/code/projects/${pid}/files`,
      `/api/code/projects/${pid}/file?path=index.html`,
      `/api/code/projects/${pid}/changes`,
      `/api/code/projects/${pid}/terminal`,
      `/api/code/projects/${pid}/stream`,
    ])
      expect((await B.get(p)).status, p).toBe(404);
    expect((await B.post(`/api/code/projects/${pid}/tasks`, { prompt: "x" })).status).toBe(404);
    expect((await B.req("PUT", `/api/code/projects/${pid}/file`, { path: "index.html", content: "x" })).status).toBe(
      404,
    );
    expect((await B.del(`/api/code/projects/${pid}`)).status).toBe(404);
    expect((await B.json("GET", "/api/code/projects")).projects).toEqual([]);
    // Signed out: nothing.
    expect((await fetch(`${base}/api/code/projects/${pid}`)).status).toBe(401);
  });

  it("uploads a zip (after the trial notice) and refuses one that escapes", async () => {
    const fd = new FormData();
    fd.set("file", new Blob([zipSync({ "site/index.html": new TextEncoder().encode("<p>zip</p>") })]), "site.zip");
    expect((await B.post("/api/code/projects/upload", fd)).status).toBe(400);
    fd.set("acknowledged", "1");
    const p = await B.json("POST", "/api/code/projects/upload", fd, 201);
    const files = await B.json("GET", `/api/code/projects/${p.id}/files`);
    expect(files.files.map((f: any) => f.path)).toEqual(["index.html"]);
    const bad = new FormData();
    bad.set("acknowledged", "1");
    bad.set("file", new Blob([zipSync({ "../x.sh": new Uint8Array([1]) })]), "x.zip");
    expect((await B.post("/api/code/projects/upload", bad)).status).toBe(400);
    await B.json("DELETE", `/api/code/projects/${p.id}`);
  });

  let repoPid = "";
  it("connects GitHub with a token: notice first, repositories it can push to, the token never shown", async () => {
    expect((await A.post("/api/code/projects/connect", { provider: "github", token: TOKEN })).status).toBe(400);
    const bad = await A.post("/api/code/projects/connect", { provider: "github", token: "nope", acknowledged: true });
    expect(bad.status).toBe(422);
    const r = await A.json(
      "POST",
      "/api/code/projects/connect",
      { provider: "github", token: TOKEN, acknowledged: true, name: "Acme site" },
      201,
    );
    expect(r.repos.map((x: any) => x.fullName)).toEqual(["acme/site"]);
    expect(JSON.stringify(r)).not.toContain(TOKEN);
    repoPid = r.id;
    // One active project per workspace in the trial: opening the repo project stops the template one.
    const picked = await A.json("POST", `/api/code/projects/${repoPid}/repos`, { fullName: "acme/site" });
    expect(JSON.stringify(picked)).not.toContain(TOKEN);
    const d = await until(
      () => project(A, repoPid),
      (x: any) => x.project.status === "ready" || x.project.status === "failed",
    );
    expect(d.project).toMatchObject({ status: "ready", repoFullName: "acme/site", hasToken: true, readOnly: false });
    expect(d.project.branch).toMatch(/^inferazo\//);
    expect(JSON.stringify(d)).not.toContain(TOKEN);
    await A.json("POST", `/api/code/projects/${repoPid}/open`);
    const first = await project(A, pid);
    expect(first.sandbox.running).toBe(false);
  });

  it("a task on the repository, then a pull request from inferazo/... into main, never merged", async () => {
    await A.json("POST", `/api/code/projects/${repoPid}/tasks`, { prompt: "Add a contact line" }, 202);
    const d = await idle(A, repoPid);
    expect(d.tasks[0].status).toBe("done");
    const draft = await A.json("GET", `/api/code/projects/${repoPid}/pr`);
    expect(draft.title).toBeTruthy();
    expect(draft.base).toBe("main");
    expect(draft.branch).toMatch(/^inferazo\//);
    const mainBefore = execFileSync("git", ["--git-dir", bare, "rev-parse", "main"]).toString().trim();
    const pr = await A.json(
      "POST",
      `/api/code/projects/${repoPid}/pr`,
      { title: "Add a contact line", body: "Edited by the person." },
      201,
    );
    expect(pr.url).toBe("https://github.example/acme/site/pull/5");
    const call = forgeCalls.find((c) => c.method === "POST" && c.url === "/repos/acme/site/pulls");
    expect(call?.body).toMatchObject({ base: "main", head: draft.branch, title: "Add a contact line" });
    expect(call?.auth).toBe(`Bearer ${TOKEN}`);
    // The branch was pushed; main is untouched.
    expect(execFileSync("git", ["--git-dir", bare, "rev-parse", "main"]).toString().trim()).toBe(mainBefore);
    const pushed = execFileSync("git", ["--git-dir", bare, "show", `${draft.branch}:index.html`]).toString();
    expect(pushed).toContain("iz-note");
    // A second pull request is refused (the branch exists; nothing is force-pushed).
    expect(
      (await A.post(`/api/code/projects/${repoPid}/pr`, { title: "again", body: "" })).status,
    ).toBeGreaterThanOrEqual(400);
  });

  it("the token never appears in the activity log, the database in clear, or the server's files", async () => {
    const act = await A.json("GET", "/api/activity");
    const text = JSON.stringify(act);
    expect(text).toContain("code.pr_create");
    expect(text).not.toContain(TOKEN);
    const c = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await c.connect();
    const rows = await c.query("select * from code_projects where tenant_id = $1", [tenantA]);
    const log = await c.query("select * from activity_log where tenant_id = $1", [tenantA]);
    const msgs = await c.query("select * from code_project_steps where tenant_id = $1", [tenantA]);
    await c.end();
    for (const x of [rows.rows, log.rows, msgs.rows]) expect(JSON.stringify(x)).not.toContain(TOKEN);
    expect(rows.rows.find((r) => r.id === repoPid)?.token_enc).toBeTruthy();
    // Nothing under the project's folder holds it either (git config, logs, the agent's files).
    const grep = (dir: string): boolean => {
      for (const f of readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, f.name);
        if (f.isDirectory()) {
          if (grep(p)) return true;
        } else if (f.isFile() && readFileSync(p).includes(TOKEN)) return true;
      }
      return false;
    };
    expect(grep(saas.CODE_WS_DIR as string)).toBe(false);
  });

  it("deleting a project removes its files, token and rows", async () => {
    await A.json("DELETE", `/api/code/projects/${repoPid}`);
    expect((await A.get(`/api/code/projects/${repoPid}`)).status).toBe(404);
    const c = new pg.Client({ connectionString: T.ownerUrlFor("iz_saas") });
    await c.connect();
    for (const t of ["code_projects", "code_project_tasks", "code_project_steps", "code_project_messages"]) {
      const r = await c.query(
        `select count(*)::int n from ${t} where tenant_id = $1 and ${t === "code_projects" ? "id" : "project_id"} = $2`,
        [tenantA, repoPid],
      );
      expect(r.rows[0].n, t).toBe(0);
    }
    await c.end();
  });
});
