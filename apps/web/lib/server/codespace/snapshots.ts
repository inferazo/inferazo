import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { loadConfig } from "@inferazo/core";
import { type GitAuth, GitError, gitEnv } from "../coding/git";
import type { ProjectDirs } from "./sandbox";

/**
 * Where a project lives and how its changes are kept. Each project has one folder on the codespace volume:
 *
 *   p-<hash>/work      the files (mounted at /work in the sandbox; the agent and the person edit them)
 *   p-<hash>/repo.git  the project's git folder — never mounted in the sandbox, so the agent cannot rewrite history
 *   p-<hash>/sock      unix sockets and the agent's per-turn files (/sock)
 *   p-<hash>/home      npm/pip caches (/home/iz)
 *
 * The branch tip (HEAD) is the base the Changes tab compares against: accepting a file commits it there, reverting
 * restores it from there. Every agent task also gets two snapshot commits (refs/inferazo/snap/<task>/before|after),
 * written through a separate index so they never disturb the person's accepted state; the task's diff and the
 * "too many deleted files" gate use them. Every git call passes --git-dir/--work-tree, with hooks and fsmonitor off.
 */
export function codespaceDir(env: Record<string, string | undefined> = process.env): string {
  return path.resolve(env.CODE_WS_DIR ?? path.join(env.CODING_SCRATCH_DIR ?? loadConfig().storageDir, "codespace"));
}

export function projectDirs(tenantId: string, projectId: string, base = codespaceDir()): ProjectDirs {
  const h = createHash("sha256").update(`${tenantId}:${projectId}`).digest("hex").slice(0, 16);
  const root = path.join(base, `p-${h}`);
  return {
    root,
    work: path.join(root, "work"),
    sock: path.join(root, "sock"),
    home: path.join(root, "home"),
    gitDir: path.join(root, "repo.git"),
  };
}

const SAFE = [
  "-c",
  "core.hooksPath=/dev/null",
  "-c",
  "core.fsmonitor=false",
  "-c",
  "protocol.ext.allow=never",
  "-c",
  "credential.helper=",
  "-c",
  "commit.gpgsign=false",
  "-c",
  "core.quotepath=false",
  "-c",
  "safe.directory=*",
];

export function git(
  args: string[],
  o: { auth?: GitAuth; env?: Record<string, string>; timeoutMs?: number; cwd?: string } = {},
): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.GIT_BIN ?? "git",
      [...SAFE, ...args],
      {
        cwd: o.cwd,
        env: { ...gitEnv(o.auth), ...(o.env ?? {}) } as NodeJS.ProcessEnv,
        timeout: o.timeoutMs ?? 120_000,
        maxBuffer: 64 * 1024 * 1024,
        encoding: "utf8",
      },
      (err: Error | null, stdout: string, stderr: string) => {
        if (err) {
          const msg = String(stderr || err.message)
            .replace(/Authorization: \S+ \S+/gi, "Authorization: ***")
            .replace(/(gh[pousr]_|github_pat_|glpat-)[A-Za-z0-9_]+/g, "***");
          reject(new GitError(`git ${args.find((a) => !a.startsWith("--"))} failed: ${msg.trim().slice(0, 400)}`, msg));
        } else resolve(stdout);
      },
    );
  });
}

const wt = (d: ProjectDirs) => [`--git-dir=${d.gitDir}`, `--work-tree=${d.work}`];

/** What never belongs in a snapshot or a pull request (on top of the project's own .gitignore). */
export const EXCLUDES = [
  "node_modules/",
  ".venv/",
  "venv/",
  "__pycache__/",
  "*.pyc",
  ".pytest_cache/",
  ".next/",
  "dist/",
  ".vite/",
  ".cache/",
  ".DS_Store",
  ".git",
];

async function writeExcludes(d: ProjectDirs) {
  await mkdir(path.join(d.gitDir, "info"), { recursive: true });
  await writeFile(path.join(d.gitDir, "info", "exclude"), `${EXCLUDES.join("\n")}\n`);
}

/** The sandbox runs as uid 65534: open the work tree to it (skipping installed dependencies). */
export async function openTree(dir: string): Promise<void> {
  await chmod(dir, 0o777).catch(() => {});
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      if (e.name === "node_modules" || e.name === ".venv") continue;
      await openTree(p);
    } else await chmod(p, 0o666).catch(() => {});
  }
}

/** A new repository over files already in work/ (templates, zips): one commit on main. */
export async function initRepo(d: ProjectDirs, message: string): Promise<string> {
  await rm(d.gitDir, { recursive: true, force: true });
  await git(["init", "-q", "-b", "main", `--separate-git-dir=${d.gitDir}`, d.work]);
  await rm(path.join(d.work, ".git"), { force: true });
  await writeExcludes(d);
  await git([...wt(d), "add", "-A"]);
  await git([...wt(d), "commit", "-q", "--allow-empty", "--no-verify", "-m", message]);
  return head(d);
}

/** Clone one branch of a repository (the token only in the command's environment) and start the working branch. */
export async function cloneInto(
  d: ProjectDirs,
  url: string,
  branch: string,
  work: string,
  auth: GitAuth,
): Promise<string> {
  await rm(d.work, { recursive: true, force: true });
  await rm(d.gitDir, { recursive: true, force: true });
  await mkdir(d.root, { recursive: true });
  await git(
    [
      "clone",
      "-q",
      "--no-tags",
      "--depth",
      "1",
      "--single-branch",
      "--branch",
      branch,
      `--separate-git-dir=${d.gitDir}`,
      "--",
      url,
      d.work,
    ],
    { auth, timeoutMs: 300_000 },
  );
  await rm(path.join(d.work, ".git"), { force: true });
  await writeExcludes(d);
  await git([...wt(d), "checkout", "-q", "-b", work]);
  return head(d);
}

export async function head(d: ProjectDirs): Promise<string> {
  return (await git([...wt(d), "rev-parse", "HEAD"])).trim();
}

/** The work tree as a tree object, through a private index (HEAD and the main index stay as they are). */
async function workTree(d: ProjectDirs): Promise<string> {
  const index = path.join(d.gitDir, `snap-index-${process.pid}-${Date.now()}`);
  const env = { GIT_INDEX_FILE: index };
  try {
    await git([...wt(d), "read-tree", "HEAD"], { env });
    await git([...wt(d), "add", "-A"], { env });
    return (await git([...wt(d), "write-tree"], { env })).trim();
  } finally {
    await rm(index, { force: true });
  }
}

/** Snapshot the work tree as a commit on refs/inferazo/snap/<name>; returns its sha. */
export async function snapshot(d: ProjectDirs, name: string): Promise<string> {
  const tree = await workTree(d);
  const sha = (
    await git([...wt(d), "commit-tree", tree, "-p", "HEAD", "-m", `snapshot ${name}`], {
      env: {
        GIT_AUTHOR_NAME: "Inferazo",
        GIT_AUTHOR_EMAIL: "workspace@inferazo.local",
        GIT_COMMITTER_NAME: "Inferazo",
        GIT_COMMITTER_EMAIL: "workspace@inferazo.local",
      },
    })
  ).trim();
  await git([...wt(d), "update-ref", `refs/inferazo/snap/${name}`, sha]);
  return sha;
}

export interface FileChange {
  path: string;
  /** A added, M modified, D deleted, R renamed (shown as D + A) */
  status: "A" | "M" | "D";
  added: number;
  removed: number;
  binary: boolean;
  diff: string;
}

const MAX_FILE_DIFF = 200_000;

/** Split `git diff` output into one entry per file. */
export function splitDiff(full: string): Map<string, string> {
  const out = new Map<string, string>();
  const parts = full.split(/^(?=diff --git )/m).filter((p) => p.startsWith("diff --git "));
  for (const p of parts) {
    const m = /^diff --git a\/(.+?) b\/(.+?)$/m.exec(p);
    const file = m?.[2] ?? m?.[1];
    if (file) out.set(file, p.length > MAX_FILE_DIFF ? `${p.slice(0, MAX_FILE_DIFF)}\n… (cut)` : p);
  }
  return out;
}

async function diffBetween(d: ProjectDirs, from: string, to: string): Promise<FileChange[]> {
  const ns = await git([...wt(d), "diff", "--no-renames", "--name-status", from, to]);
  const num = await git([...wt(d), "diff", "--no-renames", "--numstat", from, to]);
  const full = await git([...wt(d), "diff", "--no-renames", "--no-color", "--no-ext-diff", from, to]);
  const diffs = splitDiff(full);
  const stats = new Map<string, { a: number; r: number; bin: boolean }>();
  for (const l of num.split("\n").filter(Boolean)) {
    const [a = "", r = "", ...f] = l.split("\t");
    stats.set(f.join("\t"), { a: Number(a) || 0, r: Number(r) || 0, bin: a === "-" });
  }
  const out: FileChange[] = [];
  for (const l of ns.split("\n").filter(Boolean)) {
    const [s = "M", ...f] = l.split("\t");
    const file = f.join("\t");
    const st = stats.get(file) ?? { a: 0, r: 0, bin: false };
    out.push({
      path: file,
      status: (s[0] === "A" || s[0] === "D" ? s[0] : "M") as FileChange["status"],
      added: st.a,
      removed: st.r,
      binary: st.bin,
      diff: diffs.get(file) ?? "",
    });
  }
  return out.slice(0, 500);
}

/** Everything in the work tree that differs from the branch tip (new files included). */
export async function changes(d: ProjectDirs): Promise<FileChange[]> {
  return diffBetween(d, "HEAD", await workTree(d));
}

export async function snapshotDiff(d: ProjectDirs, before: string, after: string): Promise<FileChange[]> {
  return diffBetween(d, before, after);
}

export function stats(files: FileChange[]) {
  return {
    files: files.length,
    added: files.reduce((n, f) => n + f.added, 0),
    removed: files.reduce((n, f) => n + f.removed, 0),
  };
}

/** A path inside the project, as git and the file API see it: relative, no "..", no .git. */
export function safeRel(p: unknown): string {
  const s = String(p ?? "")
    .replace(/\\/g, "/")
    .replace(/^\/+/, "");
  const parts = s.split("/");
  if (!s || s.length > 500 || parts.some((x) => x === "" || x === "." || x === ".." || x === ".git"))
    throw new GitError(`Not a project path: ${s.slice(0, 100)}`);
  return s;
}

/** Commit the current content of these files on the branch tip ("accept"). */
export async function accept(d: ProjectDirs, paths: string[], message: string): Promise<string> {
  const rel = paths.map(safeRel);
  await git([...wt(d), "add", "-A", "--", ...rel]);
  await git([...wt(d), "commit", "-q", "--no-verify", "--allow-empty", "-m", message, "--", ...rel]);
  return head(d);
}

async function inTree(d: ProjectDirs, rev: string, rel: string): Promise<boolean> {
  return (await git([...wt(d), "ls-tree", "--name-only", rev, "--", rel])).trim() !== "";
}

/** Put these files back as they are at rev (default: the branch tip); files new since then are removed. */
export async function restore(d: ProjectDirs, paths: string[], rev = "HEAD"): Promise<void> {
  for (const rel of paths.map(safeRel)) {
    if (await inTree(d, rev, rel)) {
      await git([...wt(d), "checkout", rev, "--", rel]);
      await chmod(path.join(d.work, rel), 0o666).catch(() => {});
      let dir = path.dirname(path.join(d.work, rel));
      while (dir.startsWith(d.work) && dir !== d.work) {
        await chmod(dir, 0o777).catch(() => {});
        dir = path.dirname(dir);
      }
    } else {
      const abs = path.join(d.work, rel);
      const st = await lstat(abs).catch(() => null);
      if (st && !st.isDirectory()) await rm(abs, { force: true });
    }
  }
  // checkout leaves the index pointing at rev's content: re-sync it with HEAD so Changes stays right.
  await git([...wt(d), "reset", "-q", "--", ...paths.map(safeRel)]).catch(() => {});
}

/** Commit everything and return the commit (the pull request's content). */
export async function commitAll(d: ProjectDirs, message: string): Promise<string> {
  await git([...wt(d), "add", "-A"]);
  const pending = (await git([...wt(d), "diff", "--cached", "--name-only"])).trim();
  if (pending) await git([...wt(d), "commit", "-q", "--no-verify", "-m", message]);
  return head(d);
}

/** Commits on the working branch that the remote's base commit does not have. */
export async function commitsSince(d: ProjectDirs, base: string): Promise<number> {
  return Number((await git([...wt(d), "rev-list", "--count", `${base}..HEAD`])).trim() || 0);
}

export async function pushBranch(d: ProjectDirs, url: string, auth: GitAuth, branch: string): Promise<string> {
  const sha = await head(d);
  const existing = await git(["ls-remote", "--heads", "--", url, branch], { auth, timeoutMs: 30_000 });
  if (existing.trim()) throw new GitError(`Branch ${branch} already exists on the remote; nothing was pushed`);
  await git([...wt(d), "push", "--no-verify", "--", url, `${sha}:refs/heads/${branch}`], { auth, timeoutMs: 300_000 });
  return sha;
}
